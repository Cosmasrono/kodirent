import { tenancyRecord, rememberedLabel, unpaidBills, paymentCredits, moneyTotals, accountTotals, entryLines, openingTotal, ledgerLines, statementEntries, unallocatedPayments, unpostedRows, sumRow } from "./queries";
/**
 * General ledger (double-entry, accrual basis).
 *
 * Every money event posts one balanced journal entry automatically:
 *   bill raised          Dr 1100 Tenant receivables    Cr income, or 2100 for deposits
 *   payment received     Dr 1000/1010/1020 cash         Cr 1100 (bills settled) + Cr 2200 (extra, kept as credit)
 *   credit used later    Dr 2200 Tenant prepayments     Cr 1100
 *   deposit used/waived  Dr 2100 Tenant deposits held   Cr 1100
 *   move-out refund      Dr 2100 + Dr 2200              Cr 4200 damage + Cr cash refunded
 *
 * Allocations record which bills each payment settled. A payment is spread over the tenant's
 * unpaid bills: the deposit first, then the bill they chose, then the oldest due date.
 */
import { ensure, money, now, today, type Body, type Row } from "./core";
import { find, first, insert, insertMany, update, remove, save, together, transaction, type Db } from "./db";

export const ACCOUNTS: [code: string, name: string, type: string][] = [
  ["1000", "M-Pesa PayBill", "asset"],
  ["1010", "Cash on hand", "asset"],
  ["1020", "Bank account", "asset"],
  ["1100", "Tenant receivables", "asset"],
  ["2100", "Tenant deposits held", "liability"],
  ["2200", "Tenant prepayments", "liability"],
  ["4000", "Rental income", "income"],
  ["4100", "Water and service charge income", "income"],
  ["4200", "Damage deductions from deposits", "income"],
  ["4300", "Other income", "income"],
];

/** Where money arrives or leaves, by payment method. */
export const METHOD_ACCOUNT: Record<string, string> = { "M-Pesa": "1000", Cash: "1010", Bank: "1020" };

const BILL_ACCOUNT: Record<string, string> = {
  Rent: "4000", Deposit: "2100", Water: "4100", "Service Charge": "4100", Other: "4300",
};

export function cashAccount(source: unknown): string {
  if (source === "Cash") return "1010";
  if (source === "Bank") return "1020";
  return "1000"; // PayHero, PayBill statement and manual M-Pesa entries.
}

/** The Kenya date (UTC+3) of a stored UTC timestamp. */
export function kenyaDate(stamp: unknown): string {
  const time = Date.parse(String(stamp));
  return Number.isNaN(time) ? today() : new Date(time + 3 * 3600_000).toISOString().slice(0, 10);
}

type Line = { account: string; debit?: number; credit?: number };

/** Posts one balanced journal entry. Posting the same source twice does nothing. */
export async function post(
  db: Db,
  entry: { date: string; memo: string; source: string; sourceId: number; leaseId?: unknown; lines: Line[] },
) {
  const lines = entry.lines.filter((line) => (line.debit ?? 0) > 0 || (line.credit ?? 0) > 0);
  if (!lines.length) return;
  const debit = lines.reduce((sum, line) => sum + (line.debit ?? 0), 0);
  const credit = lines.reduce((sum, line) => sum + (line.credit ?? 0), 0);
  if (debit !== credit) throw new Error(`Unbalanced journal ${entry.source}#${entry.sourceId}: ${debit} vs ${credit}`);
  await transaction(db, async (tx) => {
    if (await first(tx, "journal", { where: { source: entry.source, source_id: entry.sourceId }, select: { id: true } })) return;
    const { id } = await insert(tx, "journal", { date: entry.date, memo: entry.memo, source: entry.source, source_id: entry.sourceId, lease_id: entry.leaseId ?? null, created: now() });
    // All lines in one write: the database is far away, and each round trip costs time.
    await insertMany(tx, "journal_lines", lines.map((line) => ({ journal_id: id, account: line.account, debit: line.debit ?? 0, credit: line.credit ?? 0 })));
  });
}

