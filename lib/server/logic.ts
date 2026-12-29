import { unpaidBills, tenancyRecord, billRecord, rentCandidates, reminderCandidates, claimAutomation, ownerProperties, adminRecords, tenantRecords, caretakerTickets, dueBalance, claimSms } from "./queries";
import { randomBytes } from "node:crypto";
import { after } from "next/server";
import type { Client } from "./db";
import {
  APP_LINK, DEMO, MAX_PAYMENT, ONLINE_PAYMENTS, PAYHERO_AUTH, PAYHERO_URL, SIMULATE_PAYMENTS, PAYBILL, PUBLIC_URL, Problem, accountCode, emailAddress, ensure, isoDate, money, now, phone,
  recordId, shillings, text, today, type Body, type Row,
} from "./core";
import { emailConfigured, sendFailedPayment } from "./email";
import { find, first, insert, update, remove, save, transaction, together, type Db } from "./db";
import { METHOD_ACCOUNT, applyCredit, leaseMoney, postBill, receivePayment, settleMoveOut } from "./ledger";

const PAYHERO = PAYHERO_URL;

/** Runs slow work, such as sending email, after the answer has gone out. Outside a web request it runs now. */
async function later(work: () => Promise<void>) {
  try {
    after(work);
  } catch {
    await work();
  }
}

/** PayHero's own explanation in an answer, if it gave one. */
function gatewayReason(body: Row): string {
  const found = [body.error_message, body.message, body.error, body.error_code].find((value) => typeof value === "string" && value.trim());
  return found ? String(found).trim().replace(/\s+/g, " ").slice(0, 200) : "";
}

/**
 * Marks a payment as failed, keeps PayHero's reason, and emails the administrators, once.
 * A mail problem never blocks the payment flow.
 */
async function markFailed(client: Client, paymentId: unknown, reason = "") {
  const { changes } = await update(client, "payments", { id: paymentId, status: { in: ["Pending", "Submitting"] } }, { status: "Failed" });
  if (!changes) return;
  if (reason) {
    await audit(client, null, "payment.failed", { payment: paymentId, reason })
      .catch((error) => console.error("KodiRent: could not save why a payment failed:", (error as Error).message));
  }
  if (emailConfigured()) await later(() => emailFailure(client, paymentId, reason));
}

async function emailFailure(client: Client, paymentId: unknown, reason: string) {
  try {
    const payment = (await first(client, "payments", { where: { id: paymentId } }))!;
    const tenancy = await lease(client, payment.lease_id);
    const when = new Date(Date.parse(String(payment.created)) + 3 * 3600_000).toISOString().slice(0, 16).replace("T", " ");
    for (const admin of await find(client, "users", { where: { role: "admin" }, select: { email: true } })) {
      if (admin.email) await sendFailedPayment(String(admin.email), `${tenancy.tenant}, ${tenancy.property} Room ${tenancy.room}`, shillings(payment.amount), when, Boolean(payment.gateway_ref), reason);
    }
  } catch (error) {
    console.error("KodiRent: could not email about a failed payment:", (error as Error).message);
  }
}
/** The most administrator accounts there can be: the one set by ADMIN_EMAIL and one invited. */
export const MAX_ADMINS = 2;

export async function audit(db: Db, actor: unknown, event: string, detail: unknown) {
  await insert(db, "audit", { actor: actor ?? null, event: event, detail: typeof detail === "string" ? detail : JSON.stringify(detail), created: now() });
}

/** Queues a text message. A bill message keeps its bill id so the app can show a Pay button. */
export async function queueSms(db: Db, recipient: unknown, message: string, billId: unknown = null) {
  await insert(db, "sms", { phone: recipient, message: message, created: now(), bill_id: billId });
}

/** "Pay: https://…/?pay=12" when the site address is set, so the tenant can tap straight to paying. */
/** " M-PESA PayBill 123456, Account KR…." for tenants, or nothing when there is no PayBill. */
function payBillHint(ref: unknown, label = "M-PESA PayBill"): string {
  return PAYBILL ? ` ${label} ${PAYBILL}, Account ${ref}.` : "";
}

function payLink(billId: unknown, smsOnly: unknown): string {
  if (Number(smsOnly) === 1) return "";
  return APP_LINK ? ` Pay: ${APP_LINK.replace(/\/+$/, "")}/?pay=${billId}` : " Pay in the KodiRent app.";
}

// ---- Records ---------------------------------------------------------------------------------

export async function lease(db: Db, leaseId: unknown): Promise<Row> {
  const item = await tenancyRecord(db, leaseId);
  ensure(item, "Tenancy not found.", 404);
  return item;
}

export async function bill(db: Db, billId: unknown): Promise<Row> {
  const item = await billRecord(db, billId);
  ensure(item, "Bill not found.", 404);
  item.balance = Number(item.amount) - Number(item.paid);
  return item;
}

/** Posts a new bill to the ledger, uses any credit the tenant has, then sends the bill SMS. */
async function raiseBill(db: Db, billId: number) {
  const item = await bill(db, billId);
  await postBill(db, item);
  await applyCredit(db, item.lease_id);
  await sendBill(db, await bill(db, billId));
}

/** Records money received outside the app: cash, bank, or an M-Pesa receipt you were shown. */
export async function recordPayment(client: Client, actor: Row, leaseId: number, body: Body) {
  return transaction(client, async (tx) => {
    const tenancy = await lease(tx, leaseId);
    const method = body.method;
    ensure(typeof method === "string" && method in METHOD_ACCOUNT, "Choose M-Pesa, Cash or Bank.");
    const amount = money(body.amount);
    const date = body.date ? isoDate(body.date) : today();
    ensure(date <= today(), "The payment date can't be in the future.");
    let receipt: string | null = typeof body.reference === "string" && body.reference.trim() ? body.reference.trim().toUpperCase() : null;
    if (method === "M-Pesa") {
      ensure(receipt && /^[A-Z0-9]{5,40}$/.test(receipt), "Enter the M-Pesa receipt code, e.g. SKL4H7QW2P.");
    } else if (receipt) {
      ensure(receipt.length <= 60, "Keep the reference under 60 characters.");
      receipt = `${method.toUpperCase()}-${receipt}`;
    }
    if (receipt) ensure(!(await first(tx, "payments", { where: { receipt: receipt }, select: { id: true } })), "This receipt is already recorded.", 409);
    const { id } = await insert(tx, "payments", { bill_id: null, lease_id: tenancy.id, amount: amount, account_ref: tenancy.ref, external_ref: "MAN-" + randomBytes(8).toString("hex"), receipt: receipt, status: "Paid", source: method, created: `${date}T09:00:00+00:00` });
    const result = await settlePayment(tx, { id }, body.bill_id ?? null);
    await audit(tx, actor.id, "payment.recorded", id);
    return { id, applied: result.applied, credit: result.credit };
  });
}

