// Shows the ledger entries for a new tenant, next month's rent and the payments, in a throwaway
// database. Nothing touches your real records and nothing is sent.   node scripts/simulate-month.cjs
const fs = require("node:fs");
const ts = require("typescript");

if (!process.argv.includes("--isolated")) {
  require("./test-mongo.cjs").runChecks([{ file: __filename, args: ["--isolated"] }]);
} else {
  Object.assign(process.env, {
    DATABASE_URL: process.env.KODIRENT_TEST_DATABASE_URL, DEMO_MODE: "1", ADMIN_PHONE: "0712345678",
    SESSION_SECRET: "simulation-secret-with-at-least-32-characters",
  });
  if (!process.env.DATABASE_URL) throw new Error("An isolated test database is required.");
  require.extensions[".ts"] = (module, filename) => module._compile(ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }, fileName: filename,
  }).outputText, filename);
  const { database, first, find } = require("../lib/server/db.ts");
  const logic = require("../lib/server/logic.ts");
  const ledger = require("../lib/server/ledger.ts");
  const { today } = require("../lib/server/core.ts");

  const names = Object.fromEntries(ledger.ACCOUNTS.map(([code, name]) => [code, name]));
  let seen = 0;

  async function main() {
    const db = await database();
    async function show(title) {
      console.log(`\n=== ${title}`);
      const entries = await find(db, "journal", { where: { id: { gt: seen } }, orderBy: [{ id: "asc" }] });
      if (!entries.length) console.log("  (nothing posted)");
      for (const entry of entries) {
        seen = entry.id;
        console.log(`  ${entry.date}  ${entry.memo.split(" · ")[0]}`);
        for (const line of await find(db, "journal_lines", { where: { journal_id: entry.id } })) {
          const side = line.debit ? `Dr ${line.debit}` : `       Cr ${line.credit}`;
          console.log(`     ${line.account} ${names[line.account].padEnd(26)} ${side}`);
        }
      }
    }
    try {
      const admin = await first(db, "users", { where: { role: "admin" } });
      const property = await logic.adminAction(db, admin, "/properties", { name: "Sample Court" });
      const unit = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "D2", rent: 8000 });
      const [year, month] = today().split("-").map(Number);
      const next = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 7);
      const tenancy = await logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Sample Tenant", phone: "0700000001", due_day: 5, start_date: today(), deposit: 8000 });
      await show("1. Tenant added with an 8,000 deposit");
      await logic.adminAction(db, admin, "/rent-run", { month: next });
      await show(`2. Rent billed for next month (${next})`);
      await logic.recordPayment(db, admin, tenancy.id, { amount: 16000, method: "M-Pesa", reference: "SAMPLE0001" });
      await show("3. Tenant pays 16,000 by M-Pesa today");

      console.log("\n=== Balances (including next month)");
      const totals = {};
      for (const line of await find(db, "journal_lines", {})) totals[line.account] = (totals[line.account] || 0) + line.debit - line.credit;
      for (const code of Object.keys(totals).sort()) {
        const value = totals[code];
        console.log(`  ${code} ${names[code].padEnd(26)} ${Math.abs(value)} ${value > 0 ? "Dr" : value < 0 ? "Cr" : ""}`);
      }
    } finally {
      await db.$disconnect();
    }
  }
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
