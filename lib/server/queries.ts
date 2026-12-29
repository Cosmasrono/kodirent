import { ensure, type Row, today } from "./core";
import { find, first, insert, update, transaction, together, type Db, type Collection } from "./db";

const total = (rows: Row[], field: string) => rows.reduce((sum, row) => sum + Number(row[field] ?? 0), 0);
const ids = (rows: Row[]) => rows.map((row) => row.id);
const asc = { id: "asc" };
export async function sumRow(db: Db, table: Collection, field: string, where: Row) {
  return { v: total(await find(db, table, { where, select: { [field]: true } }), field) };
}

export async function bumpRate(db: Db, key: string, current: number, window: number) {
  return transaction(db, async (tx) => {
    const row = await first(tx, "auth_limits", { where: { key } });
    const reset = !row || current - Number(row.started) >= window;
    const attempts = reset ? 1 : Number(row.attempts) + 1;
    if (row) await update(tx, "auth_limits", { key }, { attempts, ...(reset ? { started: current } : {}) });
    else await insert(tx, "auth_limits", { key, started: current, attempts });
    return { attempts };
  });
}
export async function incrementCodeAttempt(db: Db, challenge: unknown, email: string, current: number): Promise<(Row & { attempts: number }) | null> {
  return transaction(db, async (tx) => {
    const where = { challenge, email, expires: { gt: current }, attempts: { lt: 5 } };
    const row = await first(tx, "email_codes", { where });
    if (!row) return null;
    await update(tx, "email_codes", where, { attempts: { increment: 1 } });
    return { ...row, attempts: Number(row.attempts) + 1 };
  });
}
/** The signed-in person, found with their session in one round trip instead of two. */
export async function sessionActor(db: Db, token: string, current: number): Promise<Row | null> {
  const rows = await db.sessions.aggregateRaw({ pipeline: [
    { $match: { _id: token, expires: { $gt: current } } },
    { $lookup: { from: "users", localField: "user_id", foreignField: "_id", as: "user" } },
    { $unwind: "$user" },
    { $project: { _id: 0, id: "$user._id", name: "$user.name", phone: "$user.phone", email: { $ifNull: ["$user.email", null] }, role: "$user.role" } },
  ] }) as unknown as Row[];
  return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
}

/**
 * "Tenant · Property Room X" for journal memos, remembered only for the length of one transaction
 * (a transaction client is short-lived), so a save doesn't reload the tenancy just to name it.
 */
const labels = new WeakMap<object, Map<unknown, string>>();
export function rememberedLabel(db: Db, id: unknown): string | undefined {
  return labels.get(db)?.get(id);
}

export async function tenancyRecord(db: Db, id: unknown): Promise<Row | null> {
  const row = await first(db, "leases", { where: { id } });
  if (!row) return null;
  const [unit, user, notice] = await together(db,
    () => first(db, "units", { where: { id: row.unit_id } }),
    () => first(db, "users", { where: { id: row.user_id } }),
    () => first(db, "notices", { where: { lease_id: id, status: "Active" } }));
  const property = unit && await first(db, "properties", { where: { id: unit.property_id } });
  if (!unit || !user || !property) return null;
  if (!("$transaction" in db)) {
    if (!labels.has(db)) labels.set(db, new Map());
    labels.get(db)!.set(id, `${user.name} · ${property.name} Room ${unit.label}`);
  }
  return { ...row, room: unit.label, property: property.name, property_id: property.id,
    tenant: user.name, phone: user.phone, email: user.email, activated: user.activated,
    notice_move_out: notice?.move_out ?? null, notice_given_on: notice?.given_on ?? null };
}
export async function billRecord(db: Db, id: unknown): Promise<Row | null> {
  const [row, paid] = await together(db,
    () => first(db, "bills", { where: { id } }),
    () => sumRow(db, "allocations", "amount", { bill_id: id }));
  return row ? { ...row, paid: paid.v } : null;
}
export async function rentCandidates(db: Db, period: string) {
  const rows = await find(db, "leases", { where: { end_date: null, start_date: { lt: period + "-32" } } });
  const notices = await find(db, "notices", { where: { lease_id: { in: ids(rows) }, status: "Active" } });
  return rows.map<Row>((row) => ({ ...row, notice_move_out: notices.find((n) => n.lease_id === row.id)?.move_out ?? null }));
}
export async function unpaidBills(db: Db, leaseId: unknown, options: { onlyKind?: string; skipKind?: string; preferredBill?: unknown } = {}) {
  const rows = await find(db, "bills", { where: { lease_id: leaseId,
    ...(options.onlyKind ? { kind: options.onlyKind } : options.skipKind ? { kind: { not: options.skipKind } } : {}) } });
  const allocations = await find(db, "allocations", { where: { bill_id: { in: ids(rows) } } });
  // The deposit always comes first: a payment that covers it must secure the room, whichever bill was chosen.
  const rank = (row: Row) => row.kind === "Deposit" ? 0 : row.id === options.preferredBill ? 1 : 2;
  return rows.map<Row & { balance: number }>((row) => ({ ...row, balance: Number(row.amount) - total(allocations.filter((a) => a.bill_id === row.id), "amount") }))
    .filter((row) => row.balance > 0)
    .sort((a, b) => rank(a) - rank(b) || String(a.due).localeCompare(String(b.due)) || Number(a.id) - Number(b.id));
}
export async function paymentCredits(db: Db, leaseId: unknown) {
  const rows = await find(db, "payments", { where: { lease_id: leaseId, status: "Paid" }, orderBy: asc });
  const allocations = await find(db, "allocations", { where: { payment_id: { in: ids(rows) } } });
  return rows.map<Row & { remaining: number }>((row) => ({ ...row, remaining: Number(row.amount) - total(allocations.filter((a) => a.payment_id === row.id), "amount") }))
    .filter((row) => row.remaining > 0);
}
/**
 * A tenancy's money in one round of reads. Every allocation carries its tenancy, so bills, payments
 * and allocations can be loaded together and matched here.
 *   owed        unpaid rent and other bills
 *   depositDue  unpaid part of the refundable deposit
 *   credit      paid money not yet used on a bill
 *   depositPaid deposit paid by the tenant (receipts and credit), held for them
 */
