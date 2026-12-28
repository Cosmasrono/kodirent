import { PrismaClient, type Prisma } from "@prisma/client";
import { DEMO, PAYHERO_AUTH, PUBLIC_URL, Problem, emailAddress, phone, type Row } from "./core";
import { backfillLedger, ledgerComplete } from "./ledger";

export type Client = PrismaClient;
export type Db = Prisma.TransactionClient;
export type Collection = "users" | "properties" | "units" | "leases" | "bills" | "payments" |
  "tickets" | "ticket_updates" | "photos" | "sessions" | "auth_limits" | "email_codes" |
  "audit" | "sms" | "accounts" | "journal" | "journal_lines" | "allocations" | "notices" |
  "settings" | "wifi_requests" | "reminders" | "move_outs";
type Options = { where?: Row; select?: Row; orderBy?: Row | Row[]; take?: number };
type Delegate = {
  findMany(options: Options): Promise<Row[]>;
  findFirst(options: Options): Promise<Row | null>;
  create(options: { data: Row }): Promise<Row>;
  updateMany(options: { where: Row; data: Row }): Promise<{ count: number }>;
  deleteMany(options: { where: Row }): Promise<{ count: number }>;
};
const delegate = (db: Db, table: Collection) => db[table] as unknown as Delegate;

export function find(db: Db, table: Collection, options: Options = {}) { return delegate(db, table).findMany(options); }
export function first(db: Db, table: Collection, options: Options = {}) { return delegate(db, table).findFirst(options); }
export async function update(db: Db, table: Collection, where: Row, data: Row) {
  const result = await delegate(db, table).updateMany({ where, data });
  return { id: 0, changes: result.count };
}
export async function remove(db: Db, table: Collection, where: Row = {}) {
  const result = await delegate(db, table).deleteMany({ where });
  return { id: 0, changes: result.count };
}
const naturalKeys: Partial<Record<Collection, string>> = {
  sessions: "token", auth_limits: "key", email_codes: "challenge", accounts: "code",
  settings: "key", reminders: "bill_id", move_outs: "lease_id",
};
const ignoreKeys: Partial<Record<Collection, string[]>> = {
  users: ["phone"], properties: ["name"], units: ["property_id", "label"], bills: ["lease_id", "kind", "period"], settings: ["key"],
};

/** A transaction also protects allocation of the numeric IDs used by the existing API. */
export async function insert(db: Db, table: Collection, data: Row, ignoreExisting = false) {
  return transaction(db, async (tx) => {
    if (ignoreExisting) {
      const keys = ignoreKeys[table];
      if (!keys) throw new Error(`No idempotency key for ${table}`);
      const existing = await first(tx, table, { where: Object.fromEntries(keys.map((key) => [key, data[key]])) });
      if (existing) return { id: Number(existing.id ?? 0), changes: 0 };
    }
    const record = { ...data };
    if (!naturalKeys[table] && record.id === undefined) {
      const counter = await tx.counters.upsert({ where: { key: table }, create: { key: table, value: 1 }, update: { value: { increment: 1 } } });
      record.id = counter.value;
    }
    for (const field of nullableFields[table] ?? []) record[field] ??= null;
    const created = await delegate(tx, table).create({ data: record });
    return { id: Number(created.id ?? created.bill_id ?? created.lease_id ?? 0), changes: 1 };
  });
}

/** Inserts several rows with one ID allocation and one write, instead of two round trips per row. */
export async function insertMany(db: Db, table: Collection, rows: Row[]) {
  if (!rows.length) return;
  await transaction(db, async (tx) => {
    const counter = await tx.counters.upsert({ where: { key: table }, create: { key: table, value: rows.length }, update: { value: { increment: rows.length } } });
    const firstId = counter.value - rows.length + 1;
    const data = rows.map((row, index) => {
      const record: Row = { ...row, id: firstId + index };
      for (const field of nullableFields[table] ?? []) record[field] ??= null;
      return record;
    });
    await (tx[table] as unknown as { createMany(options: { data: Row[] }): Promise<unknown> }).createMany({ data });
  });
}