async function sendBill(db: Db, item: Row) {
  const tenancy = await lease(db, item.lease_id);
  if (Number(item.balance) <= 0) {
    // Already covered by credit: tell them instead of asking for money.
    await queueSms(db, tenancy.phone,
      `KodiRent: ${tenancy.property} Room ${tenancy.room}. ${item.kind} ${item.period} KSh ${shillings(item.amount)} was paid from your credit.`, item.id);
    return;
  }
  await queueSms(
    db,
    tenancy.phone,
    `KodiRent: ${tenancy.property} Room ${tenancy.room}. ${item.kind} ${item.period} KSh ${shillings(item.balance)} due by ${item.due}.` +
      `${payBillHint(tenancy.ref)}${payLink(item.id, tenancy.sms_only)}`,
    item.id,
  );
}

// ---- Monthly rent, notices and reminders -------------------------------------------------------

function addMonths(date: string, months: number): string {
  const [year, month, day] = date.split("-").map(Number);
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target.toISOString().slice(0, 10);
}

/** "2026-12" as "December 2026". */
const monthName = (period: unknown) =>
  new Date(`${period}-01T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

/** A month's rent is due on the tenancy's due day, or on the move-in date if that is later. */
function rentDue(item: Row, period: string): string {
  const dueDay = period + "-" + String(item.due_day).padStart(2, "0");
  return String(item.start_date) > dueDay ? String(item.start_date) : dueDay;
}

/**
 * Raises one rent bill per active tenancy for a month (never twice). A tenant who has given notice
 * and leaves before that month's due date is not billed.
 */
async function billRent(tx: Db, period: string, actorId: unknown) {
  const first = isoDate(period + "-01");
  const leases = await rentCandidates(tx, period);
  let count = 0;
  let skipped = 0;
  for (const item of leases) {
    const due = rentDue(item, first.slice(0, 7));
    if (item.notice_move_out && String(item.notice_move_out) < due) {
      skipped++;
      continue;
    }
    const inserted = await insert(tx, "bills", { lease_id: item.id, kind: "Rent", due: due, amount: item.rent, period: period }, true);
    if (inserted.changes) {
      count++;
      await raiseBill(tx, inserted.id);
    }
  }
  await audit(tx, actorId, actorId ? "rent.generated" : "rent.auto_generated", `${period}: ${count} billed, ${skipped} leaving`);
  return { count, skipped };
}

/** Bills one tenancy's rent for the first month after this one that has no rent bill yet. */
async function billNextMonth(tx: Db, item: Row, actorId: unknown) {
  let period = today().slice(0, 7);
  do {
    period = addMonths(period + "-01", 1).slice(0, 7);
  } while (await first(tx, "bills", { where: { lease_id: item.id, kind: "Rent", period }, select: { id: true } }));
  const due = rentDue(item, period);
  const { id } = await insert(tx, "bills", { lease_id: item.id, kind: "Rent", due, amount: item.rent, period });
  await raiseBill(tx, id);
  await audit(tx, actorId, "rent.next_month", { lease: item.id, period });
  return { ok: true, period, due, amount: Number(item.rent) };
}

/** A tenant (or the administrator for them) gives notice to move out. */
export async function giveNotice(client: Client, actor: Row, leaseId: number, body: Body) {
  return transaction(client, async (tx) => {
    const tenancy = await tenancyAccess(tx, actor, leaseId);
    ensure(!tenancy.end_date, "This tenancy has ended.");
    const moveOut = isoDate(body.move_out);
    ensure(moveOut >= today(), "Choose a move-out date from today onwards.");
    if (actor.role !== "admin") {
      // Tenants must give at least one month's notice.
      const earliest = addMonths(today(), 1);
      ensure(moveOut >= earliest, `Give at least one month's notice: the earliest move-out date is ${earliest}.`);
    }
    await update(tx, "notices", { lease_id: tenancy.id, status: "Active" }, { status: "Withdrawn" });
    await insert(tx, "notices", { lease_id: tenancy.id, given_on: today(), move_out: moveOut, status: "Active", given_by: actor.id, created: now() });
    if (actor.role !== "admin") {
      const admins = await find(tx, "users", { where: { role: "admin" }, select: { phone: true } });
      for (const admin of admins) {
        await queueSms(tx, admin.phone, `KodiRent: ${tenancy.tenant} (${tenancy.property} Room ${tenancy.room}) gave notice to move out on ${moveOut}.`);
      }
    } else {
      await queueSms(tx, tenancy.phone, `KodiRent: Your notice to move out of ${tenancy.property} Room ${tenancy.room} on ${moveOut} is recorded.`);
    }
    await audit(tx, actor.id, "notice.given", { lease: tenancy.id, moveOut });
    return { ok: true, move_out: moveOut };
  });
}

export async function withdrawNotice(client: Client, actor: Row, leaseId: number) {
  return transaction(client, async (tx) => {
    const tenancy = await tenancyAccess(tx, actor, leaseId);
    const { changes } = await update(tx, "notices", { lease_id: tenancy.id, status: "Active" }, { status: "Withdrawn" });
    ensure(changes, "There is no notice to withdraw.");
    await audit(tx, actor.id, "notice.withdrawn", tenancy.id);
    return { ok: true };
  });
}

export async function getSettings(db: Db) {
  return settingsFrom(await find(db, "settings", { select: { key: true, value: true } }));
}

function settingsFrom(rows: Row[]) {
  const value = (key: string) => String(rows.find((row) => row.key === key)?.value ?? "");
  return {
    auto_billing: value("auto_billing") !== "off",
    billing_day: Number(value("billing_day")) || 5,
    auto_billing_since: value("auto_billing_since") || today().slice(0, 7),
    last_auto_run: value("last_auto_run") || null,
  };
}

export async function updateSettings(client: Client, actor: Row, body: Body) {
  return transaction(client, async (tx) => {
    const on = body.auto_billing === "on";
    const day = body.billing_day;
    ensure(typeof day === "number" && Number.isInteger(day) && day >= 1 && day <= 28, "Choose a billing day from 1 to 28.");
    const before = await getSettings(tx);
    const set = (key: string, value: string) =>
      save(tx, "settings", { key: key, value: value }, "key", ["value"]);
    await set("auto_billing", on ? "on" : "off");
    await set("billing_day", String(day));
    // Turning it on later never bills months that passed while it was off.
    if (on && !before.auto_billing) await set("auto_billing_since", today().slice(0, 7));
    await audit(tx, actor.id, "settings.updated", { auto_billing: on, billing_day: day });
    return getSettings(tx);
  });
}

/** Texts a reminder once, three days after an unpaid rent bill was due. */
async function sendReminders(tx: Db) {
  const overdue = await reminderCandidates(tx);
  for (const row of overdue) {
    const item = await bill(tx, row.id);
    const tenancy = await lease(tx, item.lease_id);
    await queueSms(
      tx,
      tenancy.phone,
      `KodiRent reminder: ${item.kind} ${item.period} KSh ${shillings(item.balance)} was due on ${item.due}.` +
        `${payBillHint(tenancy.ref)}${payLink(item.id, tenancy.sms_only)}`,
      item.id,
    );
    await insert(tx, "reminders", { bill_id: item.id, sent: now() });
  }
  return overdue.length;
}