export async function moneyTotals(db: Db, leaseId: unknown) {
  const [bills, allocations, payments] = await together(db,
    () => find(db, "bills", { where: { lease_id: leaseId }, select: { id: true, kind: true, amount: true } }),
    () => find(db, "allocations", { where: { lease_id: leaseId }, select: { bill_id: true, payment_id: true, amount: true, kind: true } }),
    () => find(db, "payments", { where: { lease_id: leaseId, status: "Paid" }, select: { id: true, amount: true } }));
  return moneyFrom(bills, allocations, payments);
}
/** The sums behind `moneyTotals`, from one tenancy's bills, allocations and paid payments. */
function moneyFrom(bills: Row[], allocations: Row[], payments: Row[]) {
  const deposits = new Set(ids(bills.filter((b) => b.kind === "Deposit")));
  const billIds = new Set(ids(bills));
  const unpaid = (rows: Row[]) => total(rows, "amount") - total(allocations.filter((a) => rows.some((b) => b.id === a.bill_id)), "amount");
  // Same as paymentCredits: each paid payment's unused remainder.
  const credit = payments.reduce((sum, p) => sum + Math.max(Number(p.amount) - total(allocations.filter((a) => a.payment_id === p.id), "amount"), 0), 0);
  return {
    owed: unpaid(bills.filter((b) => !deposits.has(b.id))),
    depositDue: unpaid(bills.filter((b) => deposits.has(b.id))),
    credit,
    depositPaid: total(allocations.filter((a) => billIds.has(a.bill_id) && deposits.has(a.bill_id) && ["receipt", "credit"].includes(String(a.kind))), "amount"),
  };
}
export async function dueBalance(db: Db, leaseId: unknown, date: string) {
  const bills = await find(db, "bills", { where: { lease_id: leaseId, due: { lte: date } } });
  return { v: total(bills, "amount") - (await sumRow(db, "allocations", "amount", { bill_id: { in: ids(bills) } })).v };
}
export async function reminderCandidates(db: Db) {
  const cutoff = new Date(Date.parse(today() + "T00:00:00Z") - 3 * 86400_000).toISOString().slice(0, 10);
  const createdCutoff = new Date(Date.now() - 3 * 86400_000).toISOString();
  const leases = await find(db, "leases", { where: { end_date: null } });
  const bills = await find(db, "bills", { where: { lease_id: { in: ids(leases) }, kind: "Rent", due: { lte: cutoff } } });
  const billIds = ids(bills);
  const reminders = await find(db, "reminders", { where: { bill_id: { in: billIds } } });
  const recent = await find(db, "journal", { where: { source: "bill", source_id: { in: billIds }, created: { gt: createdCutoff } } });
  const allocations = await find(db, "allocations", { where: { bill_id: { in: billIds } } });
  return bills.filter((b) => !reminders.some((r) => r.bill_id === b.id) && !recent.some((j) => j.source_id === b.id)
    && Number(b.amount) > total(allocations.filter((a) => a.bill_id === b.id), "amount"));
}
export async function claimAutomation(db: Db, day: string) {
  // Usually already done today, and a plain read is cheaper than a transaction.
  if ((await first(db, "settings", { where: { key: "last_auto_run" } }))?.value === day) return { changes: 0 };
  return transaction(db, async (tx) => {
    const previous = await first(tx, "settings", { where: { key: "last_auto_run" } });
    if (previous?.value === day) return { changes: 0 };
    if (previous) return update(tx, "settings", { key: "last_auto_run" }, { value: day });
    return insert(tx, "settings", { key: "last_auto_run", value: day });
  });
}
export async function claimSms(db: Db) {
  return transaction(db, async (tx) => {
    const row = await first(tx, "sms", { where: { status: "Queued" }, orderBy: asc });
    if (!row) return null;
    await update(tx, "sms", { id: row.id, status: "Queued" }, { status: "Sending" });
    return row;
  });
}
// ---- Dashboard -------------------------------------------------------------------------------
// The database is far away, so whole sections are loaded with one query each and matched here.
// Never query per record: the time would grow with every tenant and bill.