/**
 * Runs independent reads at the same time. The database is far away, so each round trip is slow;
 * waiting for them one by one adds up. Inside a transaction they run one after another, because
 * a MongoDB transaction can't run queries in parallel.
 */
export async function together<T extends readonly unknown[]>(db: Db, ...tasks: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  if ("$transaction" in db) return (await Promise.all(tasks.map((task) => task()))) as unknown as T;
  const results: unknown[] = [];
  for (const task of tasks) results.push(await task());
  return results as unknown as T;
}

export async function save(db: Db, table: Collection, data: Row, key: string, fields: string[]) {
  return transaction(db, async (tx) => {
    const where = { [key]: data[key] };
    if (await first(tx, table, { where })) return update(tx, table, where, Object.fromEntries(fields.map((field) => [field, data[field]])));
    return insert(tx, table, data);
  });
}

/** Retries Mongo write conflicts; callbacks contain database work, never outbound messages. */
export async function transaction<T>(db: Db, work: (tx: Db) => Promise<T>): Promise<T> {
  if (!("$transaction" in db)) return work(db);
  for (let attempt = 0; ; attempt++) {
    try { return await (db as Client).$transaction(work, { maxWait: 15000, timeout: 60000 }); }
    catch (error) {
      const code = (error as { code?: string }).code;
      if (attempt >= 4 || !["P2034", "P2002"].includes(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 30 * 2 ** attempt));
    }
  }
}

const nullableFields: Partial<Record<Collection, string[]>> = {
  users: ["pin_hash", "email"], properties: ["owner_id", "wifi_name", "wifi_password"], units: ["kind", "rent"], leases: ["end_date"],
  payments: ["bill_id", "lease_id", "account_ref", "gateway_ref", "checkout_ref", "receipt"],
  tickets: ["assignee", "bill_id"], audit: ["actor"], sms: ["bill_id"], journal: ["lease_id"],
  allocations: ["payment_id", "bill_id"], notices: ["given_by"], wifi_requests: ["decided", "decided_by", "note"],
};

const cache = globalThis as unknown as { kodirentMongo?: Client; kodirentMongoReady?: Promise<Client> };
export function database(): Promise<Client> {
  cache.kodirentMongoReady ??= prepare().catch((error) => { cache.kodirentMongoReady = undefined; throw error; });
  return cache.kodirentMongoReady;
}