async function tenancyLabel(db: Db, leaseId: unknown): Promise<string> {
  const known = rememberedLabel(db, leaseId);
  if (known) return known;
  const item = await tenancyRecord(db, leaseId);
  return item ? `${item.tenant} · ${item.property} Room ${item.room}` : "Unmatched";
}


export async function postBill(db: Db, bill: Row) {
  await post(db, {
    date: String(bill.due),
    memo: `${bill.kind} ${bill.period} · ${await tenancyLabel(db, bill.lease_id)}`,
    source: "bill",
    sourceId: Number(bill.id),
    leaseId: bill.lease_id,
    lines: [
      { account: "1100", debit: Number(bill.amount) },
      { account: BILL_ACCOUNT[String(bill.kind)] ?? "4300", credit: Number(bill.amount) },
    ],
  });
}

/** Spreads an amount over a tenancy's unpaid bills. Returns what was placed and what is left. */
async function allocate(
  db: Db,
  leaseId: unknown,
  amount: number,
  kind: string,
  options: { paymentId?: unknown; preferredBill?: unknown; onlyKind?: string; skipKind?: string } = {},
) {
  const bills = await unpaidBills(db, leaseId, options);
  const placed: { id: number; billId: number; amount: number; due: string }[] = [];
  let left = amount;
  for (const bill of bills) {
    if (left <= 0) break;
    const part = Math.min(left, Number(bill.balance));
    const { id } = await insert(db, "allocations", { payment_id: options.paymentId ?? null, bill_id: bill.id, lease_id: leaseId, amount: part, kind: kind, created: now() });
    placed.push({ id, billId: Number(bill.id), amount: part, due: String(bill.due) });
    left -= part;
  }
  return { placed, left };
}

/**
 * Records a confirmed payment: settles bills (deposit, chosen bill, then oldest first),
 * keeps any extra as the tenant's credit, and posts the journal entry.
 */
export async function receivePayment(db: Db, payment: Row, preferredBill?: unknown) {
  ensure(payment.lease_id, "Match the payment to a tenant first.");
  const amount = Number(payment.amount);
  const paidOn = kenyaDate(payment.created);
  const label = await tenancyLabel(db, payment.lease_id);
  const { placed, left } = await allocate(db, payment.lease_id, amount, "receipt", { paymentId: payment.id, preferredBill });
  // Money for bills not yet due is a prepayment until each bill's date.
  const ahead = placed.filter((part) => part.due > paidOn);
  const aheadTotal = ahead.reduce((sum, part) => sum + part.amount, 0);
  await post(db, {
    date: paidOn,
    memo: `Payment ${payment.receipt || payment.external_ref} · ${label}`,
    source: "payment",
    sourceId: Number(payment.id),
    leaseId: payment.lease_id,
    lines: [
      { account: cashAccount(payment.source), debit: amount },
      { account: "1100", credit: amount - left - aheadTotal },
      { account: "2200", credit: left + aheadTotal },
    ],
  });
  await settleOnDueDate(db, ahead, payment.lease_id, label, "prepaid");
  return { applied: amount - left, credit: left };
}

/** Moves prepaid money onto bills on their due date (or today, if they are already due). */
async function settleOnDueDate(
  db: Db,
  parts: { id: number; billId: number; amount: number; due: string }[],
  leaseId: unknown,
  label: string,
  source: string,
) {
  for (const part of parts) {
    await post(db, {
      date: part.due > today() ? part.due : today(),
      memo: `Prepayment used for bill #${part.billId} · ${label}`,
      source,
      sourceId: part.id,
      leaseId,
      lines: [{ account: "2200", debit: part.amount }, { account: "1100", credit: part.amount }],
    });
  }
}

/** Uses a tenant's unspent credit on bills raised after they paid. */
export async function applyCredit(db: Db, leaseId: unknown) {
  const credits = await paymentCredits(db, leaseId);
  const label = await tenancyLabel(db, leaseId);
  for (const credit of credits) {
    const { placed, left } = await allocate(db, leaseId, Number(credit.remaining), "credit", { paymentId: credit.id });
    await settleOnDueDate(db, placed, leaseId, label, "credit");
    if (left > 0) break; // No unpaid bills remain.
  }
}

