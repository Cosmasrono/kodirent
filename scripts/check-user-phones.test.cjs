const assert = require("node:assert/strict");
const { test } = require("node:test");
const { isDeepStrictEqual } = require("node:util");
const { inspectUserPhones } = require("./check-user-phones.cjs");

function readOnlyClient(groups, users, links = {}) {
  const snapshot = structuredClone({ groups, users, links });
  const calls = [];
  const delegates = new Map();
  const client = new Proxy({}, {
    get(_target, collection) {
      if (!delegates.has(collection)) {
        delegates.set(collection, new Proxy({}, {
          get(_delegate, operation) {
            assert.ok(["aggregateRaw", "findRaw"].includes(operation), `Unexpected database operation: ${String(collection)}.${String(operation)}`);
            return async (query) => {
              calls.push({ collection, operation, query: structuredClone(query) });
              if (collection === "users" && operation === "aggregateRaw") return structuredClone(groups);
              if (collection === "users" && operation === "findRaw") {
                return users.filter((user) => (user.phone ?? null) === query.filter.phone).map((user) =>
                  Object.fromEntries(Object.keys(query.options.projection).filter((key) => key in user).map((key) => [key, structuredClone(user[key])])),
                );
              }
              assert.equal(operation, "aggregateRaw");
              const [{ $match: match }, { $count: countName }] = query.pipeline;
              assert.equal(countName, "count");
              const [[field, id]] = Object.entries(match);
              const count = (links[collection] ?? []).filter((row) => isDeepStrictEqual(row[field], id)).length;
              return count ? [{ count }] : [];
            };
          },
        }));
      }
      return delegates.get(collection);
    },
  });
  return { client, calls, assertUnchanged: () => assert.deepEqual({ groups, users, links }, snapshot) };
}

test("reports every duplicate account and preserves numeric, UUID and ObjectId identities", async () => {
  const phone = "+254700000000";
  const uuid = "54ea47ad-0cd2-4bb3-bd1a-54098170e684";
  const oid = { $oid: "507f1f77bcf86cd799439011" };
  const users = [
    { _id: 7, name: "Local tenant", phone, role: "tenant", activated: 1 },
    { _id: uuid, id: "legacy-reference", name: "Legacy customer", phone, role: "customer", activated: 0 },
    { _id: oid, name: "ObjectId account", phone, role: "doctor" },
    { _id: 8, name: "Unique account", phone: "+254700000001", role: "tenant" },
  ];
  const links = {
    leases: [{ user_id: 7 }, { user_id: 7 }, { user_id: "7" }],
    properties: [{ owner_id: uuid }],
    tickets: [{ assignee: oid }],
    ticket_updates: [{ actor: uuid }],
    sessions: [{ user_id: 7 }],
    email_codes: [{ user_id: oid }],
    audit: [{ actor: uuid }],
    notices: [{ given_by: 7 }],
    wifi_requests: [{ decided_by: oid }],
  };
  const db = readOnlyClient([{ _id: phone, count: 3 }], users, links);
  const report = await inspectUserPhones(db.client);
  assert.equal(report.length, 1);
  assert.equal(report[0].phone, phone);
  assert.equal(report[0].count, 3);
  assert.deepEqual(report[0].accounts.map(({ id, idType }) => ({ id, idType })), [
    { id: 7, idType: "number" }, { id: uuid, idType: "string" }, { id: oid, idType: "ObjectId" },
  ]);
  assert.equal(report[0].accounts[1].legacyId, "legacy-reference");
  assert.deepEqual(report[0].accounts.map((account) => account.linkedRecords), [
    { "leases.user_id": 2, "sessions.user_id": 1, "notices.given_by": 1 },
    { "properties.owner_id": 1, "ticket_updates.actor": 1, "audit.actor": 1 },
    { "tickets.assignee": 1, "email_codes.user_id": 1, "wifi_requests.decided_by": 1 },
  ]);
  const grouping = db.calls[0].query.pipeline;
  assert.equal(grouping.find((stage) => stage.$group)?.$group._id, "$phone");
  assert.deepEqual(grouping.find((stage) => stage.$match)?.$match, { count: { $gt: 1 } });
  db.assertUnchanged();
});

test("reports credential presence without leaking email, PIN hashes or other stored secrets", async () => {
  const phone = "+254700000000";
  const email = "private-contact+do-not-print@example.test";
  const hash = "private-salt:private-pin-hash-do-not-print";
  const password = "private-legacy-password-do-not-print";
  const db = readOnlyClient([{ _id: phone, count: 2 }], [
    { _id: 1, phone, name: "Registered account", role: "tenant", activated: 1, email, pin_hash: hash, password },
    { _id: 2, phone, name: "Unregistered account", role: "tenant", activated: 0, email: null, pin_hash: null },
  ]);
  const report = await inspectUserPhones(db.client);
  assert.deepEqual(report[0].accounts.map(({ hasEmail, hasPin }) => ({ hasEmail, hasPin })), [
    { hasEmail: true, hasPin: true }, { hasEmail: false, hasPin: false },
  ]);
  const serialized = JSON.stringify(report);
  for (const secret of [email, hash, password]) assert.equal(serialized.includes(secret), false);
  for (const account of report[0].accounts) {
    assert.equal("email" in account, false);
    assert.equal("pin_hash" in account, false);
    assert.equal("password" in account, false);
  }
  db.assertUnchanged();
});

test("a clean collection produces no report and does not inspect unrelated accounts", async () => {
  const db = readOnlyClient([], [{ _id: 1, phone: "+254700000001", role: "tenant" }]);
  assert.deepEqual(await inspectUserPhones(db.client), []);
  assert.deepEqual(db.calls.map(({ collection, operation }) => ({ collection, operation })), [
    { collection: "users", operation: "aggregateRaw" },
  ]);
  db.assertUnchanged();
});

test("missing and null phone values remain visible as a duplicate null group", async () => {
  const db = readOnlyClient([{ _id: null, count: 2 }], [
    { _id: 1, name: "Missing phone", role: "tenant" },
    { _id: 2, name: "Null phone", phone: null, role: "tenant" },
  ]);
  const report = await inspectUserPhones(db.client);
  assert.equal(report[0].phone, null);
  assert.equal(report[0].count, 2);
  assert.deepEqual(report[0].accounts.map((account) => account.id), [1, 2]);
  db.assertUnchanged();
});