const byId = (rows: Row[]) => new Map(rows.map((row) => [row.id, row]));
function groupBy(rows: Row[], field: string) {
  const groups = new Map<unknown, Row[]>();
  for (const row of rows) {
    const group = groups.get(row[field]);
    if (group) group.push(row);
    else groups.set(row[field], [row]);
  }
  return (key: unknown) => groups.get(key) ?? [];
}
const USER_FIELDS = { id: true, name: true, phone: true, email: true, role: true, activated: true };

type Places = { units: Row[]; properties: Row[]; users: Row[]; notices: Row[] };
/** Same fields as `tenancyRecord`, for many tenancies at once. */
function tenancyRows(leases: Row[], places: Places): Row[] {
  const units = byId(places.units), properties = byId(places.properties), users = byId(places.users);
  const notices = new Map(places.notices.map((notice) => [notice.lease_id, notice]));
  return leases.map((row) => {
    const unit = units.get(row.unit_id), user = users.get(row.user_id), notice = notices.get(row.id);
    const property = unit && properties.get(unit.property_id);
    ensure(unit && user && property, "Tenancy not found.", 404);
    return { ...row, room: unit.label, property: property.name, property_id: property.id,
      tenant: user.name, phone: user.phone, email: user.email, activated: user.activated,
      notice_move_out: notice?.move_out ?? null, notice_given_on: notice?.given_on ?? null };
  });
}
async function placesFor(db: Db, leases: Row[]): Promise<Places> {
  const [[units, properties], users, notices] = await together(db,
    async () => {
      const found = await find(db, "units", { where: { id: { in: leases.map((row) => row.unit_id) } } });
      return [found, await find(db, "properties", { where: { id: { in: found.map((row) => row.property_id) } } })];
    },
    () => find(db, "users", { where: { id: { in: leases.map((row) => row.user_id) } }, select: USER_FIELDS }),
    () => find(db, "notices", { where: { lease_id: { in: ids(leases) }, status: "Active" } }));
  return { units, properties, users, notices };
}

type TicketExtras = { photos: Row[]; updates: Row[]; authors: Row[] };
/** Photos (not their contents) and updates. Without `tickets`, everyone's; the caller supplies the authors. */
async function ticketExtras(db: Db, tickets: Row[] | null): Promise<TicketExtras> {
  const where = tickets ? { ticket_id: { in: ids(tickets) } } : {};
  const [photos, [updates, authors]] = await together(db,
    () => find(db, "photos", { where, select: { id: true, ticket_id: true, stage: true }, orderBy: asc }),
    async () => {
      const rows = await find(db, "ticket_updates", { where, orderBy: asc });
      return [rows, tickets && rows.length ? await find(db, "users", { where: { id: { in: rows.map((row) => row.actor) } }, select: { id: true, name: true } }) : []];
    });
  return { photos, updates, authors };
}
function ticketRows(tickets: Row[], tenancies: Row[], extras: TicketExtras): Row[] {
  const leases = byId(tenancies), authors = byId(extras.authors);
  const photos = groupBy(extras.photos, "ticket_id"), updates = groupBy(extras.updates, "ticket_id");
  return tickets.map((row) => {
    const tenancy = leases.get(row.lease_id);
    ensure(tenancy, "Tenancy not found.", 404);
    return { ...row, property: tenancy.property, room: tenancy.room,
      photos: photos(row.id).map(({ id, stage }) => ({ id, stage })),
      updates: updates(row.id).map(({ body, created, actor }) => ({ body, created, name: authors.get(actor)?.name ?? "Unknown" })) };
  });
}