/**
 * The daily job: on or after the billing day, bills this month's rent (and any month missed since
 * automatic billing was switched on), then sends overdue reminders. Runs at most once a day.
 */
export async function runAutomation(client: Client) {
  const day = today();
  const claim = await claimAutomation(client, day);
  if (!claim.changes) return { ran: false };
  const settings = await getSettings(client);
  let billed = 0;
  if (settings.auto_billing) {
    const current = day.slice(0, 7);
    const months: string[] = [];
    // Months since automatic billing started whose billing day has passed (at most the last three).
    for (let back = 3; back >= 0; back--) {
      const month = addMonths(current + "-01", -back).slice(0, 7);
      if (month < settings.auto_billing_since) continue;
      if (month === current && Number(day.slice(8)) < settings.billing_day) continue;
      months.push(month);
    }
    for (const month of months) {
      billed += (await transaction(client, (tx) => billRent(tx, month, null))).count;
    }
  }
  const reminded = await transaction(client, (tx) => sendReminders(tx));
  return { ran: true, billed, reminded };
}

let automation: { day: string; run: Promise<unknown> } | undefined;
/** Runs the daily job the first time someone opens the app each day; later calls cost nothing. */
export function dailyAutomation(client: Client): Promise<unknown> {
  const day = today();
  if (automation?.day !== day) {
    const run = runAutomation(client).catch((error) => {
      if (automation?.run === run) automation = undefined;
      console.error("KodiRent automation error:", error);
    });
    automation = { day, run };
  }
  return automation!.run;
}

export async function tenancyAccess(db: Db, actor: Row, leaseId: unknown) {
  const item = await lease(db, leaseId);
  ensure(actor.role === "admin" || item.user_id === actor.id, "Record not found.", 404);
  return item;
}

export async function ticketAccess(db: Db, actor: Row, ticketId: unknown) {
  const item = await first(db, "tickets", { where: { id: ticketId } });
  ensure(item, "Request not found.", 404);
  const tenancy = await lease(db, item.lease_id);
  const allowed =
    actor.role === "admin" ||
    (actor.role === "tenant" && tenancy.user_id === actor.id) ||
    (actor.role === "caretaker" && item.assignee === actor.id);
  ensure(allowed, "Request not found.", 404);
  return { item, tenancy };
}

/** Re-encodes an uploaded photo as a JPEG without its original metadata. */
async function cleanPhoto(encoded: unknown): Promise<Buffer | null> {
  if (encoded === undefined || encoded === null) return null;
  ensure(typeof encoded === "string" && encoded.length <= 6_000_000, "Photo is too large.");
  // Loaded only when a photo arrives, so a problem with the image library never stops the rest of the app.
  let sharp: typeof import("sharp").default;
  try {
    sharp = (await import("sharp")).default;
  } catch (error) {
    console.error("KodiRent: the photo library (sharp) could not load:", error);
    throw new Problem("Photos can't be accepted right now. Send your request without a photo.", 503);
  }
  try {
    ensure(/^[A-Za-z0-9+/]+={0,2}$/.test(encoded), "bad");
    const image = sharp(Buffer.from(encoded, "base64"), { limitInputPixels: 12_000_000 });
    const meta = await image.metadata();
    ensure(["jpeg", "png", "webp"].includes(meta.format ?? ""), "bad");
    return await image
      .rotate()
      .resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 84 })
      .toBuffer();
  } catch {
    throw new Problem("Upload a valid JPEG, PNG or WebP photo.");
  }
}

export async function photo(db: Db, actor: Row, photoId: number): Promise<Buffer> {
  const item = await first(db, "photos", { where: { id: photoId }, select: { ticket_id: true, content: true } });
  ensure(item, "Photo not found.", 404);
  await ticketAccess(db, actor, item.ticket_id);
  return Buffer.from(item.content as ArrayBuffer);
}

/**
 * Adds whether any rent was billed yet, and when the next automatic rent bill falls due. Follows
 * `runAutomation` and `billRent`; null when nothing will be billed automatically.
 */
function withNextRent({ leases, bills }: { leases: Row[]; bills: Row[] }, settings: ReturnType<typeof settingsFrom>) {
  const billed = new Map<unknown, Set<unknown>>();
  for (const item of bills) {
    if (item.kind === "Rent") billed.set(item.lease_id, (billed.get(item.lease_id) ?? new Set()).add(item.period));
  }
  const oldest = addMonths(today().slice(0, 7) + "-01", -3).slice(0, 7);
  return leases.map<Row>((item) => {
    const periods = billed.get(item.id);
    let next: string | null = null;
    if (settings.auto_billing && !item.end_date) {
      let period = [oldest, settings.auto_billing_since, String(item.start_date).slice(0, 7)].sort().at(-1)!;
      while (periods?.has(period)) period = addMonths(period + "-01", 1).slice(0, 7);
      next = rentDue(item, period);
      if (item.notice_move_out && String(item.notice_move_out) < next) next = null;
    }
    return { ...item, rent_billed: periods ? 1 : 0, next_rent: next };
  });
}

export async function dashboard(db: Db, actor: Row): Promise<Row> {
  if (actor.role === "owner") return { properties: await ownerProperties(db, actor.id) };
  if (actor.role === "caretaker") return { tickets: await caretakerTickets(db, actor.id) };
  const shared = { paybill: PAYBILL, online_payments: ONLINE_PAYMENTS };
  if (actor.role === "admin") {
    const { settings, ...records } = await adminRecords(db);
    return { ...records, leases: withNextRent(records, settingsFrom(settings)), ...shared, settings: settingsFrom(settings) };
  }
  const { wifi, settings, ...records } = await tenantRecords(db, actor.id);
  return { ...records, leases: withNextRent(records, settingsFrom(settings)), ...shared, wifi: wifi && wifiView(wifi.property, wifi.latest) };
}

// ---- M-Pesa payments -------------------------------------------------------------------------

async function httpJson(url: string, init: RequestInit = {}): Promise<{ status: number; body: Row }> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Authorization: "Basic " + PAYHERO_AUTH,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    signal: AbortSignal.timeout(8000),
  });
  const body = (await response.json().catch(() => ({}))) as Row;
  return { status: response.status, body };
}

async function paymentReceipt(db: Db, row: Row) {
  const tenancy = await lease(db, row.lease_id);
  const { owed, credit, depositDue } = await leaseMoney(db, row.lease_id);
  const rentBilled = await first(db, "bills", { where: { lease_id: row.lease_id, kind: "Rent" }, select: { id: true } });
  const unpaid = owed > 0 ? await unpaidBills(db, row.lease_id, { skipKind: "Deposit" }) : [];
  const position = (owed > 0
    ? unpaid.length === 1
      ? `${monthName(unpaid[0].period)} ${String(unpaid[0].kind).toLowerCase()} still unpaid: KSh ${shillings(owed)}.`
      : `Balance due KSh ${shillings(owed)}.`
    : credit > 0 ? `Credit of KSh ${shillings(credit)} will go to your next bill.` : rentBilled ? "Your rent is fully paid." : "No rent billed yet.") +
    (depositDue > 0 ? ` Refundable deposit still unpaid: KSh ${shillings(depositDue)}.` : "");
  await queueSms(
    db,
    tenancy.phone,
    `KodiRent: KSh ${shillings(row.amount)} received for ${tenancy.property} Room ${tenancy.room}.` +
      (row.receipt ? ` Receipt ${row.receipt}.` : "") + ` ${position}`,
  );
}