/**
 * A tenancy's money position. `owed` is unpaid rent and other bills only. The deposit is
 * refundable, so it is kept apart: `depositPaid` is held for the tenant, `depositDue` is still unpaid.
 */
export async function leaseMoney(db: Db, leaseId: unknown) {
  const { owed, depositDue, credit, depositPaid } = await moneyTotals(db, leaseId);
  return { owed, depositDue, credit, depositPaid };
}

/**
 * Settles the deposit when a tenancy ends: cancels any unpaid deposit, keeps damage deductions,
 * uses the rest on unpaid bills and refunds what remains plus any credit.
 */
export async function settleMoveOut(db: Db, tenancy: Row, body: Body) {
  const leaseId = tenancy.id;
  const damage = money(body.damage ?? 0, true);
  const method = typeof body.method === "string" && METHOD_ACCOUNT[body.method] ? body.method : "M-Pesa";
  const { credit, depositPaid } = await leaseMoney(db, leaseId);
  ensure(damage <= depositPaid, `Damage deductions can't be more than the deposit paid (KSh ${depositPaid.toLocaleString("en-US")}).`);
  const label = await tenancyLabel(db, leaseId);

  // 1. An unpaid part of the deposit is no longer owed once the tenant leaves.
  const waived = await allocate(db, leaseId, Number.MAX_SAFE_INTEGER, "waive", { onlyKind: "Deposit" });
  for (const part of waived.placed) {
    await post(db, {
      date: today(), memo: `Unpaid deposit cancelled at move-out · ${label}`, source: "waive", sourceId: part.id, leaseId,
      lines: [{ account: "2100", debit: part.amount }, { account: "1100", credit: part.amount }],
    });
  }
  // 2. The deposit, after damage, pays any unpaid bills.
  const used = await allocate(db, leaseId, depositPaid - damage, "deposit", { skipKind: "Deposit" });
  for (const part of used.placed) {
    await post(db, {
      date: part.due > today() ? part.due : today(),
      memo: `Deposit used for bill #${part.billId} · ${label}`, source: "deposit_applied", sourceId: part.id, leaseId,
      lines: [{ account: "2100", debit: part.amount }, { account: "1100", credit: part.amount }],
    });
  }
  const applied = depositPaid - damage - used.left;
  const depositRefund = used.left;

  // 3. Unspent credit is refunded too; mark it as used.
  const credits = await paymentCredits(db, leaseId);
  for (const item of credits) {
    await insert(db, "allocations", { payment_id: item.id, bill_id: null, lease_id: leaseId, amount: item.remaining, kind: "refund", created: now() });
  }
  const refund = depositRefund + credit;
  await post(db, {
    date: today(), memo: `Move-out: deposit settled and ${refund ? `KSh ${refund.toLocaleString("en-US")} refunded by ${method}` : "nothing refunded"} · ${label}`,
    source: "move_out", sourceId: Number(leaseId), leaseId,
    lines: [
      { account: "2100", debit: damage + depositRefund },
      { account: "2200", debit: credit },
      { account: "4200", credit: damage },
      { account: METHOD_ACCOUNT[method], credit: refund },
    ],
  });
  await insert(db, "move_outs", { lease_id: leaseId, deposit_paid: depositPaid, damage: damage, applied: applied, credit: credit, refund: refund, method: method, created: now() });
  const owed = (await leaseMoney(db, leaseId)).owed;
  return { depositPaid, damage, applied, credit, refund, method, owed };
}

// ---- Reports ---------------------------------------------------------------------------------

export function period(params: URLSearchParams) {
  const valid = (value: string | null) => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);
  const to = valid(params.get("to")) ?? today();
  const from = valid(params.get("from")) ?? to.slice(0, 8) + "01";
  ensure(from <= to, "The start date must be on or before the end date.");
  return { from, to };
}

