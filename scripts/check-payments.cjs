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

      // A new tenant can pay just the deposit, the full amount, or anything from the deposit up.
      refusal = null;
      let person = 0;
      const moveIn = async (pay) => {
        const n = ++person;
        const room = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: `N${n}`, rent: 5000 });
        const item = await logic.adminAction(db, admin, "/leases", { unit_id: room.id, name: `New ${n}`, phone: `071234569${n}`, due_day: 5, start_date: today(), deposit: 8000 });
        const who = await first(db, "users", { where: { id: item.user_id } });
        statusReply = { status: "SUCCESS", provider_reference: `TESTRCPTN${n}` };
        await logic.syncGateway(db, await pay(item, who));
        const occupied = (await logic.dashboard(db, admin)).units.find((row) => row.id === room.id).occupied;
        return { id: item.id, occupied, ...(await ledger.leaseMoney(db, item.id)) };
      };
      const leaseSeen = async (id, who = admin) => (await logic.dashboard(db, who)).leases.find((row) => row.id === id);
      const billRentNow = () => logic.adminAction(db, admin, "/rent-run", { month: today().slice(0, 7) });
      const textsTo = async (id) => {
        const { user_id } = await first(db, "leases", { where: { id } });
        return (await db.sms.findMany({ where: { phone: (await first(db, "users", { where: { id: user_id } })).phone } })).map((row) => row.message);
      };
      const thisMonth = new Date(`${today().slice(0, 7)}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

      // Only the deposit: the room is secured and this month's rent stays unpaid.
      const onlyDeposit = await moveIn((item, who) => logic.payAccount(db, who, item.id, { amount: 8000 }, noLimit));
      assert.deepEqual([onlyDeposit.occupied, onlyDeposit.depositDue, onlyDeposit.owed, onlyDeposit.credit], [1, 0, 5000, 0]);
      const messages = await textsTo(onlyDeposit.id);
      assert.ok(messages.some((text) => text.includes(`To pay: deposit KSh 8,000 and ${thisMonth} rent KSh 5,000.`)));
      assert.ok(messages.some((text) => text.includes(`${thisMonth} rent still unpaid: KSh 5,000.`)));
      // A custom amount: what is above the deposit goes to the rent.
      const between = await moveIn((item, who) => logic.payAccount(db, who, item.id, { amount: 9500 }, noLimit));
      assert.deepEqual([between.occupied, between.depositDue, between.owed, between.credit], [1, 0, 3500, 0]);
      // The full amount settles both, and the rent run doesn't bill the month again.
      const full = await moveIn((item, who) => logic.payAccount(db, who, item.id, { amount: 13000 }, noLimit));
      assert.deepEqual([full.occupied, full.depositDue, full.owed, full.credit], [1, 0, 0, 0]);
      assert.equal((await billRentNow()).count, 0);
      assert.deepEqual(await ledger.leaseMoney(db, full.id), { owed: 0, depositDue: 0, credit: 0, depositPaid: 8000 });

      // A tenant who moved in long ago isn't billed for that old month: the next automatic rent is shown.
      const oldRoom = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "OLD", rent: 5000 });
      const old = await logic.adminAction(db, admin, "/leases", { unit_id: oldRoom.id, name: "Old Tenant", phone: "0712345600", due_day: 5, start_date: "2020-03-10", deposit: 0 });
      const since = (await logic.getSettings(db)).auto_billing_since;
      for (const who of [admin, { id: old.user_id, role: "tenant" }]) {
        const seen = await leaseSeen(old.id, who);
        assert.deepEqual([seen.rent_billed, seen.next_rent], [0, `${since}-05`]);
      }
      assert.equal((await ledger.statement(db, old.id)).rentBilled, false);
      await logic.recordPayment(db, admin, old.id, { amount: 1, method: "Cash" });
      // Once that month is billed, the date moves on by a month.
      await logic.adminAction(db, admin, "/rent-run", { month: since });
      const later = await leaseSeen(old.id);
      assert.equal(later.rent_billed, 1);
      assert.ok(later.next_rent > `${since}-05` && later.next_rent.endsWith("-05"));
      await logic.updateSettings(db, admin, { auto_billing: "off", billing_day: 5 });
      assert.equal((await leaseSeen(old.id)).next_rent, null);
      // Paying from the rent bill still settles the deposit first, so the room is secured.
      const viaRent = await moveIn(async (item, who) => {
        const rentBill = await first(db, "bills", { where: { lease_id: item.id, kind: "Rent" } });
        return logic.startPayment(db, who, { amount: 8000 }, rentBill.id, noLimit);
      });
      assert.deepEqual([viaRent.occupied, viaRent.depositDue, viaRent.owed], [1, 0, 5000]);
      assert.equal((await ledger.ledgerReport(db, "2000-01-01", "2100-12-31")).balanced, true);
      console.log("Tenant payment checks passed.");
    } finally {
      await db.$disconnect();
    }
  }
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