function checkConfiguration() {
  const problems: string[] = [];
  if (!/^mongodb(?:\+srv)?:\/\//.test(process.env.DATABASE_URL || "")) problems.push("Set DATABASE_URL to your MongoDB connection string.");
  if (!DEMO) {
    if ((process.env.SESSION_SECRET || "").length < 32) problems.push("Set a SESSION_SECRET of at least 32 characters.");
    if (!process.env.ADMIN_PHONE) problems.push("Set ADMIN_PHONE.");
    if (!process.env.ADMIN_EMAIL) problems.push("Set ADMIN_EMAIL.");
    if (PAYHERO_AUTH && !/^\d+$/.test(process.env.PAYHERO_CHANNEL_ID || "")) problems.push("Set a numeric PAYHERO_CHANNEL_ID.");
    if (PUBLIC_URL && !PUBLIC_URL.startsWith("https://")) problems.push("PUBLIC_URL must start with https://, or leave it out.");
  }
  if (problems.length) throw new Problem("Server setup incomplete: " + problems.join(" "), 503);
}

/**
 * Drops connections unused for a minute. The network closes quiet ones without telling us, and the
 * next person to open the app would get "MongoDB is unavailable".
 *
 * Opening a connection takes seconds, so enough stay ready for a whole dashboard. Not on Vercel, where
 * many short-lived copies of the app could together use up the database's connection limit.
 */
function databaseUrl(): string {
  let url = process.env.DATABASE_URL!;
  for (const [option, value] of Object.entries({ maxIdleTimeMS: 60000, ...(process.env.VERCEL ? {} : { minPoolSize: 14 }) })) {
    if (!new RegExp(`[?&]${option}=`, "i").test(url)) url += `${url.includes("?") ? "&" : "?"}${option}=${value}`;
  }
  return url;
}

/** Whether everything the setup in `prepare` would add is already there. If unsure, it says no. */
async function alreadySetUp(client: Client): Promise<boolean> {
  const adminPhone = phone(process.env.ADMIN_PHONE || (DEMO ? "0712345678" : ""));
  const adminEmail = process.env.ADMIN_EMAIL ? emailAddress(process.env.ADMIN_EMAIL) : null;
  const [settings, admin, holder, sending, books, demo] = await Promise.all([
    client.settings.count({ where: { key: { in: ["auto_billing", "billing_day", "auto_billing_since"] } } }),
    first(client, "users", { where: { phone: adminPhone }, select: { id: true } }),
    adminEmail ? first(client, "users", { where: { email: adminEmail }, select: { phone: true } }) : null,
    first(client, "sms", { where: { status: "Sending" }, select: { id: true } }),
    ledgerComplete(client),
    DEMO ? first(client, "properties", { where: { name: "Green Court" }, select: { id: true } }) : null,
  ]);
  if (settings !== 3 || !admin || sending || !books) return false;
  if (adminEmail && holder?.phone !== adminPhone) return false;
  return !DEMO || Boolean(demo && await client.units.count({ where: { property_id: Number(demo.id), label: { in: ["B12", "B13", "C04"] } } }) === 3);
}

async function prepare(): Promise<Client> {
  checkConfiguration();
  const client = cache.kodirentMongo ??= new PrismaClient({ datasourceUrl: databaseUrl() });
  await client.$connect();
  const { ensureMongoIndexes } = await import("./mongo-indexes");
  // After the first run there is normally nothing to set up, and checking takes far fewer trips.
  const [, ready] = await Promise.all([ensureMongoIndexes(client), alreadySetUp(client)]);
  if (ready) return client;
  await transaction(client, async (tx) => {
    const kenyaNow = new Date(Date.now() + 3 * 3600_000);
    const nextMonth = new Date(Date.UTC(kenyaNow.getUTCFullYear(), kenyaNow.getUTCMonth() + 1, 1)).toISOString().slice(0, 7);
    for (const [key, value] of [["auto_billing", "on"], ["billing_day", "5"], ["auto_billing_since", nextMonth]]) await insert(tx, "settings", { key, value }, true);
    const admin = phone(process.env.ADMIN_PHONE || (DEMO ? "0712345678" : ""));
    await insert(tx, "users", { name: "Property Admin", phone: admin, role: "admin" }, true);
    // The administrator signs in with ADMIN_EMAIL. Changing it there also changes it here.
    const adminEmail = process.env.ADMIN_EMAIL ? emailAddress(process.env.ADMIN_EMAIL) : null;
    if (adminEmail) {
      const holder = await first(tx, "users", { where: { email: adminEmail }, select: { phone: true } });
      if (!holder) await update(tx, "users", { phone: admin, role: "admin" }, { email: adminEmail });
      else if (holder.phone !== admin) console.error("KodiRent: ADMIN_EMAIL already belongs to another person, so it was not used.");
    }
    await update(tx, "sms", { status: "Sending" }, { status: "Uncertain" });
    await backfillLedger(tx);
    if (DEMO) {
      await insert(tx, "properties", { name: "Green Court" }, true);
      const property = await first(tx, "properties", { where: { name: "Green Court" } });
      for (const label of ["B12", "B13", "C04"]) await insert(tx, "units", { property_id: property!.id, label }, true);
    }
  });
  return client;
}