/** Marks a payment as received, spreads it over the tenant's bills and posts it to the ledger. */
async function settlePayment(db: Db, payment: Row, preferredBill?: unknown) {
  const row = (await first(db, "payments", { where: { id: payment.id } }))!;
  const result = await receivePayment(db, row, preferredBill);
  await paymentReceipt(db, row);
  return { ...row, ...result };
}

async function postVerified(db: Db, payment: Row, receipt: string): Promise<Row> {
  if (payment.status === "Paid") return payment;
  const existing = await first(db, "payments", { where: { receipt: receipt, id: { not: payment.id } }, select: { id: true, source: true, status: true } });
  if (existing && existing.source === "PayBill statement" && existing.status === "Needs Review") {
    await update(db, "payments", { id: existing.id }, { status: "Matched via PayHero", receipt: null });
    await audit(db, null, "payment.statement_linked", existing.id);
  } else {
    ensure(!existing, "Receipt already recorded.", 409);
  }
  // Any amount above what is owed becomes credit for the next bill.
  await update(db, "payments", { id: payment.id }, { status: "Paid", receipt: receipt });
  const result = await settlePayment(db, payment, payment.bill_id);
  await audit(db, null, "payment.Paid", payment.id);
  return result;
}

/** Checks a pending PayHero payment and posts it once confirmed. */
export async function syncGateway(client: Client, row: Row): Promise<Row> {
  if (row.status !== "Pending" || !row.gateway_ref) return row;
  if (SIMULATE_PAYMENTS) {
    return transaction(client, (tx) => postVerified(tx, row, "DEMO" + String(row.external_ref).slice(-10).toUpperCase()));
  }
  if (DEMO || !PAYHERO_AUTH) return row;
  let result: Row;
  try {
    const params = new URLSearchParams({ reference: String(row.gateway_ref) });
    result = (await httpJson(`${PAYHERO}/transaction-status?${params}`)).body;
  } catch {
    return row;
  }
  if (result.reference !== row.gateway_ref) return row;
  const status = String(result.status ?? "").toUpperCase();
  const receipt = result.provider_reference || result.third_party_reference;
  if (status === "SUCCESS" && typeof receipt === "string" && /^[A-Z0-9]{5,40}$/.test(receipt)) {
    return transaction(client, (tx) => postVerified(tx, row, receipt));
  }
  if (status === "FAILED") {
    const failure = gatewayReason(result);
    await markFailed(client, row.id, failure);
    return { ...row, status: "Failed", failure: failure || null };
  }
  return row;
}

/** Pays towards one bill: the same M-Pesa prompt, with that bill settled first after any unpaid deposit. */
export async function startPayment(client: Client, actor: Row, body: Body, billId: number, rate: RateFn) {
  const item = await bill(client, billId);
  return pushPayment(client, actor, item.lease_id, billId, body, rate);
}

/** Pays any amount towards the tenant's account: deposit first, then the oldest bills, the rest as credit. */
export async function payAccount(client: Client, actor: Row, leaseId: number, body: Body, rate: RateFn) {
  return pushPayment(client, actor, leaseId, null, body, rate);
}

/** How long an M-Pesa prompt can still be answered; a new one isn't sent while one may be open. */
const PROMPT_SECONDS = 180;

async function pushPayment(client: Client, actor: Row, leaseId: unknown, billId: number | null, body: Body, rate: RateFn) {
  const since = new Date(Date.now() - PROMPT_SECONDS * 1000).toISOString().replace(/\.\d{3}Z$/, "+00:00");
  // Read together to save time; nothing is used until the access check has passed.
  const [tenancy, { depositDue }, pending] = await together(client,
    () => tenancyAccess(client, actor, leaseId),
    () => leaseMoney(client, leaseId),
    () => first(client, "payments", {
      where: { lease_id: leaseId, source: "PayHero", status: { in: ["Pending", "Submitting"] }, created: { gt: since } },
      orderBy: [{ id: "desc" }], take: 1,
    }));
  ensure(actor.role === "tenant", "Use the tenant account to pay online.", 403);
  ensure(!tenancy.end_date, "This tenancy has ended.");
  ensure(ONLINE_PAYMENTS, "Paying in the app isn't switched on yet. Ask your property manager how to pay.", 503);
  const amount = money(body.amount);
  ensure(amount <= MAX_PAYMENT, `M-Pesa allows at most KSh ${shillings(MAX_PAYMENT)} in one payment.`);
  // An unpaid deposit must be covered in full before anything smaller is accepted.
  ensure(amount >= depositDue, `Pay at least KSh ${shillings(depositDue)}: your deposit must be paid in full first.`);
  const recipient = phone(body.phone || tenancy.phone);
  if (pending) return pending;
  await together(client,
    () => rate(client, `pay-user:${actor.id}`, 6, 600),
    () => rate(client, `pay-phone:${recipient}`, 8, 600));
  const external = "KRP" + randomBytes(12).toString("hex");
  // Saved before contacting PayHero so an uncertain submission stays locked against retries.
  const { id: paymentId } = await insert(client, "payments", { bill_id: billId, lease_id: tenancy.id, amount: amount, account_ref: tenancy.ref, external_ref: external, status: "Submitting", source: "PayHero", created: now() });
  let gateway: unknown = null;
  let checkout: unknown = null;
  if (SIMULATE_PAYMENTS) {
    gateway = external;
  } else {
    try {
      const { status, body: response } = await httpJson(`${PAYHERO}/payments`, {
        method: "POST",
        body: JSON.stringify({
          amount, phone_number: recipient.replace(/^\+254/, "0"), provider: "m-pesa",
          channel_id: Number(process.env.PAYHERO_CHANNEL_ID), external_reference: external,
          ...(PUBLIC_URL ? { callback_url: PUBLIC_URL + "/api/webhooks/payhero" } : {}),
        }),
      });
      if (status >= 400 && status < 500) {
        const failure = `${gatewayReason(response) || "No reason given"} (error ${status})`;
        await markFailed(client, paymentId, failure);
        return { ...(await first(client, "payments", { where: { id: paymentId } })), failure };
      }
      if (status < 300) {
        gateway = response.reference ?? null;
        checkout = response.CheckoutRequestID ?? response.checkout_request_id ?? null;
      }
    } catch {
      // Network failure: the payment stays "Submitting" until reconciled.
    }
  }
  if (gateway) {
    await update(client, "payments", { id: paymentId }, { status: "Pending", gateway_ref: gateway, checkout_ref: checkout });
  }
  return first(client, "payments", { where: { id: paymentId } });
}

