"use client";

import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { api, dateToday, friendly, money, num, records, textOf, type RowData } from "./client";

type Period = "this-month" | "last-month" | "this-year" | "all";

function range(period: Period): { from: string; to: string } {
  const today = dateToday();
  const [year, month] = today.split("-").map(Number);
  if (period === "last-month") {
    const y = month === 1 ? year - 1 : year;
    const m = month === 1 ? 12 : month - 1;
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const mm = String(m).padStart(2, "0");
    return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${last}` };
  }
  if (period === "this-year") return { from: `${year}-01-01`, to: today };
  if (period === "all") return { from: "2000-01-01", to: today };
  return { from: today.slice(0, 8) + "01", to: today };
}

const amount = (value: unknown) => (num(value) ? money(value) : "");

/** One account's entries with a running balance, shown inside a dialog. */
export function AccountLedgerView({ code, from, to }: { code: string; from: string; to: string }) {
  const [data, setData] = useState<RowData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api(`/ledger/accounts/${code}?from=${from}&to=${to}`).then(setData).catch((e) => setError(friendly(e)));
  }, [code, from, to]);
  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  const lines = records(data, "lines");
  return (
    <div className="ledger">
      <div className="ledger-row muted"><span>Opening balance {from}</span><strong>{money(data.opening)}</strong></div>
      {!lines.length && <p>No entries in this period.</p>}
      {lines.map((line, index) => (
        <div className="ledger-row" key={index}>
          <span>
            <span className="small">{textOf(line.date)}</span>
            <br />
            {textOf(line.memo)}
          </span>
          <span className="figures">
            {num(line.debit) ? <span>Dr {money(line.debit)}</span> : <span>Cr {money(line.credit)}</span>}
            <span className="small">= {money(line.balance)}</span>
          </span>
        </div>
      ))}
      <div className="ledger-row muted"><span>Closing balance {to}</span><strong>{money(data.closing)}</strong></div>
    </div>
  );
}

/** A tenant's statement, shown inside a dialog. */
export function StatementView({ leaseId }: { leaseId: unknown }) {
  const [data, setData] = useState<RowData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api(`/leases/${textOf(leaseId)}/statement`).then(setData).catch((e) => setError(friendly(e)));
  }, [leaseId]);
  if (error) return <p className="error-text">{error}</p>;
  if (!data) return <p>Loading…</p>;
  const lines = records(data, "lines");
  const moveOut = data.moveOut as RowData | null;
  return (
    <div className="ledger">
      {!lines.length && <p>No charges or payments yet.</p>}
      {lines.map((line, index) => (
        <div className="ledger-row" key={index}>
          <span>
            <span className="small">{textOf(line.date)}</span>
            <br />
            {textOf(line.description)}
          </span>
          <span className="figures">
            {num(line.charge) ? <span>{money(line.charge)}</span> : <span className="paid">− {money(line.paid)}</span>}
            <span className="small">{line.deposit
              ? (num(line.balance) > 0 ? `deposit unpaid ${money(line.balance)}` : "deposit paid")
              : num(line.balance) < 0 ? `credit ${money(-num(line.balance))}` : `owes ${money(line.balance)}`}</span>
          </span>
        </div>
      ))}
      <div className="ledger-row muted">
        <span>Rent and bills now</span>
        <strong>{num(data.owed) ? `Owes ${money(data.owed)}` : num(data.credit) ? `Credit ${money(data.credit)}` : data.rentBilled ? "Fully paid" : "No rent billed yet"}</strong>
      </div>
      <div className="ledger-row muted">
        <span>Deposit held (refundable)</span>
        <strong>{money(data.depositPaid)}</strong>
      </div>
      {num(data.depositDue) > 0 && (
        <div className="ledger-row muted">
          <span>Deposit not yet paid</span>
          <strong>{money(data.depositDue)}</strong>
        </div>
      )}
      {moveOut && (
        <p className="small" style={{ marginTop: 10 }}>
          {`Moved out: ${money(moveOut.damage)} kept for damage, ${money(moveOut.applied)} used for unpaid bills, ` +
            `${money(moveOut.refund)} refunded by ${textOf(moveOut.method)}.`}
        </p>
      )}
    </div>
  );
}

/** The administrator's books: summary, trial balance, journal and CSV export. */
export function AccountsPage({
  refreshKey,
  showContent,
}: {
  refreshKey: number;
  showContent: (title: string, content: React.ReactNode) => void;
}) {
  const [period, setPeriod] = useState<Period>("this-month");
  const [report, setReport] = useState<RowData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { from, to } = range(period);

  useEffect(() => {
    setError(null);
    api(`/ledger?from=${from}&to=${to}`).then(setReport).catch((e) => setError(friendly(e)));
  }, [from, to, refreshKey]);

  const trial = report ? records(report, "trial") : [];
  const balanceOf = (code: string) => num(trial.find((row) => row.code === code)?.balance);
  const income = report ? records(report, "income") : [];
  const totalIncome = income.reduce((sum, item) => sum + num(item.amount), 0);
  const journal = report ? records(report, "journal") : [];
  const debits = trial.reduce((sum, row) => sum + num(row.debit), 0);
  const credits = trial.reduce((sum, row) => sum + num(row.credit), 0);

  return (
    <>
      <div className="heading">
        <h1>Accounts</h1>
        <p>General ledger · double-entry, accrual basis</p>
      </div>
      <div className="actions">
        <label className="field-box period" style={{ minHeight: 48 }}>
          <select value={period} onChange={(e) => setPeriod(e.target.value as Period)} aria-label="Period">
            <option value="this-month">This month</option>
            <option value="last-month">Last month</option>
            <option value="this-year">This year</option>
            <option value="all">All time</option>
          </select>
        </label>
        <a className="btn btn-action" href={`/api/ledger/export?from=${from}&to=${to}`} download>
          <Download size={18} /> Export CSV
        </a>
      </div>
      {error && <p className="error-text">{error}</p>}
      {!report && !error && <p>Loading…</p>}
      {report && (
        <>
          <div className="balance">
            <div className="label">Income {from} to {to}</div>
            <div className="amount">{money(totalIncome)}</div>
            <div className="note">
              {income.filter((item) => num(item.amount)).map((item) => `${textOf(item.name)} ${money(item.amount)}`).join(" · ") || "No income recorded in this period"}
            </div>
          </div>
          <div className="summaries account-summaries">
            <div className="summary"><div className="value">{money(balanceOf("1100"))}</div><div className="label">Owed by tenants</div></div>
            <div className="summary"><div className="value">{money(report.depositsHeld)}</div><div className="label">Deposits received (to refund){num(report.depositsUnpaid) > 0 && ` · ${money(report.depositsUnpaid)} not paid yet`}</div></div>
            <div className="summary"><div className="value">{money(balanceOf("2200"))}</div><div className="label">Tenant credit (paid ahead)</div></div>
            <div className="summary">
              <div className="value">{money(balanceOf("1000") + balanceOf("1010") + balanceOf("1020"))}</div>
              <div className="label">Money received, net of refunds</div>
            </div>
          </div>

          <div className="heading"><h2>Trial balance</h2><p>Up to {to}. Tap an account to see its ledger.</p></div>
          <div className="table-card">
            <div className="tb-row tb-head"><span>Account</span><span>Debit</span><span>Credit</span></div>
            {trial.filter((row) => num(row.debit) || num(row.credit)).map((row) => (
              <button type="button" className="tb-row" key={textOf(row.code)}
                onClick={() => showContent(`${textOf(row.code)} ${textOf(row.name)}`,
                  <AccountLedgerView code={textOf(row.code)} from={from} to={to} />)}>
                <span>{textOf(row.code)} {textOf(row.name)}</span>
                <span data-label="Debit">{amount(row.debit)}</span>
                <span data-label="Credit">{amount(row.credit)}</span>
              </button>
            ))}
            {!trial.some((row) => num(row.debit) || num(row.credit)) && <div className="tb-row"><span>No entries yet</span></div>}
            <div className="tb-row tb-total">
              <span>Total {report.balanced ? "· balanced" : "· NOT BALANCED"}</span>
              <span data-label="Debit">{money(debits)}</span>
              <span data-label="Credit">{money(credits)}</span>
            </div>
          </div>

          <div className="heading" style={{ marginTop: 22 }}><h2>Journal</h2><p>Entries from {from} to {to}, newest first.</p></div>
          {!journal.length && <div className="empty">No entries in this period.</div>}
          {journal.map((entry) => (
            <div className="table-card journal" key={textOf(entry.id)}>
              <div className="journal-head">
                <span className="small">{textOf(entry.date)} · #{textOf(entry.id)}</span>
                <span>{textOf(entry.memo)}</span>
              </div>
              {records(entry, "lines").map((line, index) => (
                <div className={"tb-row" + (num(line.credit) ? " indent" : "")} key={index}>
                  <span>{textOf(line.account)} {textOf(line.name)}</span>
                  <span data-label="Debit">{amount(line.debit)}</span>
                  <span data-label="Credit">{amount(line.credit)}</span>
                </div>
              ))}
            </div>
          ))}
        </>
      )}
    </>
  );
}
