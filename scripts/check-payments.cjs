// Tenant payment checks against an isolated MongoDB. PayHero is replaced by a fake, so no money moves
// and nothing leaves this computer.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

if (!process.argv.includes("--isolated")) {
  require("./test-mongo.cjs").runChecks([{ file: __filename, args: ["--isolated"] }]);
} else {
  if (!process.env.KODIRENT_TEST_DATABASE_URL) throw new Error("An isolated test database is required.");
  Object.assign(process.env, {
    DATABASE_URL: process.env.KODIRENT_TEST_DATABASE_URL,
    DEMO_MODE: "0",
    ADMIN_PHONE: "0712345678",
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_PASSWORD_HASH: "00:00",
    PAYBILL: "123456",
    PUBLIC_URL: "https://rent.example.com",
    SESSION_SECRET: "payment-check-secret-with-at-least-32-characters",
    PAYHERO_TOKEN: "",
    PAYHERO_API_USERNAME: "test-user",
    PAYHERO_API_PASSWORD: "test-password-never-sent",
    PAYHERO_CHANNEL_ID: "3738",
  });
  require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: filename,
  }).outputText, filename);

  // The fake PayHero: records each request and answers like the real API.
  const calls = [];
  let statusReply = { status: "QUEUED" };
  let refusal = null;
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (refusal && !String(url).includes("/transaction-status")) return new Response(refusal, { status: 400 });
    const reply = String(url).includes("/transaction-status")
      ? { reference: new URL(String(url)).searchParams.get("reference"), ...statusReply }
      : { success: true, status: "QUEUED", reference: `PH-${calls.length}`, CheckoutRequestID: `ws_CO_${calls.length}` };
    return new Response(JSON.stringify(reply), { status: 201, headers: { "Content-Type": "application/json" } });
  };

  // The fake mailbox: collects messages instead of sending them.
  const mail = [];
  Object.assign(process.env, { MAIL_HOST: "mail.invalid", MAIL_USERNAME: "login@example.com", MAIL_PASSWORD: "never-sent" });
  require("nodemailer").createTransport = () => ({ async sendMail(message) { mail.push(message); } });

  const { database, first, update } = require("../lib/server/db.ts");
  const logic = require("../lib/server/logic.ts");
  const ledger = require("../lib/server/ledger.ts");
  const { today, Problem } = require("../lib/server/core.ts");
  const noLimit = async () => undefined;
  const expectStatus = (work, status, pattern) => assert.rejects(work, (error) =>
    error instanceof Problem && error.status === status && (!pattern || pattern.test(error.message)));

  async function main() {
    const db = await database();
    try {
      const admin = await first(db, "users", { where: { role: "admin" } });
      const property = await logic.adminAction(db, admin, "/properties", { name: "Pay Court" });
      const unit = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "P1", rent: 5000 });
      const tenancy = await logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Payer", phone: "0712345681", due_day: 5, start_date: today().slice(0, 8) + "01", deposit: 8000 });
      const tenant = await first(db, "users", { where: { id: tenancy.user_id } });
      await logic.adminAction(db, admin, "/rent-run", { month: today().slice(0, 7) });
      assert.deepEqual(await ledger.leaseMoney(db, tenancy.id), { owed: 5000, depositDue: 8000, credit: 0, depositPaid: 0 });

      // Less than the unpaid deposit is refused, on the account and on a single bill, before PayHero is called.
      await expectStatus(() => logic.payAccount(db, tenant, tenancy.id, { amount: 7999 }, noLimit), 400, /at least KSh 8,000/);
      const rent = await first(db, "bills", { where: { lease_id: tenancy.id, kind: "Rent" } });
      await expectStatus(() => logic.startPayment(db, tenant, { amount: 5000 }, rent.id, noLimit), 400, /at least KSh 8,000/);
      await expectStatus(() => logic.payAccount(db, tenant, tenancy.id, { amount: 250_001 }, noLimit), 400, /250,000/);
      // Only the tenant can pay their own account.
      await expectStatus(() => logic.payAccount(db, admin, tenancy.id, { amount: 8000 }, noLimit), 403);
      await expectStatus(() => logic.payAccount(db, { id: 99999, role: "tenant" }, tenancy.id, { amount: 8000 }, noLimit), 404);
      assert.equal(calls.length, 0);

      // Any amount from the deposit up sends one M-Pesa prompt through PayHero.
      const started = await logic.payAccount(db, tenant, tenancy.id, { amount: 15000 }, noLimit);
      assert.equal(started.status, "Pending");
      assert.equal(started.bill_id, null);
      assert.equal(calls.length, 1);
      const sent = JSON.parse(calls[0].init.body);
      assert.equal(calls[0].url, "https://backend.payhero.co.ke/api/v2/payments");
      assert.equal(calls[0].init.headers.Authorization, "Basic " + Buffer.from("test-user:test-password-never-sent").toString("base64"));
      assert.deepEqual({ amount: sent.amount, phone: sent.phone_number, channel: sent.channel_id, callback: sent.callback_url },
        { amount: 15000, phone: "0712345681", channel: 3738, callback: "https://rent.example.com/api/webhooks/payhero" });

      // While that prompt may still be open, asking again returns it instead of sending another.
      assert.equal((await logic.payAccount(db, tenant, tenancy.id, { amount: 9000 }, noLimit)).id, started.id);
      assert.equal(calls.length, 1);

      // Still waiting, then confirmed: deposit first, then rent, the rest kept as credit.
      assert.equal((await logic.syncGateway(db, started)).status, "Pending");
      statusReply = { status: "SUCCESS", provider_reference: "TESTRCPT001" };
      const paid = await logic.syncGateway(db, await first(db, "payments", { where: { id: started.id } }));
      assert.equal(paid.status, "Paid");
      assert.equal(paid.receipt, "TESTRCPT001");
      assert.deepEqual(await ledger.leaseMoney(db, tenancy.id), { owed: 0, depositDue: 0, credit: 2000, depositPaid: 8000 });
      assert.equal((await ledger.ledgerReport(db, "2000-01-01", "2100-12-31")).balanced, true);

      // With the deposit paid, a smaller amount is fine. A failed prompt is marked failed.
      await update(db, "payments", { id: started.id }, { created: "2000-01-01T00:00:00+00:00" });
      const small = await logic.payAccount(db, tenant, tenancy.id, { amount: 100 }, noLimit);
      assert.equal(small.status, "Pending");
      statusReply = { status: "FAILED" };
      assert.equal((await logic.syncGateway(db, small)).status, "Failed");
      // The administrator is emailed about a failed payment once, however often it is checked.
      await logic.syncGateway(db, small);
      assert.equal(mail.length, 1);
      assert.equal(mail[0].to, "admin@example.com");
      assert.match(mail[0].subject, /^Failed payment: KSh 100 · Payer, Pay Court Room P1$/);
      assert.deepEqual(await ledger.leaseMoney(db, tenancy.id), { owed: 0, depositDue: 0, credit: 2000, depositPaid: 8000 });

      // A prompt left open long ago doesn't block a new payment.
      await update(db, "payments", { id: small.id }, { status: "Pending", created: "2000-01-01T00:00:00+00:00" });
      assert.notEqual((await logic.payAccount(db, tenant, tenancy.id, { amount: 100 }, noLimit)).id, small.id);

      // When PayHero refuses the request, its reason is shown to that tenant and the administrator, and to nobody else.
      assert.match(mail[0].text, /wrong PIN/);
      await update(db, "payments", { status: "Pending" }, { status: "Failed" });
      for (const [answer, reason] of [
        ['{"error_code":"X","error_message":"Insufficient  service balance"}', "Insufficient service balance (error 400)"],
        ["<html>", "No reason given (error 400)"],
      ]) {
        refusal = answer;
        const refused = await logic.payAccount(db, tenant, tenancy.id, { amount: 100 }, noLimit);
        assert.equal(refused.status, "Failed");
        assert.equal(refused.failure, reason);
        const seen = async (who) => (await logic.dashboard(db, who)).payments.find((item) => item.id === refused.id);
        assert.equal((await seen(admin)).failure, reason);
        assert.equal((await seen(tenant)).failure, reason);
        assert.equal(JSON.stringify(await logic.dashboard(db, { id: 99999, role: "tenant" })).includes(reason), false);
        assert.ok(mail.at(-1).text.includes("PayHero's reason: " + reason));
        assert.match(mail.at(-1).text, /never got an M-Pesa prompt/);
        assert.doesNotMatch(mail.at(-1).text, /wrong PIN/);
      }
      assert.equal(mail.length, 3);
      console.log("Tenant payment checks passed.");
    } finally {
      await db.$disconnect();
    }
  }
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