const debitNormal = (type: unknown) => type === "asset" || type === "expense";

/** Deposits charged by a date but not yet paid by it. They are owed, not held. */
async function unpaidDeposits(db: Db, to: string): Promise<number> {
  const deposits = await find(db, "bills", { where: { kind: "Deposit", due: { lte: to } } });
  const settled = await find(db, "allocations", { where: { bill_id: { in: deposits.map((item) => item.id) } } });
  const payments = await find(db, "payments", { where: { id: { in: settled.map((item) => item.payment_id).filter((id) => id != null) } } });
  const paidOn = new Map(payments.map((item) => [item.id, kenyaDate(item.created)]));
  const charged = deposits.reduce((sum, item) => sum + Number(item.amount), 0);
  return settled
    // A receipt counts from the day the money came in; credit and waivers from the day they were applied.
    .filter((item) => (item.kind === "receipt" ? paidOn.get(item.payment_id) ?? kenyaDate(item.created) : kenyaDate(item.created)) <= to)
    .reduce((left, item) => left - Number(item.amount), charged);
}

export async function ledgerReport(db: Db, from: string, to: string) {
  const accounts = await accountTotals(db, from, to);
  const trial = accounts.map((account) => {
    const net = Number(account.debit) - Number(account.credit);
    return {
      code: account.code, name: account.name, type: account.type,
      debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0,
      balance: debitNormal(account.type) ? net : -net,
    };
  });
  const income = accounts
    .filter((account) => account.type === "income")
    .map((account) => ({ code: account.code, name: account.name, amount: Number(account.period_net) }));
  const entries = await find(db, "journal", { where: { date: { gte: from, lte: to } }, orderBy: [{ date: "desc" }, { id: "desc" }], take: 200 });
  for (const entry of entries) {
    entry.lines = await entryLines(db, entry.id);
  }
  const balanced = trial.reduce((sum, row) => sum + row.debit, 0) === trial.reduce((sum, row) => sum + row.credit, 0);
  // Account 2100 is credited when a deposit is charged, so take off what tenants haven't paid yet.
  const depositsUnpaid = await unpaidDeposits(db, to);
  const depositsHeld = Number(trial.find((row) => row.code === "2100")?.balance ?? 0) - depositsUnpaid;
  return { from, to, trial, income, journal: entries, balanced, depositsHeld, depositsUnpaid };
}

export async function accountLedger(db: Db, code: string, from: string, to: string) {
  const account = await first(db, "accounts", { where: { code: code } });
  ensure(account, "Account not found.", 404);
  const sign = debitNormal(account.type) ? 1 : -1;
  const opening = await openingTotal(db, code, from);
  let balance = sign * Number(opening!.v);
  const openingBalance = balance;
  const lines = (
    await ledgerLines(db, from, to, code)
  ).map((line) => {
    balance += sign * (Number(line.debit) - Number(line.credit));
    return { ...line, balance };
  });
  return { account, from, to, opening: openingBalance, lines, closing: balance };
}