type Records = { leases: Row[]; bills: Row[]; allocations: Row[]; payments: Row[]; tickets: Row[] };
/** Adds balances and names to the records shown on the administrator's and tenant's dashboards. */
function moneyRows({ leases, bills, allocations, payments }: Records, places: Places) {
  const leaseBills = groupBy(bills, "lease_id"), leaseAllocations = groupBy(allocations, "lease_id");
  const leasePayments = groupBy(payments.filter((row) => row.status === "Paid"), "lease_id");
  const billAllocations = groupBy(allocations, "bill_id"), billsById = byId(bills);
  return {
    leases: tenancyRows(leases, places).map<Row>((row) => {
      const { owed, credit, depositPaid, depositDue } = moneyFrom(leaseBills(row.id), leaseAllocations(row.id), leasePayments(row.id));
      return { ...row, owed, credit, deposit_paid: depositPaid, deposit_due: depositDue };
    }),
    bills: bills.map<Row>((row) => {
      const paid = total(billAllocations(row.id), "amount");
      return { ...row, paid, balance: Number(row.amount) - paid };
    }),
    // Which bills each payment settled.
    allocations: allocations.map<Row>((row) => {
      const bill = billsById.get(row.bill_id);
      return { ...row, bill_kind: bill?.kind ?? null, period: bill?.period ?? null };
    }),
    payments,
  };
}
/** Bills, allocations, payments and repair requests; `where` limits them to some tenancies. */
function recordQueries(db: Db, where: Row) {
  return together(db,
    () => find(db, "bills", { where, orderBy: [{ due: "desc" }, { id: "desc" }] }),
    () => find(db, "allocations", { where, orderBy: asc }),
    () => find(db, "payments", { where, orderBy: { id: "desc" } }),
    () => find(db, "tickets", { where, orderBy: { id: "desc" } }));
}

const failureQuery = (db: Db) => find(db, "audit", { where: { event: "payment.failed" }, orderBy: { id: "desc" }, take: 200 });
/** Adds why each payment failed. Only the given payments are touched, so nobody sees another tenant's. */
function withFailures(payments: Row[], rows: Row[]) {
  const reasons = new Map<unknown, string>();
  for (const row of rows) {
    try {
      const { payment, reason } = JSON.parse(String(row.detail));
      reasons.set(payment, String(reason));
    } catch { /* Not a failure record. */ }
  }
  return payments.map<Row>((row) => ({ ...row, failure: reasons.get(row.id) ?? null }));
}

export async function adminRecords(db: Db) {
  const [leases, [bills, allocations, payments, tickets], units, properties, users, notices, extras, wifi, settings, failures] = await together(db,
    () => find(db, "leases", { orderBy: { id: "desc" } }),
    () => recordQueries(db, {}),
    () => find(db, "units"),
    () => find(db, "properties", { orderBy: [{ name: "asc" }] }),
    () => find(db, "users", { select: USER_FIELDS }),
    () => find(db, "notices", { where: { status: "Active" } }),
    () => ticketExtras(db, null),
    () => find(db, "wifi_requests", { orderBy: { id: "desc" } }),
    () => find(db, "settings", { select: { key: true, value: true } }),
    () => failureQuery(db));
  const money = moneyRows({ leases, bills, allocations, payments, tickets }, { units, properties, users, notices });
  const tenancies = byId(money.leases);
  wifi.sort((a, b) => Number(b.status === "Pending") - Number(a.status === "Pending") || Number(b.id) - Number(a.id));
  return {
    ...money,
    payments: withFailures(payments, failures),
    tickets: ticketRows(tickets, money.leases, { ...extras, authors: users }),
    settings,
    wifi_requests: wifi.slice(0, 30).map<Row>((row) => {
      const tenancy = tenancies.get(row.lease_id);
      return { ...row, tenant: tenancy?.tenant, room: tenancy?.room, property: tenancy?.property };
    }),
    properties,
    units: unitRows(units, properties, money.leases),
    staff: users.filter((row) => row.role === "caretaker" || row.role === "owner").map<Row>(({ id, name, role }) => ({ id, name, role })),
  };
}

