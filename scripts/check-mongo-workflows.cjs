const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
if (!process.argv.includes("--isolated")) {
  require("./test-mongo.cjs").runChecks([{ file: __filename, args: ["--isolated"] }]);
} else {
  if (!process.env.KODIRENT_TEST_DATABASE_URL) throw new Error("An isolated test database is required.");
  Object.assign(process.env, { DATABASE_URL: process.env.KODIRENT_TEST_DATABASE_URL, DEMO_MODE: "1", ADMIN_PHONE: "0712345678", SESSION_SECRET: "mongo-workflow-check-secret-at-least-32-characters" });
  require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: filename,
  }).outputText, filename);
  const { database, first, insert, transaction } = require("../lib/server/db.ts");
  const logic = require("../lib/server/logic.ts");
  const ledger = require("../lib/server/ledger.ts");
  const { today, now, Problem } = require("../lib/server/core.ts");
  async function main() {
    const db = await database();
    try {
      const admin = await first(db, "users", { where: { role: "admin" } });
      const owner = await logic.adminAction(db, admin, "/staff", { name: "Owner", phone: "0712345679", email: "owner@example.com", role: "owner" });
      const caretaker = await logic.adminAction(db, admin, "/staff", { name: "Caretaker", phone: "0712345680", email: "caretaker@example.com", role: "caretaker" });
      const property = await logic.adminAction(db, admin, "/properties", { name: "Mongo Court", owner: owner.id });
      const unit = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "M1", rent: 5000 });
      const tenancy = await logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Tenant", phone: "0712345681", due_day: 5, start_date: today().slice(0, 8) + "01", deposit: 2000 });
      assert.equal(typeof tenancy.id, "number");
      const tenant = await first(db, "users", { where: { id: tenancy.user_id } });
      const month = today().slice(0, 7);
      // Until the deposit is paid in full the room is held for the tenant, not occupied.
      const roomStatus = async () => {
        const room = (await logic.dashboard(db, admin)).units.find((row) => row.id === unit.id);
        const owned = (await logic.dashboard(db, { id: owner.id, role: "owner" })).properties[0];
        assert.deepEqual([owned.occupied, owned.reserved], [room.occupied, room.reserved], "The owner sees the same status");
        return room.occupied ? "occupied" : room.reserved ? "reserved" : "vacant";
      };
      assert.equal(await roomStatus(), "reserved");
      await assert.rejects(() => logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Other", phone: "0712345682", rent: 5000, due_day: 5, start_date: today(), deposit: 0 }));
      // The first month's rent is billed with the deposit, and the rent run never bills it again.
      assert.equal(await db.bills.count({ where: { lease_id: tenancy.id, kind: "Rent", period: month } }), 1);
      assert.equal((await logic.adminAction(db, admin, "/rent-run", { month })).count, 0);
      // Crafted filter objects are refused instead of reaching the database.
      for (const bad of [{ gt: 0 }, "1", [1], null]) {
        await assert.rejects(() => logic.adminAction(db, admin, "/bills", { lease_id: bad, kind: "Water", due: today(), amount: 1 }), (error) => error instanceof Problem && error.status === 400);
      }
      await assert.rejects(() => logic.payheroCallback(db, { response: { ExternalReference: { not: "" }, CheckoutRequestID: "x" } }), (error) => error instanceof Problem);

      // The refundable deposit is kept apart from the rent the tenant owes.
      assert.deepEqual(await ledger.leaseMoney(db, tenancy.id), { owed: 5000, depositDue: 2000, credit: 0, depositPaid: 0 });

      // Optional receipt fields can be null on multiple documents. Overpayments become credit.
      await logic.recordPayment(db, admin, tenancy.id, { amount: 1500, method: "Cash" });
      assert.equal(await roomStatus(), "reserved", "Part of a deposit does not occupy the room");
      await logic.recordPayment(db, admin, tenancy.id, { amount: 1500, method: "Cash" });
      assert.equal(await roomStatus(), "occupied");
      await logic.recordPayment(db, admin, tenancy.id, { amount: 5000, method: "Bank" });
      assert.deepEqual(await ledger.leaseMoney(db, tenancy.id), { owed: 0, depositDue: 0, credit: 1000, depositPaid: 2000 });
      await logic.adminAction(db, admin, "/bills", { lease_id: tenancy.id, kind: "Water", due: today(), amount: 500 });
      assert.deepEqual(await ledger.leaseMoney(db, tenancy.id), { owed: 0, depositDue: 0, credit: 500, depositPaid: 2000 });
      assert.equal((await ledger.ledgerReport(db, "2000-01-01", "2100-12-31")).balanced, true);
      const statement = await ledger.statement(db, tenancy.id);
      assert.equal(statement.balance, statement.owed - statement.credit);
      assert.equal(statement.depositBalance, 0);
      const depositLines = statement.lines.filter((line) => line.deposit);
      assert.equal(depositLines.reduce((sum, line) => sum + line.charge, 0), 2000);
      assert.equal(depositLines.reduce((sum, line) => sum + line.paid, 0), 2000);
      assert.match(await ledger.ledgerCsv(db, "2000-01-01", "2100-12-31"), /Tenant receivables/);
      assert.equal((await ledger.accountLedger(db, "1100", "2000-01-01", "2100-12-31")).closing, 0);

      const before = await db.leases.count();
      await assert.rejects(() => logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Other", phone: "0712345682", rent: 5000, due_day: 5, start_date: today(), deposit: 0 }));
      assert.equal(await db.leases.count(), before);
      assert.equal(await db.users.count({ where: { phone: "+254712345682" } }), 0, "Failed tenancy rolls back the new user");

      const tenantDashboard = await logic.dashboard(db, tenant);
      assert.equal(tenantDashboard.leases.length, 1);
      assert.ok(tenantDashboard.payments.every((payment) => payment.lease_id === tenancy.id));
      assert.equal((await logic.dashboard(db, { id: 99999, role: "tenant" })).leases.length, 0);
      await assert.rejects(() => logic.tenancyAccess(db, { id: 99999, role: "tenant" }, tenancy.id), (error) => error instanceof Problem && error.status === 404);
      const ownerDashboard = await logic.dashboard(db, { id: owner.id, role: "owner" });
      assert.equal(ownerDashboard.properties[0].collected, 6000);
      assert.equal(ownerDashboard.properties[0].deposits_held, 2000);
      assert.equal(ownerDashboard.properties[0].billed, 5500);
      assert.equal(ownerDashboard.properties[0].occupied, 1);
      await logic.updateWifi(db, admin, property.id, { wifi_name: "Mongo WiFi", wifi_password: "test-only-password", wifi_policy: "auto" });
      assert.equal((await logic.requestWifi(db, tenant, tenancy.id)).status, "Approved");
      const ticket = await logic.createTicket(db, tenant, { lease_id: tenancy.id, category: "Plumbing", description: "Leaking tap" });
      await logic.changeTicket(db, admin, ticket.id, { status: "Assigned", assignee: caretaker.id });
      const jobs = await logic.dashboard(db, { id: caretaker.id, role: "caretaker" });
      assert.equal(jobs.tickets.length, 1);
      assert.equal(jobs.tickets[0].updates.length, 1);

      // Duplicate receipts and concurrent allocations must remain safe.
      await logic.recordPayment(db, admin, tenancy.id, { amount: 100, method: "M-Pesa", reference: "MONGOTEST123" });
      await assert.rejects(() => logic.recordPayment(db, admin, tenancy.id, { amount: 100, method: "M-Pesa", reference: "MONGOTEST123" }), (error) => error instanceof Problem && error.status === 409);
      const ids = await Promise.all(Array.from({ length: 4 }, (_, n) => insert(db, "audit", { actor: null, event: "concurrent-test", detail: String(n), created: now() })));
      assert.equal(new Set(ids.map((row) => row.id)).size, 4);
      const bulk = { property_id: property.id, first: 1, last: 3, prefix: "B", rent: 2500 };
      assert.equal((await logic.adminAction(db, admin, "/units/bulk", bulk)).created, 3);
      assert.equal((await logic.adminAction(db, admin, "/units/bulk", bulk)).existing, 3);

      const settled = await logic.tenancyAction(db, admin, tenancy.id, "end", { damage: 200, method: "Cash" });
      assert.equal(settled.refund, 2400);
      assert.equal(await roomStatus(), "vacant");
      assert.equal((await ledger.ledgerReport(db, "2000-01-01", "2100-12-31")).balanced, true);
      const replacement = await logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Next tenant", phone: "0712345683", rent: 5000, due_day: 5, start_date: today(), deposit: 0 });
      assert.ok(replacement.id > tenancy.id);
      const dashboard = await logic.dashboard(db, admin);
      assert.ok(dashboard.units.some((room) => room.id === unit.id && room.occupied === 1));
      await logic.deliverSms(db);
      assert.ok(await db.sms.count({ where: { status: "Demo" } }) > 0);
      // "Simulate next month" bills one tenancy for the next unbilled month, one month per click.
      const trialUnit = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "M9", rent: 700 });
      const trial = await logic.adminAction(db, admin, "/leases", { unit_id: trialUnit.id, name: "Trial", phone: "0712345699", due_day: 5, start_date: today(), deposit: 0 });
      const one = await logic.tenancyAction(db, admin, trial.id, "next-month", {});
      const two = await logic.tenancyAction(db, admin, trial.id, "next-month", {});
      assert.ok(one.period > month && two.period > one.period);
      assert.equal((await ledger.leaseMoney(db, trial.id)).owed, 2100, "The first month and two more");
      await logic.tenancyAction(db, admin, trial.id, "end", { damage: 0 });

      console.log("MongoDB workflow checks passed: rentals, billing, credit, ledger, permissions, Wi-Fi, repairs, receipts, concurrent IDs, move-out and SMS.");
    } finally { await db.$disconnect(); }
  }
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