const csvCell = (value: unknown) => {
  const text = String(value ?? "");
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export async function ledgerCsv(db: Db, from: string, to: string): Promise<string> {
  const rows = await ledgerLines(db, from, to);
  const header = "date,entry,description,account_code,account_name,debit,credit";
  return [header, ...rows.map((r) => [r.date, r.entry, r.memo, r.account, r.name, r.debit, r.credit].map(csvCell).join(","))].join("\r\n") + "\r\n";
}

/**
 * A tenant's statement: every charge and payment, with what they owe after each. The refundable
 * deposit is shown on its own lines with its own balance, so `balance` is rent and other bills only.
 */
export async function statement(db: Db, leaseId: unknown) {
  const [entries, bills, allocations, moveOut, money] = await together(db,
    () => statementEntries(db, leaseId),
    () => find(db, "bills", { where: { lease_id: leaseId, kind: { in: ["Deposit", "Rent"] } }, select: { id: true, kind: true } }),
    () => find(db, "allocations", { where: { lease_id: leaseId } }),
    () => first(db, "move_outs", { where: { lease_id: leaseId } }),
    () => leaseMoney(db, leaseId));
  const depositBills = new Set(bills.filter((b) => b.kind === "Deposit").map((b) => b.id));
  const toDeposit = (rows: Row[]) => rows.filter((a) => depositBills.has(a.bill_id)).reduce((sum, a) => sum + Number(a.amount), 0);
  /** The part of an entry's change that belongs to the deposit. */
  const depositPart = (entry: Row): number => {
    const id = Number(entry.source_id);
    if (entry.source === "bill") return depositBills.has(id) ? Number(entry.change) : 0;
    if (entry.source === "waive") return Number(entry.change);
    if (entry.source === "payment") return -toDeposit(allocations.filter((a) => a.payment_id === id && a.kind === "receipt"));
    if (entry.source === "credit") return -toDeposit(allocations.filter((a) => a.id === id));
    return 0;
  };
  let owed = 0;
  let depositOwed = 0;
  const lines: Row[] = [];
  for (const entry of entries) {
    const description = String(entry.memo).split(" · ")[0];
    const deposit = depositPart(entry);
    const rest = Number(entry.change) - deposit;
    if (deposit) {
      depositOwed += deposit;
      lines.push({ date: entry.date, description: entry.source === "bill" ? description : `${description} (deposit)`,
        charge: deposit > 0 ? deposit : 0, paid: deposit < 0 ? -deposit : 0, balance: depositOwed, deposit: true });
    }
    if (rest) {
      owed += rest;
      lines.push({ date: entry.date, description, charge: rest > 0 ? rest : 0, paid: rest < 0 ? -rest : 0, balance: owed, deposit: false });
    }
  }
  // `balance` is from the journal; `owed` and `credit` come from bills and payments. They agree.
  return { lines, balance: owed, depositBalance: depositOwed, rentBilled: bills.some((b) => b.kind === "Rent"), ...money, moveOut };
}

/** Whether `backfillLedger` would have nothing to do. */
export async function ledgerComplete(db: Db): Promise<boolean> {
  const [accounts, legacy, bills, payments] = await together(db,
    () => find(db, "accounts"),
    () => unallocatedPayments(db),
    () => unpostedRows(db, "bills", "bill"),
    () => unpostedRows(db, "payments", "payment"));
  return ACCOUNTS.every(([code, name, type]) => accounts.some((a) => a.code === code && a.name === name && a.type === type))
    && !legacy.some((payment) => payment.bill_id) && !bills.length && !payments.length;
}

/** Brings books for data created before the ledger existed up to date. Safe to run repeatedly. */
export async function backfillLedger(db: Db) {
  for (const [code, name, type] of ACCOUNTS) {
    await save(db, "accounts", { code: code, name: name, type: type }, "code", ["name","type"]);
  }
  const legacy = await unallocatedPayments(db);
  for (const payment of legacy) {
    if (payment.bill_id) {
      await insert(db, "allocations", { payment_id: payment.id, bill_id: payment.bill_id, lease_id: payment.lease_id, amount: payment.amount, kind: "receipt", created: now() });
    }
  }
  for (const bill of await unpostedRows(db, "bills", "bill")) {
    await postBill(db, bill);
  }
  for (const payment of await unpostedRows(db, "payments", "payment")) {
    const usedRow = await sumRow(db, "allocations", "amount", { payment_id: payment.id });
    const applied = Number(usedRow!.v);
    const amount = Number(payment.amount);
    await post(db, {
      date: kenyaDate(payment.created),
      memo: `Payment ${payment.receipt || payment.external_ref} · ${await tenancyLabel(db, payment.lease_id)}`,
      source: "payment", sourceId: Number(payment.id), leaseId: payment.lease_id,
      lines: [
        { account: cashAccount(payment.source), debit: amount },
        { account: "1100", credit: Math.min(applied, amount) },
        { account: "2200", credit: Math.max(amount - applied, 0) },
      ],
    });
  }
}