export async function tenantRecords(db: Db, userId: unknown) {
  const [[leases, [bills, allocations, payments, tickets], places, extras, wifi], messages, failures, settings] = await together(db,
    async () => {
      const own = await find(db, "leases", { where: { user_id: userId }, orderBy: { id: "desc" } });
      const where = { lease_id: { in: ids(own) } };
      const records = recordQueries(db, where);
      const loaded = await together(db,
        () => records,
        () => placesFor(db, own),
        async () => ticketExtras(db, (await records)[3]),
        () => find(db, "wifi_requests", { where, orderBy: { id: "desc" } }));
      return [own, ...loaded] as const;
    },
    // The tenant's messages: bills, receipts and reminders, newest first.
    () => tenantMessages(db, userId),
    () => failureQuery(db),
    () => find(db, "settings", { select: { key: true, value: true } }));
  const money = moneyRows({ leases, bills, allocations, payments, tickets }, places);
  const current = money.leases.find((row) => !row.end_date);
  return {
    ...money,
    payments: withFailures(payments, failures),
    tickets: ticketRows(tickets, money.leases, extras),
    messages,
    settings,
    wifi: current ? { property: places.properties.find((row) => row.id === current.property_id), latest: wifi.find((row) => row.lease_id === current.id) } : null,
  };
}

export async function caretakerTickets(db: Db, userId: unknown) {
  const tickets = await find(db, "tickets", { where: { assignee: userId }, orderBy: [{ id: "desc" }] });
  const [tenancies, extras] = await together(db,
    async () => {
      const leases = await find(db, "leases", { where: { id: { in: tickets.map((row) => row.lease_id) } } });
      return tenancyRows(leases, await placesFor(db, leases));
    },
    () => ticketExtras(db, tickets));
  return ticketRows(tickets, tenancies, extras);
}

export async function tenantMessages(db: Db, userId: unknown) {
  const user = await first(db, "users", { where: { id: userId }, select: { phone: true } });
  return user ? find(db, "sms", { where: { phone: user.phone }, select: { id: true, message: true, created: true, bill_id: true }, orderBy: { id: "desc" }, take: 15 }) : [];
}
export async function ownerProperties(db: Db, ownerId: unknown) {
  const properties = await find(db, "properties", { where: { owner_id: ownerId } });
  const allUnits = await find(db, "units", { where: { property_id: { in: ids(properties) } }, select: { id: true, property_id: true } });
  const allLeases = await find(db, "leases", { where: { unit_id: { in: ids(allUnits) } }, select: { id: true, unit_id: true, end_date: true } });
  const where = { lease_id: { in: ids(allLeases) } };
  const [allBills, allPayments, allReceipts] = await together(db,
    () => find(db, "bills", { where, select: { id: true, lease_id: true, kind: true, amount: true } }),
    () => find(db, "payments", { where: { ...where, status: "Paid" }, select: { lease_id: true, amount: true } }),
    () => find(db, "allocations", { where: { ...where, kind: { in: ["receipt", "credit"] } }, select: { lease_id: true, bill_id: true, amount: true } }));
  const units = groupBy(allUnits, "property_id"), leases = groupBy(allLeases, "unit_id");
  const bills = groupBy(allBills, "lease_id"), payments = groupBy(allPayments, "lease_id");
  // Deposits are refundable, so they count as held, not as billed or collected rent.
  const deposits = new Set(ids(allBills.filter((b) => b.kind === "Deposit")));
  const depositReceipts = groupBy(allReceipts.filter((a) => deposits.has(a.bill_id)), "lease_id");
  return properties.map<Row>((p) => {
    const own = units(p.id).flatMap((unit) => leases(unit.id));
    // A deposit is settled at move-out, so only current tenancies' deposits are still held.
    const current = own.filter((l) => !l.end_date);
    const reserved = current.filter((l) => total(bills(l.id).filter((b) => deposits.has(b.id)), "amount") > total(depositReceipts(l.id), "amount")).length;
    return { id: p.id, name: p.name, units: units(p.id).length, occupied: current.length - reserved, reserved,
      billed: total(own.flatMap((l) => bills(l.id)).filter((b) => b.kind !== "Deposit"), "amount"),
      collected: total(own.flatMap((l) => payments(l.id)), "amount") - total(own.flatMap((l) => depositReceipts(l.id)), "amount"),
      deposits_held: total(current.flatMap((l) => depositReceipts(l.id)), "amount") };
  });
}
/**
 * A room is `occupied` once its tenant has paid the whole deposit. Until then it is `reserved`:
 * held for that tenant, so nobody else can be added to it. `leases` must carry `deposit_due`.
 */
