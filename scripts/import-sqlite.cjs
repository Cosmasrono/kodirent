// Optional one-time import. Reads SQLite without changing it; refuses a nonempty MongoDB destination.
const { DatabaseSync } = require("node:sqlite");
const { PrismaClient, Prisma } = require("@prisma/client");
const path = require("node:path");
require("dotenv").config({ path: [".env.local", ".env"], quiet: true });

async function main() {
  const source = path.resolve(process.argv[2] || "kodirent-demo.db");
  const sqlite = new DatabaseSync(source, { readOnly: true });
  const prisma = new PrismaClient();
  try {
    const tables = new Set(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => row.name));
    const models = Prisma.dmmf.datamodel.models.filter((model) => model.name !== "counters");
    // Re-check emptiness inside the transaction to avoid mixing old and new accounts.
    let imported = 0;
    await prisma.$transaction(async (tx) => {
      for (const model of models) if (await tx[model.name].count()) throw new Error(`Import stopped: MongoDB collection ${model.name} already has records. Choose an empty database.`);
      if (await tx.counters.count()) throw new Error("Import stopped: MongoDB already has ID counters. Choose an empty database.");
      for (const model of models) {
        if (!tables.has(model.name)) continue;
        const fields = new Set(model.fields.map((field) => field.name));
        const rows = sqlite.prepare(`SELECT * FROM "${model.name}"`).all();
        let maxId = 0;
        for (const row of rows) {
          const data = Object.fromEntries(Object.entries(row).filter(([key]) => fields.has(key)));
          // Existing sessions and verification codes are intentionally not migrated.
          if (["sessions", "email_codes", "auth_limits"].includes(model.name)) continue;
          await tx[model.name].create({ data });
          maxId = Math.max(maxId, Number(data.id || 0));
          imported++;
        }
        if (model.fields.some((field) => field.name === "id")) await tx.counters.create({ data: { key: model.name, value: maxId } });
      }
    }, { timeout: 120000, maxWait: 15000 });
    console.log(`Imported ${imported} records to MongoDB. SQLite is unchanged. Sign in again with your existing PIN.`);
  } finally { sqlite.close(); await prisma.$disconnect(); }
}
main().catch((error) => { console.error(error.code ? `MongoDB import failed (${error.code}). Check database configuration and connectivity.` : error.message); process.exitCode = 1; });