/** Confirms prompts still waiting, so a payment is not missed when PayHero cannot call back. */
export async function syncPending(client: Client, actor: Row) {
  if (actor.role !== "admin" && actor.role !== "tenant") return;
  const leases = actor.role === "tenant" ? await find(client, "leases", { where: { user_id: actor.id }, select: { id: true } }) : null;
  const rows = await find(client, "payments", {
    where: { source: "PayHero", status: "Pending", ...(leases ? { lease_id: { in: leases.map((item) => item.id) } } : {}) },
    orderBy: [{ id: "desc" }], take: 5,
  });
  for (const row of rows) await syncGateway(client, row);
}

export type RateFn = (db: Db, key: string, limit: number, window: number) => Promise<void>;

export async function payheroCallback(client: Client, body: Body) {
  const data = body.response;
  ensure(data && typeof data === "object" && !Array.isArray(data), "Invalid callback.");
  const callback = data as Row;
  ensure(typeof callback.ExternalReference === "string" && typeof callback.CheckoutRequestID === "string", "Invalid callback.");
  const row = await first(client, "payments", { where: { external_ref: callback.ExternalReference, source: "PayHero" } });
  if (row && row.checkout_ref && row.checkout_ref === callback.CheckoutRequestID) {
    await syncGateway(client, row);
  }
  return { accepted: true };
}

export async function assignPayment(client: Client, actor: Row, paymentId: number, body: Body) {
  return transaction(client, async (tx) => {
    const item = await first(tx, "payments", { where: { id: paymentId, status: "Needs Review" } });
    ensure(item && item.receipt, "A verified payment awaiting review is required.");
    // Match to a tenancy; optionally name the bill to settle first.
    const preferred = body.bill_id ?? null;
    const tenancy = await lease(tx, preferred !== null ? (await bill(tx, recordId(preferred))).lease_id : recordId(body.lease_id));
    const pending = await first(tx, "payments", { where: { lease_id: tenancy.id, amount: item.amount, id: { not: item.id }, status: { in: ["Pending", "Submitting"] }, source: "PayHero" }, select: { id: true } });
    ensure(!pending, "Check the matching pending PayHero attempt before assigning.", 409);
    await update(tx, "payments", { id: item.id }, { bill_id: preferred, lease_id: tenancy.id, status: "Paid" });
    const result = await settlePayment(tx, item, preferred);
    await audit(tx, actor.id, "payment.assigned", item.id);
    return { ok: true, applied: result.applied, credit: result.credit };
  });
}

// ---- PayBill statement import ----------------------------------------------------------------