function unitRows(units: Row[], properties: Row[], leases: Row[]) {
  const names = byId(properties), current = new Map(leases.filter((l) => l.end_date === null).map((l) => [l.unit_id, l]));
  return units.map<Row & { occupied: number; reserved: number }>((unit) => {
    const tenancy = current.get(unit.id), reserved = Number(tenancy?.deposit_due ?? 0) > 0;
    return { ...unit, property: names.get(unit.property_id)?.name ?? "", occupied: tenancy && !reserved ? 1 : 0, reserved: reserved ? 1 : 0 };
  })
    .sort((a, b) => String(a.property).localeCompare(String(b.property)) || String(a.label).length - String(b.label).length || String(a.label).localeCompare(String(b.label)));
}

export async function entryLines(db: Db, journalId: unknown) {
  const lines = await find(db, "journal_lines", { where: { journal_id: journalId }, orderBy: [{ debit: "desc" }, asc] });
  const accounts = await find(db, "accounts");
  return lines.map((line) => ({ account: line.account, name: accounts.find((a) => a.code === line.account)?.name, debit: line.debit, credit: line.credit }));
}
export async function accountTotals(db: Db, from: string, to: string) {
  const accounts = await find(db, "accounts", { orderBy: { code: "asc" } });
  const entries = await find(db, "journal", { where: { date: { lte: to } } });
  const lines = await find(db, "journal_lines", { where: { journal_id: { in: ids(entries) } } });
  const inPeriod = new Set(entries.filter((e) => String(e.date) >= from).map((e) => e.id));
  return accounts.map<Row & { debit: number; credit: number; period_net: number }>((account) => {
    const own = lines.filter((l) => l.account === account.code);
    const period = own.filter((l) => inPeriod.has(l.journal_id));
    return { ...account, debit: total(own, "debit"), credit: total(own, "credit"), period_net: total(period, "credit") - total(period, "debit") };
  });
}
export async function openingTotal(db: Db, code: string, from: string) {
  const entries = await find(db, "journal", { where: { date: { lt: from } }, select: { id: true } });
  const lines = await find(db, "journal_lines", { where: { journal_id: { in: ids(entries) }, account: code } });
  return { v: total(lines, "debit") - total(lines, "credit") };
}
export async function ledgerLines(db: Db, from: string, to: string, code?: string) {
  const entries = await find(db, "journal", { where: { date: { gte: from, lte: to } }, orderBy: [{ date: "asc" }, asc] });
  const lines = await find(db, "journal_lines", { where: { journal_id: { in: ids(entries) }, ...(code ? { account: code } : {}) } });
  const accounts = await find(db, "accounts");
  return entries.flatMap((entry) => lines.filter((line) => line.journal_id === entry.id)
    .sort((a, b) => (code ? 0 : Number(b.debit) - Number(a.debit)) || Number(a.id) - Number(b.id))
    .map((line) => ({ date: entry.date, entry: entry.id, memo: entry.memo, account: line.account,
      name: accounts.find((a) => a.code === line.account)?.name, debit: line.debit, credit: line.credit })));
}
export async function statementEntries(db: Db, leaseId: unknown) {
  const entries = await find(db, "journal", { where: { lease_id: leaseId }, orderBy: [{ date: "asc" }, asc] });
  const lines = await find(db, "journal_lines", { where: { journal_id: { in: ids(entries) }, account: { in: ["1100", "2200"] } } });
  return entries.map<Row & { change: number }>((entry) => {
    const own = lines.filter((line) => line.journal_id === entry.id);
    return { ...entry, change: total(own, "debit") - total(own, "credit") };
  });
}
export async function unallocatedPayments(db: Db) {
  const payments = await find(db, "payments", { where: { status: "Paid", lease_id: { not: null } }, orderBy: asc });
  const allocations = await find(db, "allocations", { where: { payment_id: { in: ids(payments) } }, select: { payment_id: true } });
  return payments.filter((p) => !allocations.some((a) => a.payment_id === p.id));
}
export async function unpostedRows(db: Db, table: "bills" | "payments", source: string) {
  const rows = await find(db, table, { where: table === "payments" ? { status: "Paid", lease_id: { not: null } } : {} });
  const posted = await find(db, "journal", { where: { source, source_id: { in: ids(rows) } }, select: { source_id: true } });
  return rows.filter((row) => !posted.some((j) => j.source_id === row.id));
}
