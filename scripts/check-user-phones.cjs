// Read-only diagnostics. Do not call database(), which seeds application data.

const references = [
  ["leases", "user_id"], ["properties", "owner_id"], ["tickets", "assignee"],
  ["ticket_updates", "actor"], ["sessions", "user_id"], ["email_codes", "user_id"],
  ["audit", "actor"], ["notices", "given_by"], ["wifi_requests", "decided_by"],
];

async function inspectUserPhones(client) {
  const groups = await client.users.aggregateRaw({ pipeline: [
    { $group: { _id: "$phone", count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $sort: { count: -1, _id: 1 } },
  ] });
  const report = [];
  for (const group of groups) {
    const users = await client.users.findRaw({
      filter: { phone: group._id },
      options: { projection: { _id: 1, id: 1, name: 1, role: 1, activated: 1, email: 1, pin_hash: 1 } },
    });
    const accounts = [];
    for (const user of users) {
      const linkedRecords = {};
      for (const [collection, field] of references) {
        const rows = await client[collection].aggregateRaw({ pipeline: [
          { $match: { [field]: user._id } }, { $count: "count" },
        ] });
        if (rows[0]?.count) linkedRecords[`${collection}.${field}`] = rows[0].count;
      }
      accounts.push({
        id: user._id,
        idType: typeof user._id === "number" ? "number" : typeof user._id === "object" && user._id?.$oid ? "ObjectId" : typeof user._id,
        ...(user.id !== undefined ? { legacyId: user.id } : {}),
        name: user.name, role: user.role, activated: user.activated,
        hasEmail: Boolean(user.email), hasPin: Boolean(user.pin_hash), linkedRecords,
      });
    }
    report.push({ phone: group._id ?? null, count: group.count, accounts });
  }
  return report;
}

exports.inspectUserPhones = inspectUserPhones;

if (require.main === module) {
  const { PrismaClient } = require("@prisma/client");
  require("dotenv").config({ path: [".env.local", ".env"], quiet: true });
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== "--database" || !/^[A-Za-z0-9_-]+$/.test(args[1]))) {
    console.error("Usage: node scripts/check-user-phones.cjs [--database database_name]");
    process.exit(1);
  }
  let url;
  try {
    url = new URL(process.env.DATABASE_URL);
    if (!["mongodb:", "mongodb+srv:"].includes(url.protocol) || !url.pathname.slice(1)) throw new Error();
  } catch {
    console.error("Set DATABASE_URL to a MongoDB connection string with a database name.");
    process.exit(1);
  }
  if (args.length) url.pathname = "/" + args[1];
  const client = new PrismaClient({ datasourceUrl: url.toString() });
  inspectUserPhones(client).then(async (report) => {
    const userShapes = await client.users.aggregateRaw({ pipeline: [
      { $group: { _id: { role: "$role", idType: { $type: "$_id" } }, count: { $sum: 1 } } },
      { $sort: { "_id.role": 1, "_id.idType": 1 } },
    ] });
    const collections = await client.$runCommandRaw({ listCollections: 1, nameOnly: true });
    console.log(JSON.stringify({
      readOnly: true, database: url.pathname.slice(1),
      collections: collections.cursor.firstBatch.map((collection) => collection.name),
      userShapes, duplicatePhoneGroups: report,
    }, null, 2));
    if (report.length) {
      console.log("No records were changed. Correct each account's phone or review a same-person merge before running pnpm exec prisma db push again.");
      process.exitCode = 1;
    }
  }).catch((error) => {
    console.error(`Could not inspect user phones${error.code ? ` (${error.code})` : ""}. Check database configuration and connectivity.`);
    process.exitCode = 1;
  }).finally(() => client.$disconnect());
}