/** Minimal CSV reader (quotes, commas and CRLF), enough for provider statements. */
function parseCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quoted) {
      if (c === '"' && input[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && input[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

async function importPaybill(tx: Db, actor: Row, contents: unknown) {
  ensure(typeof contents === "string" && contents.length <= 600_000, "Provide a CSV under 600 KB.");
  const [header, ...entries] = parseCsv(contents.replace(/^﻿/, ""));
  ensure(header && header.join(",") === "receipt,account_reference,amount", "CSV headers must be receipt,account_reference,amount.");
  const counts = { posted: 0, review: 0, duplicates: 0 };
  for (const entry of entries) {
    ensure(entry.length === 3, "Check the CSV columns.");
    const receipt = entry[0].trim().toUpperCase();
    const ref = entry[1].trim().toUpperCase();
    ensure(/^[A-Z0-9]{5,40}$/.test(receipt) && ref.length <= 60, "Check the receipt or reference.");
    ensure(/^[0-9]{1,8}$/.test(entry[2].trim()), "Amounts must be whole shillings.");
    const result = await receivePaybill(tx, receipt, ref, money(Number(entry[2].trim())), "PayBill statement", now());
    counts[result]++;
  }
  await audit(tx, actor.id, "statement.imported", counts);
  return counts;
}

/**
 * One PayBill payment, from a statement or straight from Safaricom. The account number the tenant
 * typed (their tenancy's reference, e.g. KR3B179DB9) tells us which room paid.
 */
async function receivePaybill(tx: Db, receipt: string, ref: string, amount: number, source: string, created: string) {
  if (await first(tx, "payments", { where: { OR: [{ receipt: receipt }, { external_ref: "STMT-" + receipt }] }, select: { id: true } })) {
    return "duplicates" as const;
  }
  const tenancy = await first(tx, "leases", { where: { ref: ref }, select: { id: true } });
  const leaseId = tenancy ? tenancy.id : null;
  // A known account number posts straight away, spread over that tenant's bills.
  // Unknown account numbers, and amounts that may duplicate a pending in-app payment, wait for review.
  const pending = await first(tx, "payments", { where: { lease_id: leaseId, amount: amount, status: { in: ["Pending", "Submitting"] }, source: "PayHero" }, select: { id: true } });
  const canPost = Boolean(leaseId) && !pending;
  const { id } = await insert(tx, "payments", { bill_id: null, lease_id: leaseId, amount: amount, account_ref: ref, external_ref: "STMT-" + receipt, receipt: receipt, status: canPost ? "Paid" : "Needs Review", source: source, created: created });
  if (!canPost) return "review" as const;
  await settlePayment(tx, { id });
  return "posted" as const;
}

/**
 * Safaricom Daraja C2B confirmation: called by M-Pesa the moment a tenant pays your PayBill from
 * their phone menu. Records the payment against the room whose account number they entered.
 */
export async function mpesaConfirmation(client: Client, body: Body) {
  const receipt = String(body.TransID ?? "").trim().toUpperCase();
  const ref = String(body.BillRefNumber ?? "").trim().toUpperCase();
  const amount = Math.round(Number(body.TransAmount));
  ensure(/^[A-Z0-9]{5,40}$/.test(receipt) && amount > 0 && amount <= 10_000_000, "Invalid confirmation.");
  // TransTime is Kenya time, e.g. 20261205093012.
  const time = String(body.TransTime ?? "");
  const created = /^\d{14}$/.test(time)
    ? new Date(Date.UTC(+time.slice(0, 4), +time.slice(4, 6) - 1, +time.slice(6, 8), +time.slice(8, 10) - 3, +time.slice(10, 12))).toISOString().replace(/\.\d{3}Z$/, "+00:00")
    : now();
  const result = await transaction(client, async (tx) => {
    const outcome = await receivePaybill(tx, receipt, ref.slice(0, 60), amount, "M-Pesa PayBill", created);
    await audit(tx, null, "mpesa.c2b", { receipt, ref, amount, outcome });
    return outcome;
  });
  return { ResultCode: 0, ResultDesc: "Accepted", outcome: result };
}

// ---- Repair and help requests ----------------------------------------------------------------

/** Repairs and concerns share one request list; the category says which it is. */
export const REPAIR_CATEGORIES = ["Plumbing", "Electrical", "Water", "Wi-Fi and internet", "Doors and locks", "Access"];
export const CONCERN_CATEGORIES = ["Noise", "Security", "Cleanliness", "Neighbour", "Billing", "Lease", "Other"];
const CATEGORIES = [...REPAIR_CATEGORIES, ...CONCERN_CATEGORIES];

export async function createTicket(client: Client, actor: Row, body: Body) {
  ensure(actor.role === "admin" || actor.role === "tenant", "Access denied.", 403);
  const picture = await cleanPhoto(body.photo);
  return transaction(client, async (tx) => {
    const tenancy = await tenancyAccess(tx, actor, body.lease_id);
    ensure(CATEGORIES.includes(body.category as string), "Choose a category.");
    const billId = body.bill_id ?? null;
    if (billId !== null) {
      ensure((await bill(tx, billId)).lease_id === tenancy.id, "Bill not found.", 404);
    } else if (actor.role === "tenant") {
      ensure(!tenancy.end_date, "Choose your active tenancy.");
    }
    const { id } = await insert(tx, "tickets", { lease_id: tenancy.id, category: body.category, description: text(body, "description", 2000), status: "Submitted", bill_id: billId, created: now() });
    if (picture) await insert(tx, "photos", { ticket_id: id, content: picture, stage: "Submitted" });
    await queueSms(tx, tenancy.phone, `KodiRent: Request #${id} was received.`);
    return { id };
  });
}

export async function changeTicket(client: Client, actor: Row, ticketId: number, body: Body) {
  const picture = await cleanPhoto(body.photo);
  return transaction(client, async (tx) => {
    const { item, tenancy } = await ticketAccess(tx, actor, ticketId);
    const target = body.status as string;
    const options: Record<string, Record<string, string[]>> = {
      admin: {
        Submitted: ["Assigned", "Resolved"],
        Assigned: ["Assigned", "In Progress", "Resolved"],
        "In Progress": ["Assigned", "Resolved"],
        Resolved: ["Submitted"],
      },
      caretaker: { Assigned: ["In Progress", "Resolved"], "In Progress": ["Resolved"] },
      tenant: { Resolved: ["Submitted"] },
    };
    ensure(
      options[actor.role as string]?.[item.status as string]?.includes(target),
      "That status change is unavailable.",
      403,
    );
    let assignee = item.assignee;
    if (target === "Assigned") {
      assignee = body.assignee;
      ensure(await first(tx, "users", { where: { id: assignee, role: "caretaker" }, select: { id: true } }), "Select a caretaker.");
    }
    if (target === "Submitted") assignee = null;
    const note = body.note ? text(body, "note", 2000) : null;
    await update(tx, "tickets", { id: ticketId }, { status: target, assignee: assignee });
    await insert(tx, "ticket_updates", { ticket_id: ticketId, actor: actor.id, body: target + (note ? ` · ${note}` : ""), created: now() });
    if (picture) await insert(tx, "photos", { ticket_id: ticketId, content: picture, stage: target });
    await queueSms(tx, tenancy.phone, `KodiRent: Request #${ticketId} is now ${target}.`);
    await audit(tx, actor.id, "ticket.updated", ticketId);
    return { status: target };
  });
}

// ---- Wi-Fi -----------------------------------------------------------------------------------

const WIFI_POLICIES = ["auto", "approve", "open"];

/** What a tenant may see about their building's Wi-Fi. The password only once they're allowed. */
async function wifiFor(db: Db, tenancy: Row) {
  const [property, latest] = await together(db,
    () => first(db, "properties", { where: { id: tenancy.property_id }, select: { wifi_name: true, wifi_password: true, wifi_policy: true } }),
    () => first(db, "wifi_requests", { where: { lease_id: tenancy.id }, select: { id: true, status: true, created: true, decided: true, note: true }, orderBy: [{ id: "desc" }], take: 1 }));
  return wifiView(property, latest);
}

/** What a tenant may see: the password only once their request is approved, or the property is open. */
function wifiView(property: Row | null | undefined, latest: Row | null | undefined) {
  const configured = Boolean(property?.wifi_name && property?.wifi_password);
  const status = property?.wifi_policy === "open" && configured ? "Approved" : latest ? String(latest.status) : "None";
  return {
    configured,
    name: configured ? property!.wifi_name : null,
    password: configured && status === "Approved" ? property!.wifi_password : null,
    status,
    note: latest?.note ?? null,
    policy: property?.wifi_policy ?? "auto",
  };
}

/** Bills already due and still unpaid. */
async function overdueAmount(db: Db, leaseId: unknown): Promise<number> {
  const row = await dueBalance(db, leaseId, today());
  return Number(row!.v);
}

/** The administrator sets a building's Wi-Fi name, password and who may see it. */
export async function updateWifi(client: Client, actor: Row, propertyId: number, body: Body) {
  return transaction(client, async (tx) => {
    ensure(await first(tx, "properties", { where: { id: propertyId }, select: { id: true } }), "Property not found.", 404);
    const name = typeof body.wifi_name === "string" ? body.wifi_name.trim() : "";
    const password = typeof body.wifi_password === "string" ? body.wifi_password.trim() : "";
    ensure(name.length <= 64 && password.length <= 128, "Keep the Wi-Fi name under 64 and the password under 128 characters.");
    const policy = WIFI_POLICIES.includes(body.wifi_policy as string) ? (body.wifi_policy as string) : "auto";
    await update(tx, "properties", { id: propertyId }, { wifi_name: name || null, wifi_password: password || null, wifi_policy: policy });
    await audit(tx, actor.id, "wifi.updated", { property: propertyId, policy });
    return { ok: true };
  });
}

/**
 * A tenant asks for the Wi-Fi password. It's granted straight away when the building is 'open', or
 * 'auto' and the tenant owes nothing overdue; otherwise the administrator decides.
 */
export async function requestWifi(client: Client, actor: Row, leaseId: number) {
  return transaction(client, async (tx) => {
    const tenancy = await tenancyAccess(tx, actor, leaseId);
    ensure(!tenancy.end_date, "This tenancy has ended.");
    const current = await wifiFor(tx, tenancy);
    if (current.status === "Approved" || current.status === "Pending") return current;
    const automatic = current.configured &&
      (current.policy === "open" || (current.policy === "auto" && (await overdueAmount(tx, tenancy.id)) === 0));
    await insert(tx, "wifi_requests", { lease_id: tenancy.id, status: automatic ? "Approved" : "Pending", created: now(), decided: automatic ? now() : null });
    if (!automatic) {
      for (const admin of await find(tx, "users", { where: { role: "admin" }, select: { phone: true } })) {
        await queueSms(tx, admin.phone, `KodiRent: ${tenancy.tenant} (${tenancy.property} Room ${tenancy.room}) asked for the Wi-Fi password.` +
          (current.configured ? " Approve it in KodiRent." : " Add the building's Wi-Fi details in KodiRent first."));
      }
    }
    await audit(tx, actor.id, "wifi.requested", { lease: tenancy.id, automatic });
    return wifiFor(tx, tenancy);
  });
}

export async function decideWifi(client: Client, actor: Row, requestId: number, body: Body) {
  return transaction(client, async (tx) => {
    const item = await first(tx, "wifi_requests", { where: { id: requestId, status: "Pending" } });
    ensure(item, "This request has already been answered.", 409);
    const approve = body.decision === "approve";
    const tenancy = await lease(tx, item.lease_id);
    if (approve) {
      const property = await first(tx, "properties", { where: { id: tenancy.property_id }, select: { wifi_name: true, wifi_password: true } });
      ensure(property?.wifi_name && property?.wifi_password, "Add this building's Wi-Fi name and password first (Properties).");
    }
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 300) : null;
    await update(tx, "wifi_requests", { id: requestId }, { status: approve ? "Approved" : "Declined", decided: now(), decided_by: actor.id, note: note });
    // The password itself is only shown inside the app, never sent by SMS.
    await queueSms(tx, tenancy.phone, approve
      ? "KodiRent: Your Wi-Fi request was approved. Open KodiRent to see the network name and password."
      : `KodiRent: Your Wi-Fi request was declined.${note ? ` ${note}` : ""}`);
    await audit(tx, actor.id, approve ? "wifi.approved" : "wifi.declined", requestId);
    return { ok: true };
  });
}

// ---- Rooms -----------------------------------------------------------------------------------

export const ROOM_TYPES = ["Single room", "Bedsitter", "One bedroom", "Two bedroom", "Three bedroom", "Shop", "Other"];

function roomType(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  ensure(ROOM_TYPES.includes(value as string), "Choose a room type.");
  return value as string;
}

function optionalRent(value: unknown): number | null {
  return value === undefined || value === null || value === "" ? null : money(value);
}

function roomNumber(value: unknown, name: string): number {
  ensure(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 99_999, `Enter a whole ${name} room number.`);
  return value;
}

/** Adds a numbered range of rooms, for example 1–9 as single rooms at KSh 4,000. */
async function addRooms(tx: Db, actor: Row, body: Body) {
  const property = await first(tx, "properties", { where: { id: recordId(body.property_id) }, select: { id: true, name: true } });
  ensure(property, "Select a property.");
  const firstNumber = roomNumber(body.first, "first");
  const lastNumber = roomNumber(body.last ?? body.first, "last");
  ensure(firstNumber <= lastNumber, "The last room number must be the same as or after the first.");
  ensure(lastNumber - firstNumber < 200, "Add at most 200 rooms at a time.");
  const prefix = typeof body.prefix === "string" ? body.prefix.trim() : "";
  ensure(prefix.length <= 20, "Keep the room label prefix under 20 characters.");
  const kind = roomType(body.kind);
  const rent = optionalRent(body.rent);
  let created = 0;
  let existing = 0;
  for (let number = firstNumber; number <= lastNumber; number++) {
    const label = `${prefix}${number}`;
    const inserted = await insert(tx, "units", { property_id: property.id, label: label, kind: kind, rent: rent }, true);
    if (inserted.changes) created++;
    else existing++;
  }
  await audit(tx, actor.id, "units.bulk_created", { property: property.id, first: firstNumber, last: lastNumber, created });
  return { created, existing, property: property.name };
}

/** Changes a room's type or usual rent. Rent for existing tenancies is not changed. */
export async function editRoom(client: Client, actor: Row, unitId: number, body: Body) {
  return transaction(client, async (tx) => {
    ensure(await first(tx, "units", { where: { id: unitId }, select: { id: true } }), "Room not found.", 404);
    await update(tx, "units", { id: unitId }, { kind: roomType(body.kind), rent: optionalRent(body.rent) });
    await audit(tx, actor.id, "unit.updated", unitId);
    return { ok: true };
  });
}

// ---- Administrator actions -------------------------------------------------------------------

/**
 * Sets the email a person signs in with. Changing it ends their access until they confirm the new
 * address, so whoever held the old one can't get back in.
 */
async function setEmail(tx: Db, userId: unknown, value: unknown) {
  const address = emailAddress(value);
  const holder = await first(tx, "users", { where: { email: address }, select: { id: true } });
  if (holder?.id === userId) return;
  ensure(!holder, "That email already belongs to someone else in KodiRent.", 409);
  await update(tx, "users", { id: userId }, { email: address, pin_hash: null, activated: 0 });
  await remove(tx, "sessions", { user_id: userId });
  await remove(tx, "email_codes", { user_id: userId });
}

/** Tells an invited person how to get into the app. Empty until they have an email to sign in with. */
function signUpHint(address: unknown): string {
  return address ? ` Open KodiRent and create your account with your email ${address}. ${APP_LINK}` : "";
}

export async function tenancyAction(client: Client, actor: Row, leaseId: number, action: string, body: Body) {
  return transaction(client, async (tx) => {
    const item = await lease(tx, leaseId);
    ensure(!item.end_date, "This tenancy has ended.");
    if (action === "end") {
      ensure(today() >= String(item.start_date), "This tenancy has not started.");
      const settled = await settleMoveOut(tx, item, body);
      await update(tx, "leases", { id: item.id }, { end_date: today() });
      await queueSms(
        tx,
        item.phone,
        `KodiRent: Your tenancy at ${item.property} Room ${item.room} has ended. Deposit paid KSh ${shillings(settled.depositPaid)}` +
          (settled.damage ? `, damage deductions KSh ${shillings(settled.damage)}` : "") +
          (settled.applied ? `, used for unpaid bills KSh ${shillings(settled.applied)}` : "") +
          `. Refund KSh ${shillings(settled.refund)}.` +
          (settled.owed > 0 ? ` Still owed: KSh ${shillings(settled.owed)}.` : ""),
      );
      await audit(tx, actor.id, "lease.end", item.id);
      return { ok: true, ...settled };
    } else if (action === "next-month") {
      return billNextMonth(tx, item, actor.id);
    } else if (action === "reset-password") {
      // The tenant is signed out everywhere and creates their account again with a new password.
      await update(tx, "users", { id: item.user_id }, { pin_hash: null, activated: 0 });
      await remove(tx, "sessions", { user_id: item.user_id });
      await remove(tx, "auth_limits", { key: `login-email:${item.email}` });
      await queueSms(tx, item.phone, "KodiRent: Your app password was reset. Open KodiRent and create your account again with your email.");
    } else if (action === "email") {
      await setEmail(tx, item.user_id, body.email);
      const address = emailAddress(body.email);
      if (item.email !== address) await queueSms(tx, item.phone, `KodiRent:${signUpHint(address)}`.trim());
    } else {
      let recipient = item.phone;
      if (action === "phone") {
        ensure(!item.activated, "This tenant has already activated app access.", 409);
        recipient = phone(body.phone);
        await update(tx, "users", { id: item.user_id }, { phone: recipient });
        await update(tx, "sms", { phone: item.phone, status: "Queued" }, { status: "Cancelled" });
      }
      let welcome = `KodiRent: ${item.property} Room ${item.room}.${payBillHint(item.ref, "PayBill")}`;
      if (!item.sms_only && !item.activated) welcome += signUpHint(item.email);
      await queueSms(tx, recipient, welcome.trim());
    }
    await audit(tx, actor.id, `lease.${action}`, item.id);
    return { ok: true };
  });
}

export async function adminAction(client: Client, actor: Row, path: string, body: Body) {
  return transaction(client, async (tx) => {
    let id = 0;
    if (path === "/properties") {
      const owner = body.owner ?? null;
      if (owner !== null) {
        ensure(await first(tx, "users", { where: { id: recordId(owner), role: "owner" }, select: { id: true } }), "Select a valid owner.");
      }
      ({ id } = await insert(tx, "properties", { name: text(body, "name"), owner_id: owner }));
    } else if (path === "/units") {
      ensure(await first(tx, "properties", { where: { id: recordId(body.property_id) }, select: { id: true } }), "Select a property.");
      ({ id } = await insert(tx, "units", { property_id: body.property_id, label: text(body, "room", 40), kind: roomType(body.kind), rent: optionalRent(body.rent) }));
    } else if (path === "/units/bulk") {
      return addRooms(tx, actor, body);
    } else if (path === "/staff") {
      const role = body.role;
      ensure(role === "caretaker" || role === "owner" || role === "admin", "Choose caretaker, owner or administrator.");
      if (role === "admin") {
        const admins = await find(tx, "users", { where: { role: "admin" }, select: { id: true } });
        ensure(admins.length < MAX_ADMINS, `KodiRent allows ${MAX_ADMINS} administrators, and both places are taken.`, 409);
      }
      const recipient = phone(body.phone);
      ({ id } = await insert(tx, "users", { name: text(body, "name"), phone: recipient, role: role }));
      await setEmail(tx, id, body.email);
      await queueSms(tx, recipient, `KodiRent: You have been invited as ${role === "admin" ? "an administrator" : role}.${signUpHint(emailAddress(body.email))}`.trim());
    } else if (path === "/leases") {
      const recipient = phone(body.phone);
      const name = text(body, "name");
      const unit = await first(tx, "units", { where: { id: recordId(body.unit_id) }, select: { id: true, rent: true } });
      ensure(unit, "Select a room.");
      const user = await first(tx, "users", { where: { phone: recipient }, select: { id: true, role: true } });
      ensure(!user || user.role === "tenant", "The number belongs to a staff account.");
      const userId = user ? user.id : (await insert(tx, "users", { name: name, phone: recipient, role: "tenant" })).id;
      // Without an email the tenant still gets SMS; it can be added later from the room menu.
      if (body.email) await setEmail(tx, userId, body.email);
      const due = body.due_day;
      ensure(typeof due === "number" && Number.isInteger(due) && due >= 1 && due <= 28, "Choose a rent due day from 1 to 28.");
      const starts = isoDate(body.start_date);
      const deposit = money(body.deposit ?? 0, true);
      const created = await insert(tx, "leases", { unit_id: body.unit_id, user_id: userId, ref: accountCode(), rent: money(body.rent ?? unit.rent), deposit: deposit, due_day: due, start_date: starts, sms_only: body.sms_only === true ? 1 : 0 });
      const item = await lease(tx, created.id);
      if (deposit) {
        const added = await insert(tx, "bills", { lease_id: item.id, kind: "Deposit", due: starts, amount: deposit, period: starts.slice(0, 7) });
        await postBill(tx, await bill(tx, added.id));
      }
      // The first month's rent is charged with the deposit, so whatever the deposit payment doesn't cover
      // shows as that month's unpaid rent. Someone who moved in before this month is an existing tenant
      // being added late, so their old month isn't billed. One message covers both charges.
      const firstRent = starts.slice(0, 7) >= today().slice(0, 7) ? starts.slice(0, 7) : null;
      if (firstRent) {
        const added = await insert(tx, "bills", { lease_id: item.id, kind: "Rent", due: rentDue(item, firstRent), amount: item.rent, period: firstRent });
        await postBill(tx, await bill(tx, added.id));
      }
      const charges = [deposit && `deposit KSh ${shillings(deposit)}`, firstRent && `${monthName(firstRent)} rent KSh ${shillings(item.rent)}`].filter(Boolean).join(" and ");
      let welcome = `KodiRent: Welcome to ${item.property}, Room ${item.room}.${charges ? ` To pay: ${charges}.` : ""}${payBillHint(item.ref)}`;
      if (!item.sms_only && !item.activated) welcome += signUpHint(item.email);
      await queueSms(tx, recipient, welcome.trim());
      await audit(tx, actor.id, "lease.created", item.id);
      return { ...item, first_rent: firstRent };
    } else if (path === "/bills") {
      const tenancy = await lease(tx, recordId(body.lease_id));
      ensure(!tenancy.end_date, "Choose an active tenancy.");
      const kind = body.kind;
      ensure(["Rent", "Water", "Service Charge", "Other"].includes(kind as string), "Choose a bill type.");
      const due = isoDate(body.due);
      ensure(due >= String(tenancy.start_date), "The due date precedes this tenancy.");
      ({ id } = await insert(tx, "bills", { lease_id: tenancy.id, kind: kind, due: due, amount: money(body.amount), period: due.slice(0, 7) }));
      await raiseBill(tx, id);
    } else if (path === "/rent-run") {
      return billRent(tx, text(body, "month", 7), actor.id);
    } else if (path === "/paybill/import") {
      return importPaybill(tx, actor, body.csv);
    } else {
      throw new Problem("Route not found.", 404);
    }
    await audit(tx, actor.id, path + ".created", id);
    return { id };
  });
}

// ---- SMS -------------------------------------------------------------------------------------

/** Sends queued messages through Africa's Talking when it is configured. */
export async function deliverSms(client: Client) {
  const configured = Boolean(process.env.AT_USERNAME && process.env.AT_API_KEY);
  for (let sent = 0; sent < 20; sent++) {
    const record = await claimSms(client);
    if (!record) return;
    let status = DEMO ? "Demo" : configured ? "Failed" : "Not sent";
    if (!DEMO && configured) {
      try {
        const params = new URLSearchParams({
          username: process.env.AT_USERNAME!, to: String(record.phone), message: String(record.message),
        });
        if (process.env.AT_SENDER) params.set("from", process.env.AT_SENDER);
        const response = await fetch("https://api.africastalking.com/version1/messaging", {
          method: "POST",
          headers: { apiKey: process.env.AT_API_KEY!, Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
          body: params,
          signal: AbortSignal.timeout(8000),
        });
        const result = (await response.json()) as { SMSMessageData?: { Recipients?: { status?: string }[] } };
        if (result.SMSMessageData?.Recipients?.[0]?.status === "Success") status = "Sent";
      } catch {
        // Left as Failed.
      }
    }
    await update(client, "sms", { id: record.id }, { status: status });
  }
}
