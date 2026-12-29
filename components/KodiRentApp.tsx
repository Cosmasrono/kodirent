"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  Banknote, Building, CalendarDays, ChevronRight, CircleAlert, ClipboardCheck, Clock, DoorOpen,
  Hammer, House, LayoutDashboard, Lock, LogOut, MonitorSmartphone, Plus, Receipt, ReceiptText,
  RefreshCw, Smartphone, Upload, User, UserPlus, Wrench, type LucideIcon,
  BookOpen, CircleUser, FileText, Megaphone, Wifi, ArrowUpRight, Mail, Search, ArrowRight,
} from "lucide-react";
import { WifiDetails } from "./WifiDetails";
import {
  api, byId, copyToClipboard, dateToday, friendly, money, num, pickFile, readCsv, records, textOf, type RowData,
} from "./client";
import { DialogHost, type Choices, type DialogRequest, type FieldSpec } from "./Dialogs";
import { AccountsPage, StatementView } from "./Accounts";

// ---- Small building blocks ---------------------------------------------------------------------

function Heading({ title, detail, level = 1 }: { title: string; detail?: string; level?: 1 | 2 }) {
  const Tag = level === 1 ? "h1" : "h2";
  return (
    <div className="heading">
      <Tag>{title}</Tag>
      {detail !== undefined && <p>{detail}</p>}
    </div>
  );
}

type Tone = "good" | "warn" | "bad" | "info" | "neutral";

/** A small coloured status label, e.g. Paid, Overdue, Resolved. */
function Badge({ text, tone }: { text: string; tone: Tone }) {
  return <span className={`badge ${tone}`}>{text}</span>;
}

const STATUS_TONE: Record<string, Tone> = {
  Submitted: "info", Assigned: "warn", "In Progress": "warn", Resolved: "good",
  Paid: "good", Pending: "warn", Submitting: "warn", "Needs Review": "bad", Failed: "bad",
  Approved: "good", Declined: "bad",
};

/** "2027-01-05" as "5 January 2027". */
const longDate = (value: unknown) => new Date(`${textOf(value)}T00:00:00Z`).toLocaleDateString("en-KE", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

/** The day in Kenya on which something was recorded. */
const kenyaDay = (timestamp: unknown) => new Date(textOf(timestamp)).toLocaleDateString("en-CA", { timeZone: "Africa/Nairobi" });

type Label = { text: string; tone: Tone };
const Badges = ({ labels }: { labels: Label[] }) => <span className="badges">{labels.map((label) => <Badge key={label.text} {...label} />)}</span>;

/**
 * What a current tenant has paid: the deposit and the rent each get a label, or one "Fully paid" when
 * nothing is left. `bills` may hold everyone's. Without any rent billed yet, only the deposit is judged.
 */
function paymentLabels(tenancy: RowData, bills: RowData[]): Label[] {
  const own = bills.filter((item) => item.lease_id === tenancy.id && item.kind !== "Deposit");
  const rent = own.filter((item) => item.kind === "Rent");
  const unpaid = (items: RowData[]) => items.some((item) => num(item.balance) > 0);
  const started = (items: RowData[]) => items.some((item) => num(item.balance) > 0 && num(item.paid) > 0);
  const labels: Label[] = [];
  const hasDeposit = num(tenancy.deposit) > 0, depositDue = num(tenancy.deposit_due) > 0;
  if (!depositDue && rent.length && !unpaid(own)) return [{ text: "Fully paid", tone: "good" }];
  if (hasDeposit) labels.push(!depositDue ? { text: "Deposit paid", tone: "good" }
    : num(tenancy.deposit_paid) > 0 ? { text: "Deposit part paid", tone: "warn" } : { text: "Deposit unpaid", tone: "bad" });
  if (rent.length) labels.push(!unpaid(rent) ? { text: "Rent paid", tone: "good" }
    : started(rent) ? { text: "Rent part paid", tone: "warn" } : { text: "Rent unpaid", tone: "bad" });
  else labels.push({ text: "No rent billed yet", tone: "neutral" });
  if (unpaid(own.filter((item) => item.kind !== "Rent"))) labels.push({ text: "Other bills unpaid", tone: "bad" });
  return labels;
}

type RoomState = "vacant" | "reserved" | "occupied";
const ROOM_BADGE: Record<RoomState, { text: string; tone: Tone }> = {
  vacant: { text: "Vacant", tone: "good" },
  reserved: { text: "Awaiting deposit", tone: "warn" },
  occupied: { text: "Occupied", tone: "info" },
};
/** A room with a tenant is only occupied once their deposit is paid in full. */
const roomState = (unit: RowData): RoomState => num(unit.occupied) === 1 ? "occupied" : num(unit.reserved) === 1 ? "reserved" : "vacant";
function countRooms(units: RowData[]) {
  const count = { vacant: 0, reserved: 0, occupied: 0 };
  for (const unit of units) count[roomState(unit)]++;
  return count;
}

function Tile({ title, subtitle, icon: Icon, onClick, badge }: {
  title: string; subtitle: string; icon: LucideIcon; onClick?: () => void; badge?: Label | Label[];
}) {
  const inner = (
    <>
      <span className="avatar">
        <Icon size={22} />
      </span>
      <span className="body">
        <span className="title" style={{ display: "block" }}>{title}</span>
        <span className="subtitle" style={{ display: "block" }}>{subtitle}</span>
        {Array.isArray(badge) && <Badges labels={badge} />}
      </span>
      {badge && !Array.isArray(badge) && <Badge {...badge} />}
      {onClick && <ChevronRight className="chevron" size={22} />}
    </>
  );
  return onClick ? (
    <button type="button" className="tile" onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div className="tile">{inner}</div>
  );
}

function Empty({ message }: { message: string }) {
  return <div className="empty">{message}</div>;
}

function Action({ label, icon: Icon, disabled, onClick }: { label: string; icon: LucideIcon; disabled: boolean; onClick: () => void }) {
  return (
    <button type="button" className="btn btn-action" disabled={disabled} onClick={onClick}>
      <Icon size={18} />
      {label}
    </button>
  );
}

function Summary({ label, value, icon: Icon }: { label: string; value: string; icon: LucideIcon }) {
  return (
    <div className="summary">
      <Icon size={20} />
      <div className="value">{value}</div>
      <div className="label">{label}</div>
    </div>
  );
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const REPAIRS = ["Plumbing", "Electrical", "Water", "Wi-Fi and internet", "Doors and locks", "Access"];
const CONCERNS = ["Noise", "Security", "Cleanliness", "Neighbour", "Billing", "Lease", "Other"];

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? "st" : n % 10 === 2 && n !== 12 ? "nd" : n % 10 === 3 && n !== 13 ? "rd" : "th"}`;

const monthName = (period: string) =>
  new Date(period + "-01T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

/** "Deposit", or the month and type of any other bill: "December 2026 rent". */
const billName = (item: RowData) => item.kind === "Deposit" ? "Deposit" : `${monthName(textOf(item.period))} ${textOf(item.kind).toLowerCase()}`;
/** A tenancy's unpaid bills by name, the deposit first and then the oldest: "Deposit KSh 8,000 · December 2026 rent KSh 5,000". */
function unpaidText(bills: RowData[], leaseId: unknown, separator = " · ") {
  return bills.filter((item) => item.lease_id === leaseId && num(item.balance) > 0)
    .sort((a, b) => Number(b.kind === "Deposit") - Number(a.kind === "Deposit") || textOf(a.due).localeCompare(textOf(b.due)))
    .map((item) => `${billName(item)} ${money(item.balance)}`).join(separator);
}

const ROOM_TYPES: Choices = ["Single room", "Bedsitter", "One bedroom", "Two bedroom", "Three bedroom", "Shop", "Other"]
  .map((type) => [type, type]);

/** "Bedsitter · KSh 6,500/month", or what is known about the room. */
function roomSummary(unit: RowData): string {
  const kind = textOf(unit.kind) || "Room";
  return unit.rent == null ? `${kind} · Rent not set` : `${kind} · ${money(unit.rent)}/month`;
}

// ---- The app -----------------------------------------------------------------------------------

/** What happened to a tenant's activation email, as a sentence for the administrator. */
function activationNote(outcome: unknown): string {
  switch (outcome) {
    case "sent": return " Activation code emailed to the tenant.";
    case "not-configured": return " Email is not set up, so no activation code was sent. They can use Create account once it is.";
    case "limited": return " Too many activation emails for this tenant; try again in an hour.";
    case "failed": return " The activation email could not be sent. Try Resend activation email from the room.";
    default: return "";
  }
}

export default function KodiRentApp() {
  const [user, setUser] = useState<RowData | null>(null);
  const [checked, setChecked] = useState(false);
  const [data, setData] = useState<RowData>({});
  const [page, setPage] = useState("home");
  const [propertySearch, setPropertySearch] = useState("");
  const [roomFilter, setRoomFilter] = useState<"all" | RoomState>("all");
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [dashboardReady, setDashboardReady] = useState(false);
  const [dataLoading, setDataLoading] = useState(false);
  const [rentMonth, setRentMonth] = useState(() => dateToday().slice(0, 7));
  // Bumped after each data refresh so the Accounts page reloads its reports.
  const [refreshKey, setRefreshKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const [dialogKey, setDialogKey] = useState(0);
  const [toast, setToast] = useState<string | null>(null);

  // Sign-in form.
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  // Set once a code has been emailed; the code only works together with it.
  const [challenge, setChallenge] = useState("");
  const [password, setPassword] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [staff, setStaff] = useState(false);
  // Administrator access can only be ticked for one of the administrators' emails.
  const [adminEmail, setAdminEmail] = useState(false);
  useEffect(() => {
    const typed = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(typed)) {
      setAdminEmail(false);
      setStaff(false);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      api("/auth/admin-email", { email: typed })
        .then((result) => {
          if (!current) return;
          setAdminEmail(result.admin === true);
          if (result.admin !== true) { setStaff(false); setAdminPassword(""); }
        })
        .catch(() => undefined);
    }, 400);
    return () => { current = false; clearTimeout(timer); };
  }, [email]);
  const [mode, setMode] = useState<"signin" | "create" | "forgot">("signin");
  // Opened from the activation link in a new tenant's invitation email.
  const [activating, setActivating] = useState(false);
  const registering = mode !== "signin";
  const askingEmail = registering && !challenge;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [invalidField, setInvalidField] = useState<string | null>(null);

  // Long-running flows read the latest data after awaiting a dialog.
  const dataRef = useRef(data);
  dataRef.current = data;
  const busyRef = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const role = textOf(user?.role);
  const admin = role === "admin";
  const tenant = role === "tenant";
  const rows = (key: string) => records(dataRef.current, key);

  const showToast = useCallback((message: string) => {
    clearTimeout(toastTimer.current);
    setToast(message);
    toastTimer.current = setTimeout(() => setToast(null), 4500);
  }, []);

  const refresh = useCallback(async (loading?: Promise<RowData>) => {
    setDataLoading(true);
    setDashboardError(null);
    try {
      setData(await (loading ?? api("/dashboard")));
      setDashboardReady(true);
      setRefreshKey((key) => key + 1);
    } catch (failure) {
      setDashboardError(friendly(failure));
      throw failure;
    } finally {
      setDataLoading(false);
    }
  }, []);

  // Resume a session kept in the cookie.
  useEffect(() => {
    // Both are asked for at once, so the information is already on its way while the session is checked.
    const loading = api("/dashboard");
    loading.catch(() => undefined);
    api("/session")
      .then(async (result) => {
        setUser(result.user as RowData);
        await refresh(loading).catch(() => undefined);
      })
      .catch(() => undefined)
      .finally(() => setChecked(true));
  }, [refresh]);

  // An activation link ("…/?activate=…") opens the code-and-password step for that email.
  useEffect(() => {
    const target = new URLSearchParams(window.location.search).get("activate");
    if (!target) return;
    window.history.replaceState(null, "", "/");
    api("/auth/activation", { challenge: target })
      .then((result) => {
        setMode("create");
        setEmail(textOf(result.email));
        setChallenge(target);
        setCode("");
        setActivating(true);
      })
      .catch((failure) => {
        setMode("create");
        setError(friendly(failure));
      });
  }, []);

  // A pay link from a bill message ("…/?pay=12") opens that bill's payment once signed in.
  const [payTarget, setPayTarget] = useState<string | null>(null);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("pay");
    if (id && /^\d+$/.test(id)) setPayTarget(id);
  }, []);
  useEffect(() => {
    if (!payTarget || !user || user.role !== "tenant") return;
    const target = records(data, "bills").find((item) => textOf(item.id) === payTarget);
    if (!target) return;
    setPayTarget(null);
    window.history.replaceState(null, "", "/");
    if (num(target.balance) > 0) void pay(target);
    else showToast("That bill is already paid.");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [payTarget, user, data]);

  // Right after a tenant signs in, offer to pay what they owe.
  const [offerPayment, setOfferPayment] = useState(false);
  useEffect(() => {
    if (!offerPayment || !user || !dashboardReady) return;
    setOfferPayment(false);
    if (user.role !== "tenant" || payTarget || data.online_payments !== true) return;
    const active = records(data, "leases").find((item) => item.end_date == null);
    if (active && num(active.owed) + num(active.deposit_due) > 0) void promptPayment(active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offerPayment, user, dashboardReady, data]);

  async function execute(work: () => Promise<string>, reload = true) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const message = await work();
      if (reload) {
        try {
          await refresh();
        } catch {
          showToast(`${message} Refresh to see the latest data.`);
          return;
        }
      }
      if (message) showToast(message);
    } catch (failure) {
      showToast(friendly(failure));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function ask<T>(make: (resolve: (value: T) => void) => DialogRequest): Promise<T> {
    return new Promise<T>((resolve) => {
      setDialogKey((key) => key + 1);
      setDialog(
        make((value) => {
          setDialog(null);
          resolve(value);
        }),
      );
    });
  }

  const form = (title: string, fields: FieldSpec[], photo = false) =>
    ask<RowData | null>((resolve) => ({ kind: "form", title, fields, photo, resolve }));
  const choose = (title: string, body: string, choices: Choices) =>
    ask<string | null>((resolve) => ({ kind: "choice", title, body, choices, resolve }));
  const showContent = (title: string, content: React.ReactNode) =>
    ask<null>((resolve) => ({ kind: "content", title, content, resolve }));

  async function create(
    path: string,
    title: string,
    fields: FieldSpec[],
    { fixed = {}, photo = false, message = "Saved." }: { fixed?: RowData; photo?: boolean; message?: string } = {},
  ) {
    const body = await form(title, fields, photo);
    if (!body) return;
    await execute(async () => {
      await api(path, { ...body, ...fixed });
      return message;
    });
  }

  const unitOf = (leaseId: unknown) => {
    const item = byId(rows("leases"), leaseId);
    return item ? `${textOf(item.property)} · Room ${textOf(item.room)}` : "Unmatched";
  };

  async function copyText(value: string) {
    await copyToClipboard(value);
    showToast("Copied.");
  }

  // ---- Sign in -------------------------------------------------------------------------------

  async function requestCode() {
    const result = await api("/auth/code", { email: email.trim() });
    setChallenge(textOf(result.challenge));
    setCode("");
  }

  async function resendCode() {
    if (loading) return;
    setLoading(true);
    setError(null);
    try {
      await requestCode();
      showToast("New code sent. Use the newest email.");
    } catch (failure) {
      setError(friendly(failure));
    } finally {
      setLoading(false);
    }
  }

  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    if (loading) return;
    let problem: string | null = null;
    let field = "email";
    if (email.trim().length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) problem = "Enter a valid email address.";
    else if (askingEmail) problem = null;
    else if (registering && !/^\d{6}$/.test(code)) { problem = "Enter the 6-digit code from your email."; field = "code"; }
    else if (!password) { problem = "Enter your password."; field = "password"; }
    else if (registering && password.length < 8) { problem = "Use at least 8 characters for your password."; field = "password"; }
    else if (staff && !adminPassword.trim()) { problem = "Enter your administrator password."; field = "admin-password"; }
    if (problem) {
      setError(problem);
      setInvalidField(field);
      document.getElementById(field)?.focus();
      return;
    }
    setLoading(true);
    setError(null);
    setInvalidField(null);
    try {
      if (askingEmail) {
        await requestCode();
        return;
      }
      const result = await api(registering ? "/auth/register" : "/auth/login", {
        email: email.trim(),
        ...(registering ? { challenge, code } : {}),
        password,
        admin_password: adminPassword,
      });
      setUser(result.user as RowData);
      switchMode("signin");
      setEmail("");
      setPage("home");
      await refresh().catch(() => undefined);
      setOfferPayment(true);
    } catch (failure) {
      setError(friendly(failure));
    } finally {
      setLoading(false);
    }
  }

  function switchMode(next: "signin" | "create" | "forgot") {
    setMode(next);
    setActivating(false);
    setChallenge("");
    setCode("");
    setPassword("");
    setAdminPassword("");
    setShowPassword(false);
    setInvalidField(null);
    setError(null);
  }

  // ---- Flows ported from the Flutter app -----------------------------------------------------

  async function rentRun() {
    const input = await form("Generate monthly rent", [
      { key: "month", label: "Billing month (YYYY-MM)", initial: dateToday().slice(0, 7) },
    ]);
    if (!input) return;
    await execute(async () => {
      const result = await api("/rent-run", input);
      return `${textOf(result.count)} rent bills created.`;
    });
  }

  /** Adds a numbered range of rooms with one type and rent, e.g. 1–9 single rooms at KSh 4,000. */
  async function addRooms(propertyId?: unknown) {
    const properties = rows("properties");
    const values = await form("Add rooms", [
      {
        key: "property_id", label: "Property", numeric: true,
        initial: textOf(propertyId ?? (properties.length === 1 ? properties[0].id : "")),
        choices: properties.map((p) => [textOf(p.id), textOf(p.name)]) as Choices,
      },
      { key: "kind", label: "Room type", choices: ROOM_TYPES },
      { key: "first", label: "First room number", numeric: true, initial: "1" },
      { key: "last", label: "Last room number (leave blank for one room)", numeric: true, optional: true },
      { key: "rent", label: "Monthly rent per room (KSh)", numeric: true },
      { key: "prefix", label: "Label before the number, e.g. A for A1 (optional)", optional: true },
    ]);
    if (!values) return;
    await execute(async () => {
      const result = await api("/units/bulk", { ...values, last: values.last ?? values.first });
      const created = num(result.created);
      const existing = num(result.existing);
      return `${plural(created, "room", "rooms")} added to ${textOf(result.property)}` +
        (existing ? `. ${plural(existing, "room", "rooms")} already existed and ${existing === 1 ? "was" : "were"} left as they were.` : ".");
    });
  }

  async function addProperty() {
    const owners = rows("staff").filter((person) => person.role === "owner");
    const values = await form("Add property", [
      { key: "name", label: "Property name, e.g. Tsavo Estate" },
      ...(owners.length
        ? [{ key: "owner", label: "Property owner (optional)", optional: true, numeric: true,
             choices: owners.map((p) => [textOf(p.id), textOf(p.name)]) as Choices }]
        : []),
    ]);
    if (!values) return;
    let propertyId: unknown = null;
    await execute(async () => {
      propertyId = (await api("/properties", values)).id;
      return "";
    });
    if (propertyId !== null) {
      showToast(`${textOf(values.name)} added. Now add its rooms.`);
      await addRooms(propertyId);
    }
  }

  async function editRoom(unit: RowData) {
    const values = await form(`Room ${textOf(unit.label)} · ${textOf(unit.property)}`, [
      { key: "kind", label: "Room type", initial: textOf(unit.kind), choices: ROOM_TYPES, optional: true },
      { key: "rent", label: "Usual monthly rent (KSh)", numeric: true, initial: textOf(unit.rent), optional: true },
    ]);
    if (!values) return;
    await execute(async () => {
      await api(`/units/${textOf(unit.id)}`, values);
      return "Room updated. Current tenants keep their agreed rent.";
    });
  }

  async function openUnit(unit: RowData) {
    const active = rows("leases").find((item) => item.unit_id === unit.id && item.end_date == null);
    if (!active) {
      const action = await choose(
        `Room ${textOf(unit.label)} · ${textOf(unit.property)}`,
        `${roomSummary(unit)}\nVacant`,
        [["tenant", "Add tenant"], ["edit", "Edit room type and rent"]],
      );
      if (action === "edit") await editRoom(unit);
      if (action !== "tenant") return;
      const rent = unit.rent == null ? "" : textOf(unit.rent);
      const values = await form(`Add tenant · Room ${textOf(unit.label)}`, [
        { key: "name", label: "Full name" },
        { key: "phone", label: "Mobile number" },
        { key: "email", label: "Email, to sign in to the app", email: true, optional: true },
        { key: "start_date", label: "Move-in date (YYYY-MM-DD)", initial: dateToday() },
        { key: "rent", label: "Monthly rent (KSh)", numeric: true, initial: rent },
        // A deposit of one month's rent is common; change it if yours differs.
        { key: "deposit", label: "Deposit (KSh)", numeric: true, initial: rent || "0" },
        { key: "due_day", label: "Monthly due day (1–28)", numeric: true, initial: "5" },
        {
          key: "access",
          label: "Tenant access",
          initial: "app",
          choices: [
            ["app", "KodiRent app + SMS"],
            ["sms", "Basic phone · SMS"],
          ],
        },
      ]);
      if (!values) return;
      await execute(async () => {
        const item = await api("/leases", { ...values, unit_id: unit.id, sms_only: values.access === "sms" });
        const rentNote = item.first_rent ? ` ${monthName(textOf(item.first_rent))} rent of ${money(item.rent)} is also billed.` : "";
        const added = num(values.deposit) > 0 ? `Tenant added. The room is held for them until the ${money(values.deposit)} deposit is paid.` : "Tenancy activated.";
        return `${added}${rentNote} Account ${textOf(item.ref)}.${activationNote(item.activation)}`;
      });
      return;
    }
    const activated = num(active.activated) === 1;
    const choice = await choose(
      `Room ${textOf(active.room)} · ${textOf(active.tenant)}`,
      (num(active.deposit_due) ? "Awaiting deposit: not occupied until it is paid in full\n" : "") +
        `Payment status: ${paymentLabels(active, rows("bills")).map((label) => label.text).join(" · ")}\n` +
        `${textOf(active.phone)}\n${textOf(active.email) || "No email yet, so they can't use the app"}\nRent ${money(active.rent)} · Due day ${textOf(active.due_day)}\n` +
        `PayBill account ${textOf(active.ref)}\n` +
        `Rent and bills: ${num(active.owed) ? `owes ${money(active.owed)} · ${unpaidText(rows("bills").filter((item) => item.kind !== "Deposit"), active.id)}` : num(active.credit) ? `credit ${money(active.credit)}` : num(active.rent_billed) ? "fully paid" : "no rent billed yet"}\n` +
        (active.next_rent ? `Next rent: ${money(active.rent)} due ${longDate(active.next_rent)}\n` : "") +
        `Deposit held (refundable): ${money(active.deposit_paid)}` +
        (num(active.deposit_due) ? ` · ${money(active.deposit_due)} not yet paid` : "") + "\n" +
        (active.notice_move_out ? `Moving out ${textOf(active.notice_move_out)} (notice given ${textOf(active.notice_given_on)})\n` : "") +
        `${num(active.sms_only) === 1 ? "SMS billing" : "App invitation"} · ${activated ? "App account created" : "Awaiting app account"}`,
      [
        ["record", "Record a payment received"],
        ["statement", "Statement"],
        ["bill", "Add bill"],
        ["next-month", "Simulate next month"],
        ["invite", "Resend SMS"],
        ...(!activated && active.email && num(active.sms_only) !== 1 ? ([["activation", "Resend activation email"]] as Choices) : []),
        ["email", active.email ? "Change tenant email" : "Add tenant email"],
        ...(!activated ? ([["phone", "Correct tenant phone number"]] as Choices) : []),
        ...(activated ? ([["reset-password", "Reset app password"]] as Choices) : []),
        ...(textOf(dataRef.current.paybill) ? ([["copy", "Copy payment instructions"]] as Choices) : []),
        active.notice_move_out ? ["withdraw", "Withdraw move-out notice"] : ["notice", "Record move-out notice"],
        ["room", "Edit room type and rent"],
        ["end", "End tenancy"],
      ],
    );
    if (!choice) return;
    if (choice === "notice") {
      await moveOutNotice(active);
    } else if (choice === "withdraw") {
      await withdrawNotice(active);
    } else if (choice === "record") {
      await recordPayment(active);
    } else if (choice === "statement") {
      await showContent(`Statement · ${textOf(active.tenant)}`, <StatementView leaseId={active.id} />);
    } else if (choice === "end") {
      await endTenancy(active);
    } else if (choice === "room") {
      await editRoom(unit);
    } else if (choice === "email") {
      const values = await form(activated ? "Change email (they must sign up again)" : "Tenant email",
        [{ key: "email", label: "Email address", email: true, initial: textOf(active.email) }]);
      if (!values) return;
      await execute(async () => {
        const result = await api(`/leases/${textOf(active.id)}/email`, values);
        return `Email saved.${activationNote(result.activation) || " They can create their account with it."}`;
      });
    } else if (choice === "activation") {
      await execute(async () => {
        const result = await api(`/leases/${textOf(active.id)}/activation`, {});
        return activationNote(result.activation).trim() || "Nothing to send: this tenant has no email or already has an account.";
      });
    } else if (choice === "phone") {
      await create(`/leases/${textOf(active.id)}/phone`, "Correct tenant phone number",
        [{ key: "phone", label: "Verified mobile number", initial: textOf(active.phone) }],
        { message: "Phone number updated." });
    } else if (choice === "bill") {
      await create("/bills", "Create bill", [
        { key: "kind", label: "Bill type", choices: [["Rent", "Rent"], ["Water", "Water"], ["Service Charge", "Service charge"], ["Other", "Other"]] },
        { key: "amount", label: "Amount (KSh)", numeric: true },
        { key: "due", label: "Due date (YYYY-MM-DD)", initial: dateToday() },
      ], { fixed: { lease_id: active.id }, message: "Bill created." });
    } else if (choice === "next-month") {
      if ((await choose("Simulate next month?",
        `This adds a real rent bill of ${money(active.rent)} for ${textOf(active.tenant)}'s next unbilled month. It stays in their account and the ledger, and that month won't be billed again.`,
        [["confirm", "Add the bill"]])) !== "confirm") return;
      await execute(async () => {
        const result = await api(`/leases/${textOf(active.id)}/next-month`, {});
        return `Rent ${textOf(result.period)} billed: Dr 1100 ${money(result.amount)}, Cr 4000 ${money(result.amount)}.`;
      });
    } else if (choice === "copy") {
      await copyText(`M-Pesa PayBill ${textOf(dataRef.current.paybill)}, Account ${textOf(active.ref)}`);
    } else {
      if (choice === "reset-password" && (await choose("Reset app password?",
        `${textOf(active.tenant)} will be signed out and must create their account again with a new password.`,
        [["confirm", "Reset password"]])) !== "confirm") return;
      await execute(async () => {
        await api(`/leases/${textOf(active.id)}/${choice}`, {});
        return choice === "reset-password" ? "Password reset. The tenant can now create a new one." : "SMS queued.";
      });
    }
  }

  async function billingSettings() {
    const current = (dataRef.current.settings ?? {}) as RowData;
    const values = await form("Automatic rent billing", [
      { key: "auto_billing", label: "Bill rent automatically every month", initial: current.auto_billing === false ? "off" : "on",
        choices: [["on", "On"], ["off", "Off"]] },
      { key: "billing_day", label: "Day of the month to send bills (1–28)", numeric: true, initial: textOf(current.billing_day || 5) },
    ]);
    if (!values) return;
    await execute(async () => {
      await api("/settings", values);
      return values.auto_billing === "on"
        ? `Rent will be billed automatically on the ${ordinal(num(values.billing_day))} of each month.`
        : "Automatic billing is off.";
    });
  }

  /** Records that a tenant is leaving. Their rent stops after the move-out date. */
  async function moveOutNotice(tenancy: RowData) {
    const earliest = (() => {
      const [y, m, d] = dateToday().split("-").map(Number);
      const target = new Date(Date.UTC(y, m, 1));
      const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
      target.setUTCDate(Math.min(d, last));
      return target.toISOString().slice(0, 10);
    })();
    const values = await form(admin ? `Move-out notice · ${textOf(tenancy.tenant)}` : "Give notice to move out", [
      { key: "move_out", label: `Move-out date (YYYY-MM-DD)${admin ? "" : `, ${earliest} or later`}`, initial: earliest },
    ]);
    if (!values) return;
    await execute(async () => {
      const result = await api(`/leases/${textOf(tenancy.id)}/notice`, values);
      return admin
        ? `Notice recorded: leaving ${textOf(result.move_out)}. Rent due after that date won't be billed.`
        : `Notice sent: you're moving out on ${textOf(result.move_out)}. Your property manager has been told.`;
    });
  }

  async function withdrawNotice(tenancy: RowData) {
    if ((await choose("Withdraw notice?", `Move-out on ${textOf(tenancy.notice_move_out)} will be cancelled and rent billing continues as normal.`,
      [["confirm", "Withdraw notice"]])) !== "confirm") return;
    await execute(async () => {
      await api(`/leases/${textOf(tenancy.id)}/notice/withdraw`, {});
      return "Notice withdrawn.";
    });
  }

  /** Money received outside the app: cash, bank, or an M-Pesa receipt shown to you. */
  async function recordPayment(tenancy: RowData) {
    const values = await form(`Record payment · ${textOf(tenancy.tenant)}`, [
      { key: "method", label: "Paid by", initial: "M-Pesa", choices: [["M-Pesa", "M-Pesa"], ["Cash", "Cash"], ["Bank", "Bank"]] },
      { key: "amount", label: "Amount received (KSh)", numeric: true,
        initial: num(tenancy.owed) + num(tenancy.deposit_due) ? String(num(tenancy.owed) + num(tenancy.deposit_due)) : "" },
      { key: "reference", label: "M-Pesa receipt code, or cash/bank reference", optional: true },
      { key: "date", label: "Date received (YYYY-MM-DD)", initial: dateToday() },
    ]);
    if (!values) return;
    // Money already received can't be refused here, but the administrator should know what it leaves unpaid.
    const depositDue = num(tenancy.deposit_due);
    if (num(values.amount) > 0 && num(values.amount) < depositDue && (await choose("Less than the deposit",
      `${money(values.amount)} doesn't cover the ${money(depositDue)} deposit still unpaid. The room stays "Awaiting deposit" until the rest is paid.`,
      [["confirm", "Record it anyway"]])) !== "confirm") return;
    await execute(async () => {
      const result = await api(`/leases/${textOf(tenancy.id)}/payments`, values);
      return `Payment recorded: ${money(result.applied)} paid bills` +
        (num(result.credit) ? `, ${money(result.credit)} kept as credit for the next bill.` : ".");
    });
  }

  /** Ends a tenancy and settles the deposit: damage first, then unpaid bills, then refund. */
  async function endTenancy(tenancy: RowData) {
    const deposit = num(tenancy.deposit_paid);
    const go = await choose(
      `End tenancy · Room ${textOf(tenancy.room)}`,
      `${textOf(tenancy.tenant)}\nDeposit paid: ${money(deposit)}\nUnpaid bills: ${money(tenancy.owed)}\n` +
        `Credit (paid ahead): ${money(tenancy.credit)}\n\n` +
        "Any damage deductions are kept from the deposit. The rest of the deposit pays unpaid bills, " +
        "and what remains, plus any credit, is refunded. The room becomes vacant.",
      [["continue", "Continue"]],
    );
    if (go !== "continue") return;
    const values = await form("Deposit settlement", [
      { key: "damage", label: `Damage deductions (KSh, up to ${money(deposit)})`, numeric: true, initial: "0" },
      { key: "method", label: "Refund paid by", initial: "M-Pesa", choices: [["M-Pesa", "M-Pesa"], ["Cash", "Cash"], ["Bank", "Bank"]] },
    ]);
    if (!values) return;
    await execute(async () => {
      const result = await api(`/leases/${textOf(tenancy.id)}/end`, values);
      return `Tenancy ended. Refund ${money(result.refund)} by ${textOf(result.method)}` +
        (num(result.damage) ? `, ${money(result.damage)} kept for damage` : "") +
        (num(result.applied) ? `, ${money(result.applied)} used for unpaid bills` : "") +
        (num(result.owed) ? `. Still owed: ${money(result.owed)}.` : ".");
    });
  }

  /** What a payment paid for: "Deposit 2026-11 KSh 6,500 · Rent 2026-11 KSh 6,500". */
  function allocationText(where: (allocation: RowData) => boolean): string {
    const parts = rows("allocations").filter(where).map((allocation) => {
      if (allocation.kind === "refund") return `Refunded ${money(allocation.amount)}`;
      const label = allocation.bill_kind ? `${textOf(allocation.bill_kind)} ${textOf(allocation.period)}` : "Bill";
      const how = allocation.kind === "credit" ? " (from credit)" : allocation.kind === "deposit" ? " (from deposit)"
        : allocation.kind === "waive" ? " (cancelled at move-out)" : "";
      return `${label}${how}: ${money(allocation.amount)}`;
    });
    return parts.join("\n");
  }

  async function billDetails(item: RowData) {
    let detail =
      `${unitOf(item.lease_id)}\nDue ${textOf(item.due)}\n\n` +
      `Charge: ${money(item.amount)}\nPaid: ${money(item.paid)}\nBalance: ${money(item.balance)}`;
    const paidBy = rows("allocations").filter((a) => a.bill_id === item.id).map((a) => {
      const payment = byId(rows("payments"), a.payment_id);
      const how = a.kind === "deposit" ? "from deposit" : a.kind === "waive" ? "cancelled at move-out"
        : `${a.kind === "credit" ? "credit from " : ""}${textOf(payment?.receipt) || textOf(payment?.source) || "payment"}`;
      return `${money(a.amount)} · ${how}`;
    });
    if (paidBy.length) detail += `\n\nPaid by:\n${paidBy.join("\n")}`;
    const result = await choose(`${textOf(item.kind)} bill #${textOf(item.id)}`, detail, [
      ...(tenant && num(item.balance) > 0 ? ([["pay", "Pay with M-Pesa"]] as Choices) : []),
      ...(tenant ? ([["request", "Report a billing or payment problem"]] as Choices) : []),
      ["copy", "Copy statement"],
    ]);
    if (result === "pay") await pay(item);
    if (result === "copy") await copyText(detail);
    const tenancy = byId(rows("leases"), item.lease_id);
    if (result === "request" && tenancy) await newTicket(tenancy, item);
  }

  /** Pays towards one bill (from a bill or its message). */
  async function pay(item: RowData) {
    const tenancy = byId(rows("leases"), item.lease_id);
    if (tenancy) await promptPayment(tenancy, item);
  }

  /**
   * Asks for an amount and sends the M-Pesa prompt. Without a bill it pays the account: the deposit
   * first, then the oldest bills, and anything extra becomes credit. An unpaid deposit is the minimum.
   */
  async function promptPayment(tenancy: RowData, item?: RowData) {
    if (dataRef.current.online_payments === false) {
      await choose("Paying in the app isn't switched on yet", "Ask your property manager how to pay. Once they record your payment, it shows here.", []);
      return;
    }
    const depositDue = num(tenancy.deposit_due);
    const suggested = item ? num(item.balance) : num(tenancy.owed);
    let title = item ? `Pay ${textOf(item.kind)} ${textOf(item.period)}` : "Pay with M-Pesa";
    let fixed = 0;
    if (depositDue > 0) {
      const full = depositDue + num(tenancy.owed);
      const parts = unpaidText(rows("bills"), tenancy.id, " + ");
      const pick = await choose("How much would you like to pay?",
        `Your deposit is paid first and secures the room. Anything left over goes to your rent.${full > depositDue ? `\n\nFull amount: ${parts}.` : ""}`,
        [
          ["deposit", `Deposit only · ${money(depositDue)}`],
          ...(full > depositDue ? ([["full", `Full amount · ${money(full)}`]] as Choices) : []),
          ["other", `Another amount · ${money(depositDue)} or more`],
        ]);
      if (!pick) return;
      if (pick !== "other") {
        fixed = pick === "full" ? full : depositDue;
        title = `Pay ${pick === "full" ? "full amount" : "deposit"} · ${money(fixed)}`;
      }
    }
    const entered = await form(title, [
      ...(fixed ? [] : [{ key: "amount", numeric: true, initial: !depositDue && suggested > 0 ? String(suggested) : "",
        label: depositDue > 0 ? `Amount (KSh) · ${money(depositDue)} or more` : "Amount (KSh) · any amount; extra is kept as credit" }]),
      { key: "phone", label: "M-Pesa phone number", initial: textOf(tenancy.phone) },
    ]);
    if (!entered) return;
    const input = fixed ? { ...entered, amount: fixed } : entered;
    if (num(input.amount) < Math.max(depositDue, 1)) {
      showToast(depositDue > 0 ? `Pay at least ${money(depositDue)}: your deposit must be paid in full first.` : "Enter an amount.");
      return;
    }
    let refused = "";
    await execute(async () => {
      const result = await api(item ? `/bills/${textOf(item.id)}/pay` : `/leases/${textOf(tenancy.id)}/pay`, input);
      if (result.status === "Failed") {
        refused = textOf(result.failure) || "No reason was given.";
        return "";
      }
      if (result.status === "Submitting") return "We couldn't confirm the request reached M-Pesa. Wait 3 minutes before trying again.";
      showToast(dataRef.current.demo === true ? "Demo payment started." : "Check your phone and enter your M-Pesa PIN.");
      return watchPayment(result);
    });
    // Stays open until closed, so there is time to read the reason.
    if (refused) await choose("Payment not sent", `You haven't been charged.\n\nReason: ${refused}\n\nTry again later or tell your property manager.`, []);
  }

  /** Checks a started payment every few seconds until M-Pesa confirms or rejects it. */
  async function watchPayment(payment: RowData): Promise<string> {
    for (let attempt = 0; attempt < 18; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      const result = await api(`/payments/${textOf(payment.id)}/refresh`, {}).catch(() => null);
      if (result?.status === "Paid") return `Payment of ${money(result.amount)} received. Receipt ${textOf(result.receipt)}.`;
      if (result?.status === "Failed") return `The payment was cancelled or failed.${result.failure ? ` Reason: ${textOf(result.failure)}.` : ""} You can try again.`;
    }
    return "Still waiting for M-Pesa. Your payment will show here once it's confirmed.";
  }

  /** Why a payment failed. */
  function failureText(item: RowData): string {
    const reason = textOf(item.failure);
    if (item.source === "PayHero" && !item.gateway_ref) {
      return `PayHero refused this, so no prompt was sent. ${reason ? `Reason: ${reason}` : "The reason wasn't saved."}`;
    }
    return reason ? `Reason: ${reason}` : "It may have been cancelled, the PIN may have been wrong, or time ran out.";
  }

  async function paymentDetails(item: RowData) {
    const used = allocationText((a) => a.payment_id === item.id);
    const spent = rows("allocations").filter((a) => a.payment_id === item.id).reduce((sum, a) => sum + num(a.amount), 0);
    const detail =
      `${unitOf(item.lease_id)}\n${money(item.amount)}\n` +
      `Status: ${textOf(item.status)}\nSource: ${textOf(item.source)}\n` +
      `Account: ${textOf(item.account_ref) || "—"}\nReceipt: ${textOf(item.receipt) || "Awaiting confirmation"}` +
      (item.status === "Failed" ? `\n\n${failureText(item)}` : "") +
      (used ? `\n\nPaid for:\n${used}` : "") +
      (item.status === "Paid" && num(item.amount) > spent ? `\nKept as credit: ${money(num(item.amount) - spent)}` : "");
    const selected = await choose(`Payment #${textOf(item.id)}`, detail, [
      ...(item.status === "Pending" ? ([["refresh", "Refresh payment status"]] as Choices) : []),
      ...(admin && item.status === "Needs Review" ? ([["assign", "Match to a tenant"]] as Choices) : []),
      ...(item.status === "Paid" ? ([["copy", "Copy receipt"]] as Choices) : []),
    ]);
    if (selected === "copy") await copyText(detail);
    if (selected === "refresh") {
      await execute(async () => {
        const result = await api(`/payments/${textOf(item.id)}/refresh`, {});
        return `Payment status: ${textOf(result.status)}`;
      });
    }
    if (selected === "assign") {
      const choices: Choices = rows("leases").map((tenancy) => [
        textOf(tenancy.id),
        `${unitOf(tenancy.id)} · ${textOf(tenancy.tenant)}${tenancy.end_date ? " (moved out)" : ""} · owes ${money(tenancy.owed)}` +
          (num(tenancy.deposit_due) ? ` · deposit unpaid ${money(tenancy.deposit_due)}` : ""),
      ]);
      if (!choices.length) {
        showToast("Add a tenant first.");
        return;
      }
      await create(`/payments/${textOf(item.id)}/assign`, "Match verified payment",
        [{ key: "lease_id", label: "Tenant it came from", numeric: true, choices }],
        { message: "Payment matched. It pays the oldest bills first; any extra is kept as credit." });
    }
  }

  async function importStatement() {
    const go = await choose(
      "Import verified PayBill statement",
      "Use a CSV from your verified statement with the columns receipt, account_reference, amount. " +
        "Payments matching an outstanding bill can be posted immediately.",
      [["file", "Choose CSV"]],
    );
    if (go !== "file") return;
    const file = await pickFile(".csv,text/csv");
    if (!file) return;
    await execute(async () => {
      const csv = await readCsv(file);
      const result = await api("/paybill/import", { csv });
      return `${textOf(result.posted)} posted, ${textOf(result.review)} for review, ${textOf(result.duplicates)} duplicates.`;
    });
  }

  async function startRequest() {
    const active = rows("leases").filter((item) => item.end_date == null);
    if (!active.length) {
      showToast("There is no active tenancy.");
      return;
    }
    if (tenant) {
      await newTicket(active[0]);
      return;
    }
    const selection = await form("Choose tenancy", [
      {
        key: "lease_id",
        label: "Room",
        numeric: true,
        choices: active.map((item) => [textOf(item.id), `${unitOf(item.id)} · ${textOf(item.tenant)}`]),
      },
    ]);
    if (!selection) return;
    const tenancy = byId(active, selection.lease_id);
    if (tenancy) await newTicket(tenancy);
  }

  /** A repair ("the sink is leaking") or a concern ("noise after midnight"). Both go to the Requests list. */
  async function newTicket(tenancy: RowData, bill?: RowData, kind: "repair" | "concern" | "any" = "any") {
    const categories = kind === "repair" ? REPAIRS : kind === "concern" ? CONCERNS : [...REPAIRS, ...CONCERNS];
    await create(
      "/tickets",
      kind === "repair" ? "Report a repair" : kind === "concern" ? "Raise a concern" : "New request",
      [
        ...(bill
          ? []
          : [{ key: "category", label: kind === "concern" ? "What is it about?" : "What needs fixing?", choices: categories.map((c) => [c, c]) as Choices }]),
        {
          key: "description",
          label: kind === "concern" ? "Tell us what happened (when, where, who)" : "Describe the problem",
          multiline: true,
        },
      ],
      {
        photo: true,
        fixed: { lease_id: tenancy.id, ...(bill ? { bill_id: bill.id, category: "Billing" } : {}) },
        message: kind === "concern"
          ? "Concern sent. Your property manager will follow up; track it under Requests."
          : "Request submitted. Track it under Requests.",
      },
    );
  }

  /** The tenant's Wi-Fi: shows the password if allowed, otherwise requests it. */
  async function tenantWifi(tenancy: RowData) {
    const wifi = (dataRef.current.wifi ?? {}) as RowData;
    if (wifi.status === "Approved" && wifi.password) {
      await showContent("Wi-Fi", <WifiDetails name={textOf(wifi.name)} password={textOf(wifi.password)} />);
      return;
    }
    if (wifi.status === "Pending") {
      await choose("Wi-Fi request sent", "Your request is waiting for your property manager. You'll get a message when it's approved.", []);
      return;
    }
    const go = await choose(
      "Wi-Fi password",
      (wifi.status === "Declined" ? `Your last request was declined.${wifi.note ? ` ${textOf(wifi.note)}` : ""}\n\n` : "") +
        (wifi.configured
          ? "Ask for the building's Wi-Fi password. If your rent is up to date it's usually shown straight away."
          : "Ask your property manager for the building's Wi-Fi details."),
      [["request", wifi.status === "Declined" ? "Ask again" : "Request Wi-Fi password"]],
    );
    if (go !== "request") return;
    let granted: RowData | null = null;
    await execute(async () => {
      const result = await api(`/leases/${textOf(tenancy.id)}/wifi`, {});
      if (result.status === "Approved" && result.password) {
        granted = result;
        return "";
      }
      return "Request sent. You'll get a message when your property manager approves it.";
    });
    if (granted) {
      const result = granted as RowData;
      await showContent("Wi-Fi", <WifiDetails name={textOf(result.name)} password={textOf(result.password)} />);
    }
  }

  /** The administrator sets a building's Wi-Fi details and who may see the password. */
  async function wifiSettings(property: RowData) {
    const values = await form(`Wi-Fi · ${textOf(property.name)}`, [
      { key: "wifi_name", label: "Network name (SSID)", initial: textOf(property.wifi_name), optional: true },
      { key: "wifi_password", label: "Password", initial: textOf(property.wifi_password), optional: true },
      {
        key: "wifi_policy", label: "Who can see the password", initial: textOf(property.wifi_policy) || "auto",
        choices: [
          ["auto", "Tenants with no overdue rent (others wait for you)"],
          ["approve", "Only tenants I approve"],
          ["open", "Every current tenant"],
        ],
      },
    ]);
    if (!values) return;
    await execute(async () => {
      await api(`/properties/${textOf(property.id)}/wifi`, values);
      return "Wi-Fi details saved. Changing the password updates it for every approved tenant.";
    });
  }

  async function decideWifi(request: RowData) {
    const choice = await choose(
      `Wi-Fi request · ${textOf(request.tenant)}`,
      `${textOf(request.property)} · Room ${textOf(request.room)}\nAsked ${textOf(request.created).slice(0, 10)}`,
      [["approve", "Approve: show them the password"], ["decline", "Decline"]],
    );
    if (!choice) return;
    let note: unknown = null;
    if (choice === "decline") {
      const values = await form("Decline Wi-Fi request", [
        { key: "note", label: "Reason (sent to the tenant, optional)", optional: true, initial: "Please clear your overdue rent first." },
      ]);
      if (!values) return;
      note = values.note ?? null;
    }
    await execute(async () => {
      await api(`/wifi-requests/${textOf(request.id)}`, { decision: choice, note });
      return choice === "approve" ? "Approved. The tenant can now see the Wi-Fi password in the app." : "Declined.";
    });
  }

  async function ticketDetails(item: RowData) {
    const status = textOf(item.status);
    const caretaker = role === "caretaker";
    const options: Choices = [
      ...(admin && ["Submitted", "Assigned", "In Progress"].includes(status) ? ([["Assigned", "Assign caretaker"]] as Choices) : []),
      ...((admin || caretaker) && status === "Assigned" ? ([["In Progress", "Mark in progress"]] as Choices) : []),
      ...((admin && status !== "Resolved") || (caretaker && ["Assigned", "In Progress"].includes(status))
        ? ([["Resolved", "Mark resolved"]] as Choices)
        : []),
      ...((admin || tenant) && status === "Resolved" ? ([["Submitted", "Reopen request"]] as Choices) : []),
    ];
    const selected = await ask<string | null>((resolve) => ({ kind: "ticket", item, choices: options, resolve }));
    if (!selected) return;
    const caretakers = rows("staff").filter((person) => person.role === "caretaker");
    if (selected === "Assigned" && !caretakers.length) {
      showToast("Invite a caretaker from Properties first.");
      return;
    }
    await create(
      `/tickets/${textOf(item.id)}/update`,
      options.find(([value]) => value === selected)![1],
      [
        ...(selected === "Assigned"
          ? [{ key: "assignee", label: "Caretaker", numeric: true, choices: caretakers.map((p) => [textOf(p.id), textOf(p.name)]) as Choices }]
          : []),
        { key: "note", label: "Note", multiline: true, optional: true },
      ],
      { fixed: { status: selected }, photo: selected === "Resolved", message: "Request updated." },
    );
  }

  async function signOut() {
    await execute(async () => {
      let message = "";
      try {
        await api("/auth/logout", {});
      } catch {
        message = "Signed out on this device. Other sessions can be revoked after signing in.";
      }
      setUser(null);
      setData({});
      setDashboardReady(false);
      setDashboardError(null);
      setPropertySearch("");
      setRoomFilter("all");
      setPage("home");
      switchMode("signin");
      setPassword("");
      setAdminPassword("");
      setStaff(false);
      setShowPassword(false);
      return message;
    }, false);
  }

  // ---- Pages ---------------------------------------------------------------------------------

  const leases = records(data, "leases");
  const settings = (data.settings ?? {}) as RowData;
  const leaving = leases
    .filter((tenancy) => tenancy.end_date == null && tenancy.notice_move_out)
    .sort((a, b) => textOf(a.notice_move_out).localeCompare(textOf(b.notice_move_out)));
  const messages = records(data, "messages");
  const bills = records(data, "bills");
  const payments = records(data, "payments");
  const tickets = records(data, "tickets");
  const properties = records(data, "properties");
  const units = records(data, "units");

  function go(id: string) {
    setPage(id);
    window.scrollTo(0, 0);
    requestAnimationFrame(() => document.getElementById("main-content")?.focus());
  }

  function RequestPage() {
    return (
      <>
        <Heading title={role === "caretaker" ? "Assigned work" : "Requests"} detail="Repairs and concerns" />
        {admin && (
          <div className="actions">
            <Action label="New request" icon={Plus} disabled={busy} onClick={startRequest} />
          </div>
        )}
        {tenant && leases.find((item) => item.end_date == null) && (
          <div className="actions">
            <Action label="Report a repair" icon={Wrench} disabled={busy}
              onClick={() => newTicket(leases.find((item) => item.end_date == null)!, undefined, "repair")} />
            <Action label="Raise a concern" icon={Megaphone} disabled={busy}
              onClick={() => newTicket(leases.find((item) => item.end_date == null)!, undefined, "concern")} />
          </div>
        )}
        {!tickets.length && <Empty message="No requests to show." />}
        {tickets.map((item) => {
          const concern = CONCERNS.includes(textOf(item.category));
          return (
            <Tile key={textOf(item.id)} title={`${concern ? "Concern" : "Repair"} · ${textOf(item.category)}`}
              subtitle={`${textOf(item.property)} · Room ${textOf(item.room)}\n${textOf(item.description)}`}
              icon={concern ? Megaphone : Hammer} onClick={() => ticketDetails(item)}
              badge={{ text: textOf(item.status), tone: STATUS_TONE[textOf(item.status)] ?? "neutral" }} />
          );
        })}
      </>
    );
  }

  function HomePage() {
    if (role === "caretaker") return RequestPage();
    if (role === "owner") {
      return (
        <>
          <Heading title="Owner dashboard" detail="Your assigned properties" />
          {!properties.length && <Empty message="No properties have been assigned." />}
          {properties.map((property) => (
            <Tile key={textOf(property.id)} title={textOf(property.name)} icon={Building}
              subtitle={`${textOf(property.occupied)} of ${textOf(property.units)} units occupied${num(property.reserved) ? ` · ${textOf(property.reserved)} awaiting deposit` : ""}\n` +
                `${money(property.collected)} rent collected · ${money(property.billed)} billed\n` +
                `${money(property.deposits_held)} deposits held (refundable)`} />
          ))}
        </>
      );
    }
    const active = leases.find((item) => item.end_date == null);
    const owing = bills.filter((item) => num(item.balance) > 0);
    const balance = owing.reduce((sum, item) => sum + num(item.balance), 0);
    const open = tickets.filter((item) => item.status !== "Resolved").length;
    const review = payments.filter((item) => ["Needs Review", "Submitting", "Pending"].includes(textOf(item.status))).length;
    const today = dateToday();
    const overdue = owing.filter((item) => textOf(item.due) < today).length;
    const next = [...owing].sort((a, b) => textOf(a.due).localeCompare(textOf(b.due)))[0];
    if (!admin) return TenantHome(active, balance, next);
    const wifiRequests = records(data, "wifi_requests").filter((request) => request.status === "Pending");
    const { occupied, reserved, vacant } = countRooms(units);
    const needsSetup = !properties.length || !units.length;
    return (
      <>
        <div className="dashboard-intro">
          <Heading title="Overview" detail={`Welcome back${user?.name && user.name !== "Property Admin" ? `, ${textOf(user.name).split(" ")[0]}` : ""}. Here's where things stand.`} />
          <span className="date-chip"><CalendarDays size={16} aria-hidden="true" />{new Date().toLocaleDateString("en-KE", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Nairobi" })}</span>
        </div>
        <section className="overview-panel" aria-label="Next step">
          <div className="overview-copy">
            <span className="eyebrow">{needsSetup ? "GET STARTED" : "YOUR NEXT STEP"}</span>
            <h2>{!properties.length ? "Add your first property" : !units.length ? "Add rooms to your property" : review ? `${plural(review, "payment needs", "payments need")} a review` : overdue ? `${plural(overdue, "bill is", "bills are")} overdue` : "Your rentals, in one place"}</h2>
            <p>{!properties.length ? "Start with a property name. We'll guide you through adding rooms next." : !units.length ? "Set up your rooms, then select a vacant room to add a tenant." : review ? "Check incoming payments and match them to the right tenant." : overdue ? "Open payments to see which rooms have an outstanding balance." : "Check your rooms, manage tenants, and keep payments up to date."}</p>
          </div>
          <button type="button" className="btn overview-action" disabled={busy} onClick={() => {
            if (!properties.length) void addProperty();
            else if (!units.length) void addRooms();
            else {
              // Open the month the oldest overdue bill belongs to, not simply the current month.
              const late = owing.filter((item) => textOf(item.due) < today).sort((a, b) => textOf(a.due).localeCompare(textOf(b.due)));
              const oldest = late.find((item) => item.kind !== "Deposit") ?? late[0];
              if (!review && oldest) setRentMonth(textOf(oldest.period));
              go(review || overdue ? "payments" : "properties");
            }
          }}>
            {!properties.length ? "Add property" : !units.length ? "Add rooms" : review ? "Review payments" : overdue ? "View payments" : "View properties"}<ArrowRight size={18} />
          </button>
        </section>
        <div className="portfolio-stats">
          <Summary label="Properties" value={String(properties.length)} icon={Building} />
          <Summary label="Occupied rooms" value={String(occupied)} icon={House} />
          <Summary label={`Vacant rooms${reserved ? ` · ${reserved} more awaiting deposit` : ""}`} value={String(vacant)} icon={DoorOpen} />
          <Summary label="Unpaid bills" value={money(balance)} icon={Banknote} />
        </div>
        <Heading level={2} title="Quick actions" detail="The things you do most often" />
        <div className="quick-grid">
          <button type="button" className="quick" disabled={busy} onClick={addProperty}><span className="quick-icon"><Building size={22} /></span><span className="quick-label">Add property</span><span className="quick-hint">Set up a building</span></button>
          <button type="button" className="quick" disabled={busy || !leases.some((lease) => lease.end_date == null)} onClick={rentRun}><span className="quick-icon"><CalendarDays size={22} /></span><span className="quick-label">Generate rent bills</span><span className="quick-hint">{leases.some((lease) => lease.end_date == null) ? "Choose a billing month" : "Add a tenant first"}</span></button>
          <button type="button" className="quick" disabled={busy || !units.length} onClick={startRequest}><span className="quick-icon"><Wrench size={22} /></span><span className="quick-label">New repair request</span><span className="quick-hint">{units.length ? "Get an issue sorted" : "Add rooms first"}</span></button>
        </div>
        {properties.length > 0 && RentByApartment()}
        <div className="section-head">
          <Heading level={2} title="Your properties" detail="Select a property to find its rooms and tenants." />
          {properties.length > 0 && <button type="button" className="btn btn-text" onClick={() => { setPropertySearch(""); setRoomFilter("all"); go("properties"); }}>View all<ArrowUpRight size={17} /></button>}
        </div>
        {properties.length ? <div className="property-cards">{properties.slice(0, 3).map((property) => {
          const own = units.filter((unit) => unit.property_id === property.id);
          const { occupied: inUse, reserved, vacant } = countRooms(own);
          return (
            <button type="button" className="property-card" key={textOf(property.id)} onClick={() => { setPropertySearch(textOf(property.name)); setRoomFilter("all"); go("properties"); }}>
              <div className="property-card-top"><span className="property-building-icon"><Building size={23} /></span><span className="property-tag">{own.length ? `${vacant} vacant` : "Add rooms"}</span></div>
              <div className="property-card-body">
                <div className="property-card-title">{textOf(property.name)}<ArrowUpRight size={18} /></div>
                <div className="property-meta">{plural(own.length, "room", "rooms")}<span aria-hidden="true">·</span>{inUse} occupied{reserved > 0 && <><span aria-hidden="true">·</span>{reserved} awaiting deposit</>}</div>
                <div className="occupancy-track" aria-hidden="true"><span style={{ width: `${own.length ? inUse / own.length * 100 : 0}%` }} /></div>
                <div className="property-meta">{own.length ? `${Math.round(inUse / own.length * 100)}% occupied` : "Ready to set up"}</div>
              </div>
            </button>
          );
        })}</div> : <Empty message="Your properties will appear here once you add a building." />}
        <Heading level={2} title="To follow up" detail="Open a section to see the details." />
        <div className="tiles">
          <Tile title="Payments to review" subtitle={review ? plural(review, "payment waiting", "payments waiting") : "No payments waiting for review"} icon={ClipboardCheck} onClick={() => go("payments")} badge={{ text: String(review), tone: review ? "warn" : "neutral" }} />
          <Tile title="Repair requests" subtitle={open ? plural(open, "open request", "open requests") : "No open requests"} icon={Wrench} onClick={() => go("requests")} badge={{ text: String(open), tone: open ? "warn" : "neutral" }} />
        </div>
        {wifiRequests.length > 0 && <>
          <Heading level={2} title="Wi-Fi requests" detail="Tenants waiting for access" />
          {wifiRequests.map((request) => <Tile key={textOf(request.id)} icon={Wifi} title={`${textOf(request.tenant)} · ${textOf(request.property)} Room ${textOf(request.room)}`} subtitle={`Requested ${textOf(request.created).slice(0, 10)}. Select to approve or decline.`} badge={{ text: "Waiting", tone: "warn" }} onClick={() => decideWifi(request)} />)}
        </>}
        {leaving.length > 0 && <>
          <Heading level={2} title="Moving out" detail="Select a room to settle the deposit when the tenant leaves." />
          {leaving.map((tenancy) => <Tile key={textOf(tenancy.id)} icon={LogOut} title={`${textOf(tenancy.tenant)} · ${unitOf(tenancy.id)}`} subtitle={`Leaving ${textOf(tenancy.notice_move_out)}` + (num(tenancy.owed) ? ` · owes ${money(tenancy.owed)}` : "")} onClick={() => openUnit(byId(units, tenancy.unit_id) ?? { id: tenancy.unit_id, label: tenancy.room })} />)}
        </>}
        <details className="settings-disclosure">
          <summary>Billing settings</summary>
          <Tile title="Automatic rent billing" subtitle={settings.auto_billing ? `On · bills are created on the ${ordinal(num(settings.billing_day))} of each month` : "Off · generate rent bills from Quick actions"} icon={Clock} onClick={busy ? undefined : billingSettings} />
        </details>
      </>
    );
  }

  /** The tenant portal's home: what they owe, a Pay rent button, and everything else one tap away. */
  function TenantHome(active: RowData | undefined, balance: number, next: RowData | undefined) {
    const wifi = (data.wifi ?? null) as RowData | null;
    const today = dateToday();
    const overdue = next && textOf(next.due) < today;
    const openRequests = tickets.filter((item) => item.status !== "Resolved");
    if (!active) {
      return (
        <>
          <Heading title={`Hello${user?.name ? `, ${textOf(user.name)}` : ""}`} detail={leases.length ? "Your tenancy has ended" : "Your account is ready"} />
          <Empty message={leases.length ? "You have no active tenancy. You can still view your past bills and receipts." : "Your property manager needs to link your account to a room. Your rent and property details will appear here once it's ready."} />
          {leases.length > 0 && <button type="button" className="btn btn-action" onClick={() => go("bills")}>View bills and receipts<ArrowRight size={18} /></button>}
        </>
      );
    }
    const quick: [string, LucideIcon, () => void, string?][] = [
      ["Wi-Fi", Wifi, () => tenantWifi(active),
        wifi?.status === "Approved" ? "Show password" : wifi?.status === "Pending" ? "Waiting" : "Get password"],
      ["Report a repair", Wrench, () => newTicket(active, undefined, "repair"), "Tell us what needs fixing"],
      ["Raise a concern", Megaphone, () => newTicket(active, undefined, "concern"), "Contact your property manager"],
      ["Statement", FileText, () => showContent("Your statement", <StatementView leaseId={active.id} />), "All charges and payments"],
    ];
    return (
      <>
        <Heading title={`Hello, ${textOf(user?.name)}`} detail={`${unitOf(active.id)} · Account ${textOf(active.ref)}`} />
        <Badges labels={paymentLabels(active, bills)} />
        <div className="balance tenant">
          <div className="label">{balance > 0 ? "Total amount due" : "Your balance"}</div>
          <div className="amount">{money(balance)}</div>
          {next && <div className="note">{overdue ? `Was due ${textOf(next.due)}` : `Due ${textOf(next.due)}`}</div>}
          {next && <div className="note">Unpaid: {unpaidText(bills, active.id)}</div>}
          {!next && <div className="note">{num(active.rent_billed) ? "You're fully paid. Thank you!" : "No rent billed yet."}</div>}
          {!next && Boolean(active.next_rent) && <div className="note">Next rent: {money(active.rent)} due {longDate(active.next_rent)}</div>}
          {num(active.credit) > 0 && (
            <div className="credit-note">Credit {money(active.credit)} · used automatically for your next bill</div>
          )}
          <button type="button" className="btn btn-light" disabled={busy} onClick={() => promptPayment(active)}>
            <Smartphone size={18} /> {balance > 0 ? `Pay with M-Pesa` : "Pay in advance with M-Pesa"}
          </button>
          {num(active.deposit_due) > 0 && <div className="note">Pay your {money(active.deposit_due)} deposit, the full amount, or any amount above the deposit.</div>}
          {bills.filter((item) => num(item.balance) > 0).length > 1 && <div className="note">One payment covers your unpaid bills, oldest first. <button type="button" className="balance-link" onClick={() => go("bills")}>View all unpaid bills</button></div>}
          <div className="note">Paying with cash? Take it directly to management. It shows here once they record it.</div>
          {textOf(data.paybill) && <button type="button" className="paybill-line" onClick={() => copyText(`M-Pesa PayBill ${textOf(data.paybill)}, Account ${textOf(active.ref)}`)}>
            Or use M-Pesa PayBill <strong>{textOf(data.paybill)}</strong>, account <strong>{textOf(active.ref)}</strong> · tap to copy
          </button>}
        </div>

        <div className="quick-grid tenant-actions">
          {quick.map(([label, Icon, run, hint]) => (
            <button key={label} type="button" className="quick" disabled={busy} onClick={run}>
              <span className="quick-icon"><Icon size={24} /></span>
              <span className="quick-label">{label}</span>
              {hint && <span className="quick-hint">{hint}</span>}
            </button>
          ))}
        </div>

        {active.notice_move_out && (
          <Tile title={`Moving out on ${textOf(active.notice_move_out)}`}
            subtitle={`Notice given ${textOf(active.notice_given_on)}. No rent is billed after you leave. Tap to withdraw.`}
            icon={LogOut} onClick={() => withdrawNotice(active)} />
        )}
        {!active.notice_move_out && <details className="settings-disclosure"><summary>Planning to move out?</summary><p>Let your property manager know your move-out date.</p><button type="button" className="btn btn-outline" disabled={busy} onClick={() => moveOutNotice(active)}>Give move-out notice</button></details>}

        {openRequests.length > 0 && (
          <>
            <Heading level={2} title="Your requests" detail="Repairs and concerns you've raised" />
            {openRequests.slice(0, 3).map((item) => (
              <Tile key={textOf(item.id)} icon={CONCERNS.includes(textOf(item.category)) ? Megaphone : Wrench}
                title={textOf(item.category)} subtitle={textOf(item.description)}
                badge={{ text: textOf(item.status), tone: STATUS_TONE[textOf(item.status)] ?? "neutral" }}
                onClick={() => ticketDetails(item)} />
            ))}
          </>
        )}

        {messages.length > 0 && (
          <>
            <div className="spacer" />
            <Heading level={2} title="Messages" detail="Bills, receipts and reminders sent to you" />
            {messages.slice(0, 5).map((message) => {
              const target = message.bill_id != null ? byId(bills, message.bill_id) : undefined;
              return (
                <div className="message" key={textOf(message.id)}>
                  <span className="small">{textOf(message.created).slice(0, 10)}</span>
                  <p>{textOf(message.message)}</p>
                  {target && num(target.balance) > 0 && (
                    <button type="button" className="btn btn-action" disabled={busy} onClick={() => pay(target)}>
                      <Smartphone size={18} /> Pay {money(target.balance)} now
                    </button>
                  )}
                </div>
              );
            })}
          </>
        )}
      </>
    );
  }

  function PropertyPage() {
    const tenantIn = (unit: RowData) => leases.find((item) => item.unit_id === unit.id && item.end_date == null);
    const query = propertySearch.trim().toLowerCase();
    const matchesRoom = (unit: RowData, property: RowData) => {
      const tenancy = tenantIn(unit);
      const matchesStatus = roomFilter === "all" || roomFilter === roomState(unit);
      const matchesQuery = !query || [property.name, unit.label, unit.kind, tenancy?.tenant].some((value) => textOf(value).toLowerCase().includes(query));
      return matchesStatus && matchesQuery;
    };
    const visibleProperties = properties.filter((property) => {
      const own = units.filter((unit) => unit.property_id === property.id);
      return own.some((unit) => matchesRoom(unit, property)) || (!own.length && roomFilter === "all" && (!query || textOf(property.name).toLowerCase().includes(query)));
    });
    const clearFilters = () => { setPropertySearch(""); setRoomFilter("all"); };
    return (
      <>
        <Heading title="Properties" detail={`${plural(units.length, "room", "rooms")} across ${plural(properties.length, "building", "buildings")}`} />
        <div className="actions">
          <Action label="Add property" icon={Building} disabled={busy} onClick={addProperty} />
          {properties.length > 0 && <button type="button" className="btn btn-outline" disabled={busy} onClick={() => addRooms()}><DoorOpen size={18} />Add rooms</button>}
          <button type="button" className="btn btn-outline" disabled={busy} onClick={() => create("/staff", "Invite staff, owner or administrator", [
            { key: "name", label: "Full name" },
            { key: "phone", label: "Mobile number" },
            { key: "email", label: "Email, to sign in to the app", email: true },
            { key: "role", label: "Role", choices: [["caretaker", "Caretaker"], ["owner", "Property owner"], ["admin", "Administrator (2 at most)"]] },
          ], { message: "Added. They can now create their account with that email." })}><UserPlus size={18} />Invite staff, owner or admin</button>
        </div>
        {properties.length > 0 && <>
          <div className="field">
            <label className="field-label" htmlFor="property-search">Find a property, room, or tenant</label>
            <div className="field-box search-field"><Search size={20} aria-hidden="true" /><input id="property-search" type="search" value={propertySearch} placeholder="Search by name or room number" onChange={(event) => setPropertySearch(event.target.value)} />{propertySearch && <button type="button" className="credential-toggle" onClick={() => setPropertySearch("")}>Clear</button>}</div>
          </div>
          <div className="filter-tabs" role="group" aria-label="Filter rooms">
            {([['all', 'All rooms'], ['vacant', 'Vacant'], ['reserved', 'Awaiting deposit'], ['occupied', 'Occupied']] as const).map(([value, label]) => <button type="button" key={value} aria-pressed={roomFilter === value} className={roomFilter === value ? "selected" : ""} onClick={() => setRoomFilter(value)}>{label}</button>)}
          </div>
          <p className="small" role="status">{query || roomFilter !== "all" ? `${plural(visibleProperties.length, "property", "properties")} matching your filters` : "Select a room to manage its tenant, rent, or details."}</p>
        </>}
        {!properties.length && <Empty message="Start by adding a property above. Then add its rooms and select a vacant room to add a tenant." />}
        {!!properties.length && !visibleProperties.length && <div className="empty"><p>No rooms match your search.</p><button type="button" className="btn btn-outline" onClick={clearFilters}>Clear filters</button></div>}
        {visibleProperties.map((property) => {
          const own = units.filter((unit) => unit.property_id === property.id);
          const { occupied, reserved, vacant } = countRooms(own);
          return (
            <section key={textOf(property.id)} className="property-group">
              <div className="property-section-head"><span className="property-building-icon"><Building size={25} /></span><Heading level={2} title={textOf(property.name)} detail={own.length ? `${plural(own.length, "room", "rooms")} · ${occupied} occupied${reserved ? ` · ${reserved} awaiting deposit` : ""}` : "No rooms yet"} /><Badge text={`${vacant} vacant`} tone={vacant ? "warn" : "neutral"} /></div>
              <div className="tiles">{own.filter((unit) => matchesRoom(unit, property)).map((unit) => {
                const tenancy = tenantIn(unit);
                return <Tile key={textOf(unit.id)} title={`Room ${textOf(unit.label)}`} subtitle={`${roomSummary(unit)}\n${tenancy ? `${ROOM_BADGE[roomState(unit)].text} · ${textOf(tenancy.tenant)}` + (unpaidText(bills, tenancy.id) ? `\nUnpaid: ${unpaidText(bills, tenancy.id)}` : "") : "Vacant · Select to add a tenant"}`} icon={DoorOpen} badge={tenancy ? paymentLabels(tenancy, bills) : ROOM_BADGE[roomState(unit)]} onClick={() => openUnit(unit)} />;
              })}</div>
              {!own.length && <button type="button" className="btn btn-outline" disabled={busy} onClick={() => addRooms(property.id)}><Plus size={18} />Add rooms to {textOf(property.name)}</button>}
              <details className="settings-disclosure"><summary>Property Wi-Fi settings</summary>
                <Tile icon={Wifi} title={property.wifi_name ? `Wi-Fi · ${textOf(property.wifi_name)}` : "Set up Wi-Fi"} subtitle={!property.wifi_name || !property.wifi_password ? "Add the network name and password for your tenants." : property.wifi_policy === "open" ? "All current tenants can see the password." : property.wifi_policy === "approve" ? "Tenants need your approval to see the password." : "Tenants with no overdue rent get access automatically."} onClick={busy ? undefined : () => wifiSettings(property)} />
              </details>
            </section>
          );
        })}
      </>
    );
  }

  function PaymentTile({ item }: { item: RowData }) {
    return (
      <Tile title={`${money(item.amount)} · ${textOf(item.status)}`}
        subtitle={`${unitOf(item.lease_id)}\n${textOf(item.receipt) || textOf(item.source)}`}
        icon={Banknote} onClick={() => paymentDetails(item)} />
    );
  }

  function BillPage() {
    return (
      <>
        <Heading title="Bills and receipts" detail="Charges, due dates and payments" />
        {leases[0] && (
          <div className="actions">
            <Action label="Account statement" icon={FileText} disabled={busy}
              onClick={() => showContent("Your statement", <StatementView leaseId={leases[0].id} />)} />
          </div>
        )}
        {!bills.length && <Empty message="No bills have been issued." />}
        {bills.map((item) => (
          <Tile key={textOf(item.id)} title={`${textOf(item.kind)} · ${money(item.balance)} due`}
            subtitle={`${unitOf(item.lease_id)}\nDue ${textOf(item.due)} · ${money(item.paid)} paid`}
            icon={Receipt} onClick={() => billDetails(item)} />
        ))}
        <div className="spacer" />
        <Heading title="Payments" level={2} />
        {!payments.length && <Empty message="No payment attempts yet." />}
        {payments.map((item) => <PaymentTile key={textOf(item.id)} item={item} />)}
      </>
    );
  }

  /**
   * Money expected for a month across every occupied room, against what has been paid.
   * Counts rent, water, service charge and other bills for the month. Rent that automatic billing
   * will raise for the month but hasn't yet is expected too. Deposits are refundable, so they are left out.
   */
  /** Next month and the seven before it, plus whichever month is selected. */
  function rentMonths() {
    const today = dateToday();
    const months = Array.from({ length: 8 }, (_, index) => {
      const [y, m] = today.split("-").map(Number);
      return new Date(Date.UTC(y, m - 1 + 1 - index, 1)).toISOString().slice(0, 7);
    });
    if (!months.includes(rentMonth)) months.push(rentMonth);
    return months;
  }

  /** Each tenancy's rent position for the chosen month. */
  function rentRows() {
    const today = dateToday();
    return leases
      .filter((tenancy) => textOf(tenancy.start_date).slice(0, 7) <= rentMonth &&
        (!tenancy.end_date || textOf(tenancy.end_date).slice(0, 7) >= rentMonth))
      .map((tenancy) => {
        const monthBills = bills.filter((b) => b.lease_id === tenancy.id && b.period === rentMonth && b.kind !== "Deposit");
        const rent = monthBills.find((b) => b.kind === "Rent");
        // Same rule as the rent run: due on the due day, or the start date if later; not billed if leaving first.
        const dueDay = `${rentMonth}-${textOf(tenancy.due_day).padStart(2, "0")}`;
        const rentDue = textOf(tenancy.start_date) > dueDay ? textOf(tenancy.start_date) : dueDay;
        const leaving = Boolean(tenancy.notice_move_out) && textOf(tenancy.notice_move_out) < rentDue;
        // Expected before it is billed only if automatic billing will bill this month: from the next rent date on.
        const nextRent = textOf(tenancy.next_rent);
        const willBill = nextRent !== "" && nextRent.slice(0, 7) <= rentMonth;
        const unbilled = !rent && !tenancy.end_date && !leaving && willBill ? num(tenancy.rent) : 0;
        const billed = monthBills.reduce((sum, b) => sum + num(b.amount), 0);
        // Credit only exists once every raised bill is paid, so it is money waiting for the unbilled rent.
        const waiting = Math.min(num(tenancy.credit), unbilled);
        const paid = monthBills.reduce((sum, b) => sum + num(b.paid), 0) + waiting;
        const expected = billed + unbilled;
        const left = expected - paid;
        // Only a bill that was raised can be overdue; rent not billed yet never is.
        const late = monthBills.some((b) => num(b.balance) > 0 && textOf(b.due) < today);
        let state: "paid" | "part" | "unpaid" | "overdue" | "none";
        let status: string;
        if (!expected) {
          state = "none";
          status = leaving ? `Not billed · leaving ${textOf(tenancy.notice_move_out)}` : tenancy.end_date ? "Not billed · moved out"
            : `No rent billed for ${monthName(rentMonth)}${nextRent ? ` · next rent due ${longDate(nextRent)}` : ""}`;
        } else if (left <= 0) {
          state = "paid";
          status = waiting ? `Fully paid · ${money(paid)}, rent held as credit until it is billed` : `Fully paid · ${money(paid)}`;
        } else {
          state = late ? "overdue" : paid > 0 ? "part" : "unpaid";
          const label = state === "overdue" ? "Overdue" : state === "part" ? "Part paid" : billed ? "Unpaid" : "Not billed yet";
          status = `${label} · expected ${money(expected)} · paid ${money(paid)} · ${money(left)} left`;
        }
        const parts = monthBills.map((b) => `${textOf(b.kind)} ${money(b.amount)}${num(b.paid) ? ` (paid ${money(b.paid)})` : ""}`);
        if (unbilled) {
          parts.push(`Rent ${money(unbilled)} not billed yet (due ${rentDue})` +
            (waiting ? ` · ${money(waiting)} credit will pay it once billed` : ""));
        }
        if (num(tenancy.deposit_due) > 0) parts.push(`Deposit ${money(tenancy.deposit_due)} not paid yet`);
        return { tenancy, monthBills, status, state, expected, paid, left: Math.max(left, 0), unbilled, waiting, parts };
      })
      .sort((a, b) => unitOf(a.tenancy.id).localeCompare(unitOf(b.tenancy.id), undefined, { numeric: true }));
  }

  /** Per apartment: how much of the month's rent is in, and who still owes. */
  function RentByApartment() {
    const list = rentRows();
    const total = (items: typeof list, pick: (row: (typeof list)[number]) => number) => items.reduce((sum, row) => sum + pick(row), 0);
    const failed = payments
      .filter((item) => item.status === "Failed" && Date.now() - Date.parse(textOf(item.created)) < 7 * 86400_000)
      .sort((x, y) => textOf(y.created).localeCompare(textOf(x.created)));
    return (
      <>
        {failed.length > 0 && (
          <section className="apartment-rent failed-payments">
            <h3>{plural(failed.length, "failed payment", "failed payments")} in the last 7 days</h3>
            {failed.slice(0, 5).map((item) => (
              <p key={textOf(item.id)}>{`${unitOf(item.lease_id)} · ${textOf(byId(leases, item.lease_id)?.tenant)} · ${money(item.amount)} · ${textOf(item.created).slice(0, 10)}`}<br />{failureText(item)}</p>
            ))}
          </section>
        )}
        <div className="section-head">
          <Heading level={2} title="Rent by apartment" detail="How much has come in, and who still owes." />
          <label className="field-box period" style={{ minHeight: 44 }}>
            <select value={rentMonth} onChange={(e) => setRentMonth(e.target.value)} aria-label="Month">
              {rentMonths().map((month) => <option key={month} value={month}>{monthName(month)}</option>)}
            </select>
          </label>
        </div>
        {properties.map((property) => {
          const own = list.filter((row) => row.tenancy.property_id === property.id);
          const owing = own.filter((row) => row.left > 0);
          const expected = total(own, (r) => r.expected);
          const paid = total(own, (r) => r.paid);
          return (
            <section className="apartment-rent" key={textOf(property.id)}>
              <h3>{textOf(property.name)}</h3>
              {expected ? <>
                <p><strong>{money(paid)}</strong> collected of {money(expected)}</p>
                <div className="rent-bar" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.round((paid / expected) * 100))}%` }} /></div>
                {owing.length === 0 && <p>Everyone has paid.</p>}
                {owing.map((row) => (
                  <div className="owing-row" key={textOf(row.tenancy.id)}>
                    <span>Room {textOf(row.tenancy.room)} · {textOf(row.tenancy.tenant)}{row.state === "overdue" ? " · late" : ""}</span>
                    <strong>owes {money(row.left)}</strong>
                  </div>
                ))}
              </> : <p>No rent expected this month.</p>}
            </section>
          );
        })}
      </>
    );
  }

  function RentStatus() {
    const today = dateToday();
    const months = rentMonths();
    const rowsForMonth = rentRows();
    const sum = (pick: (row: (typeof rowsForMonth)[number]) => number) => rowsForMonth.reduce((total, row) => total + pick(row), 0);
    const expected = sum((row) => row.expected);
    const collected = sum((row) => row.paid);
    const outstanding = sum((row) => row.left);
    const unbilled = sum((row) => row.unbilled);
    const waiting = sum((row) => row.waiting);
    const counted = rowsForMonth.filter((row) => row.expected > 0);
    const paidCount = counted.filter((row) => row.state === "paid").length;
    const byKind = new Map<string, { expected: number; paid: number }>();
    for (const row of rowsForMonth) {
      for (const b of row.monthBills) {
        const entry = byKind.get(textOf(b.kind)) ?? { expected: 0, paid: 0 };
        byKind.set(textOf(b.kind), { expected: entry.expected + num(b.amount), paid: entry.paid + num(b.paid) });
      }
      if (row.unbilled) {
        const entry = byKind.get("Rent") ?? { expected: 0, paid: 0 };
        byKind.set("Rent", { expected: entry.expected + row.unbilled, paid: entry.paid + row.waiting });
      }
    }
    const kinds = [...byKind].map(([kind, v]) => `${kind}: ${money(v.paid)} of ${money(v.expected)}`).join(" · ");
    return (
      <>
        <div className="actions" style={{ alignItems: "center" }}>
          <label className="field-box period" style={{ minHeight: 48 }}>
            <select value={rentMonth} onChange={(e) => setRentMonth(e.target.value)} aria-label="Month">
              {months.map((month) => <option key={month} value={month}>{monthName(month)}</option>)}
            </select>
          </label>
          <span className="small" style={{ fontSize: 14 }}>
            {plural(rowsForMonth.length, "tenancy", "tenancies")} · {paidCount} of {counted.length} fully paid
          </span>
        </div>
        <div className="summaries" style={{ marginTop: 0 }}>
          <div className="summary"><div className="value">{money(expected)}</div><div className="label">Expected in {monthName(rentMonth)}</div></div>
          <div className="summary"><div className="value">{money(collected)}</div><div className="label">Paid</div></div>
          <div className="summary"><div className="value">{money(outstanding)}</div><div className="label">Still to collect</div></div>
        </div>
        <p className="small" style={{ margin: "-8px 0 18px", fontSize: 13 }}>
          {kinds && <>{kinds}<br /></>}
          {unbilled > 0 && <>{`Includes ${money(unbilled)} rent not billed yet. `}</>}
          {waiting > 0 && <>{`Paid includes ${money(waiting)} the tenants paid ahead, held as credit until the rent is billed (Add bill on the room). `}</>}
          Deposits are refundable and not counted here.
        </p>
        {!rowsForMonth.length && <Empty message={`No tenancies in ${monthName(rentMonth)}.`} />}
        {rowsForMonth.map(({ tenancy, monthBills, status, state, parts }) => (
          <button type="button" key={textOf(tenancy.id)} className={`tile rent-${state}`}
            onClick={() => (monthBills.length === 1 ? billDetails(monthBills[0]) : openUnit(byId(units, tenancy.unit_id) ?? { id: tenancy.unit_id, label: tenancy.room }))}>
            <span className={`status-dot ${state}`} aria-hidden="true" />
            <span className="body">
              <span className="title" style={{ display: "block" }}>{unitOf(tenancy.id)}</span>
              <span className="subtitle" style={{ display: "block" }}>{`${textOf(tenancy.tenant)} · Account ${textOf(tenancy.ref)}\n${status}` +
                (parts.length > 1 || (parts.length === 1 && state !== "paid") ? `\n${parts.join(" · ")}` : "")}</span>
            </span>
            <ChevronRight className="chevron" size={22} />
          </button>
        ))}
      </>
    );
  }

  /** Every tenancy with a deposit: the payments that covered it, newest first, then those still unpaid, then past tenants. */
  function depositRows() {
    const deposits = records(data, "allocations").filter((a) => a.bill_kind === "Deposit" && (a.kind === "receipt" || a.kind === "credit"));
    return leases
      .filter((tenancy) => num(tenancy.deposit_paid) > 0 || (!tenancy.end_date && num(tenancy.deposit_due) > 0))
      .map((tenancy) => {
        const parts = deposits.filter((a) => a.lease_id === tenancy.id).map((a) => {
          const payment = byId(payments, a.payment_id);
          return { amount: num(a.amount), day: kenyaDay(payment?.created ?? a.created),
            how: `${payment?.source === "PayHero" ? "M-Pesa in app" : textOf(payment?.source) || "Payment"}${payment?.receipt ? ` · ${textOf(payment.receipt)}` : ""}` };
        }).sort((a, b) => b.day.localeCompare(a.day));
        const badge: Label[] = tenancy.end_date ? [{ text: "Moved out", tone: "neutral" }] : paymentLabels(tenancy, bills);
        return { tenancy, parts, badge, last: parts[0]?.day ?? "" };
      })
      .sort((a, b) => Number(Boolean(a.tenancy.end_date)) - Number(Boolean(b.tenancy.end_date)) || b.last.localeCompare(a.last) || unitOf(a.tenancy.id).localeCompare(unitOf(b.tenancy.id), undefined, { numeric: true }));
  }

  /** Deposits by room: who paid, how much, when and how. They are refundable, so they stay apart from rent. */
  function DepositList() {
    const list = depositRows();
    const current = list.filter(({ tenancy }) => !tenancy.end_date);
    const sum = (field: string) => current.reduce((total, { tenancy }) => total + num(tenancy[field]), 0);
    const paid = current.filter(({ tenancy }) => num(tenancy.deposit_due) === 0).length;
    return (
      <>
        <Heading level={2} title="Deposits" detail="Which rooms have paid their deposit, when and how. Tap a room for details." />
        {!list.length ? <Empty message="No deposits yet. They show here once you add a tenant with a deposit." /> : <>
          <div className="summaries" style={{ marginTop: 0 }}>
            <div className="summary"><div className="value">{paid} of {current.length}</div><div className="label">Deposits fully paid</div></div>
            <div className="summary"><div className="value">{money(sum("deposit_paid"))}</div><div className="label">Held now (refundable)</div></div>
            <div className="summary"><div className="value">{money(sum("deposit_due"))}</div><div className="label">Still to be paid</div></div>
          </div>
          {list.map(({ tenancy, parts, badge }) => (
            <Tile key={textOf(tenancy.id)} title={unitOf(tenancy.id)} icon={Banknote} badge={badge}
              subtitle={[
                textOf(tenancy.tenant),
                ...parts.map((part) => `${money(part.amount)} paid on ${longDate(part.day)} · ${part.how}`),
                ...(!tenancy.end_date && num(tenancy.deposit_due) > 0 ? [`${money(tenancy.deposit_due)} not paid yet`] : []),
                ...(tenancy.end_date ? [`Settled when they moved out on ${longDate(tenancy.end_date)}`] : []),
              ].join("\n")}
              onClick={() => {
                const unit = byId(units, tenancy.unit_id);
                if (!tenancy.end_date && unit) void openUnit(unit);
                else void showContent(`Statement · ${textOf(tenancy.tenant)}`, <StatementView leaseId={tenancy.id} />);
              }} />
          ))}
        </>}
      </>
    );
  }

  function AdminPaymentsPage() {
    return (
      <>
        <Heading title="Payments" detail="Who has paid, and every payment received" />
        <Heading level={2} title="Monthly collections"
          detail="Every room with a tenant: money expected for the month against what has been paid. Tap a room for details." />
        {RentStatus()}
        <div className="spacer" />
        {DepositList()}
        <div className="spacer" />
        <Heading level={2} title="All payments" detail="M-Pesa (in app and PayBill), cash and bank" />
        <div className="actions">
          <Action label="Import PayBill CSV" icon={Upload} disabled={busy} onClick={importStatement} />
        </div>
        {!payments.length && <Empty message="No payments have been recorded." />}
        {payments.map((item) => <PaymentTile key={textOf(item.id)} item={item} />)}
      </>
    );
  }

  function ProfilePage() {
    return (
      <>
        <Heading title="Profile" detail={textOf(user?.name)} />
        <Tile title="Signed in" subtitle={`${textOf(user?.email)} · ${admin ? "Administrator" : role}`} icon={User} />
        <Tile title="Sign out other devices" subtitle="End every other active session" icon={MonitorSmartphone}
          onClick={busy ? undefined : () => execute(async () => {
            await api("/auth/revoke-others", {});
            return "Other sessions ended.";
          }, false)} />
        <Tile title="Sign out" subtitle="End this session" icon={LogOut} onClick={busy ? undefined : signOut} />
      </>
    );
  }

  // ---- Render ----------------------------------------------------------------------------------

  const toastView = toast && (
    <div className="toast" role="status">
      {toast}
    </div>
  );
  const dialogView = <DialogHost key={dialogKey} request={dialog} />;

  if (!checked) return <main className="app-loading" aria-busy="true"><div className="logo"><House size={28} /></div><strong>KodiRent</strong><span role="status">Opening your account…</span><div className="loading-line" /></main>;

  if (!user) {
    return (
      <main className="login split">
        <header className="welcome-nav">
          <a className="brand" href="/" aria-label="KodiRent home"><span className="brand-mark"><House size={23} strokeWidth={2.2} /></span>KodiRent</a>
          <span className="welcome-nav-note">Rent. Payments. Property care.</span>
        </header>
        <section className="login-brand" aria-label="About KodiRent">
          <span className="welcome-eyebrow">YOUR RENTAL, SIMPLIFIED</span>
          <h2>Less to manage.<br />More peace of mind.</h2>
          <p>Keep rent, repairs, and property details together. Everything you need, without the extra steps.</p>
          <ol className="login-steps">
            <li><span>01</span><div><strong>See where you stand</strong><p>Your balance and due dates, clearly laid out.</p></div></li>
            <li><span>02</span><div><strong>Pay with M-Pesa</strong><p>Make a payment and find your receipts in one place.</p></div></li>
            <li><span>03</span><div><strong>Get help with your home</strong><p>Report a repair and follow its progress.</p></div></li>
          </ol>
        </section>
        <div className="login-form-wrap">
          <form className="login-card" onSubmit={signIn} noValidate aria-busy={loading}>
            <Heading title={activating ? "Activate your account" : mode === "signin" ? "Welcome back" : mode === "create" ? "Create your account" : "Choose a new password"}
              detail={mode === "signin" ? "Enter your email and password to continue."
                : askingEmail ? "Enter the email your property manager added. We'll send it a code."
                : activating ? "Enter the activation code from your invitation email, then choose a password."
                : "Enter the code we emailed you, then choose a password."} />
            <div className="mode-switch" role="group" aria-label="Account access">
              <button type="button" aria-pressed={!registering} className={!registering ? "selected" : ""} disabled={loading} onClick={() => { if (registering) switchMode("signin"); }}>Sign in</button>
              <button type="button" aria-pressed={mode === "create"} className={mode === "create" ? "selected" : ""} disabled={loading} onClick={() => { if (mode !== "create") switchMode("create"); }}>Create account</button>
            </div>
            <div className="field">
              <label className="field-label" htmlFor="email">Email address</label>
              <div className="field-box"><Mail size={20} aria-hidden="true" /><input id="email" name="email" type="email" autoComplete="email" autoCapitalize="none" value={email} onChange={(event) => setEmail(event.target.value)} maxLength={254} placeholder="you@example.com" required readOnly={registering && !askingEmail} disabled={loading} aria-invalid={invalidField === "email"} aria-describedby={invalidField === "email" ? "signin-error" : undefined} />
                {registering && !askingEmail && <button type="button" className="credential-toggle" disabled={loading} onClick={() => switchMode(mode)}>Change</button>}</div>
            </div>
            {registering && !askingEmail && <div className="field">
              <label className="field-label" htmlFor="code">6-digit code</label>
              <div className="field-box"><Lock size={20} aria-hidden="true" /><input id="code" name="code" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" autoComplete="one-time-code" placeholder="From your email" maxLength={6} required disabled={loading} autoFocus aria-invalid={invalidField === "code"} aria-describedby={invalidField === "code" ? "signin-error" : "code-help"} />
                <button type="button" className="credential-toggle" disabled={loading} onClick={resendCode}>Resend</button></div>
              <span className="field-note" id="code-help">No email? Check your spam folder, or ask your property manager which email they added.</span>
            </div>}
            {!askingEmail && <>
            <div className="field">
              <label className="field-label" htmlFor="password">{registering ? "Choose a password" : "Password"}</label>
              <div className="field-box">
                <Lock size={20} aria-hidden="true" />
                <input id="password" name="password" value={password} onChange={(event) => setPassword(event.target.value)} type={showPassword ? "text" : "password"} autoCapitalize="none" autoComplete={registering ? "new-password" : "current-password"} placeholder={registering ? "At least 8 characters" : "Enter your password"} maxLength={128} required disabled={loading} aria-invalid={invalidField === "password"} aria-describedby={invalidField === "password" ? "signin-error" : undefined} />
                <button type="button" className="credential-toggle" disabled={loading} aria-label={showPassword ? "Hide password" : "Show password"} aria-pressed={showPassword} onClick={() => setShowPassword((shown) => !shown)}>{showPassword ? "Hide" : "Show"}</button>
              </div>
            </div>
            </>}
            {!askingEmail && <label className={`check-row${adminEmail ? "" : " disabled"}`} title={adminEmail ? undefined : "Only for administrator accounts"}><input type="checkbox" checked={staff} disabled={loading || !adminEmail} onChange={(event) => { setStaff(event.target.checked); setAdminPassword(""); setError(null); setInvalidField(null); }} /><span>Administrator access</span></label>}
            {staff && !askingEmail && <div className="field">
              <label className="field-label" htmlFor="admin-password">Administrator password</label>
              <div className="field-box"><Lock size={20} aria-hidden="true" /><input id="admin-password" name="adminPassword" value={adminPassword} onChange={(event) => setAdminPassword(event.target.value)} type="password" autoComplete="current-password" placeholder="Enter administrator password" required disabled={loading} aria-invalid={invalidField === "admin-password"} aria-describedby={invalidField === "admin-password" ? "signin-error" : undefined} /></div>
            </div>}
            {error && <p id="signin-error" className="error-text" role="alert"><CircleAlert size={16} aria-hidden="true" />{error}</p>}
            <button type="submit" className="btn btn-primary" disabled={loading}>{loading ? "Please wait…" : askingEmail ? "Send code" : mode === "signin" ? "Sign in" : activating ? "Activate account" : mode === "create" ? "Create account" : "Save new password"}{!loading && <ArrowRight size={18} />}</button>
            {mode === "signin" && <button type="button" className="btn btn-text" disabled={loading} onClick={() => switchMode("forgot")}>Forgot your password?</button>}
          </form>
          <p className="login-footnote">{registering ? "Already registered? Choose Sign in above." : "First time here? Choose Create account above."}</p>
        </div>
        <footer className="welcome-footer"><span>© {new Date().getFullYear()} KodiRent</span><span>Property management, made simple.</span></footer>
        {toastView}
      </main>
    );
  }

  // [page id, label, icon]. Administrators reach Profile from the top bar, leaving room for Accounts.
  const destinations: [string, string, LucideIcon][] = admin
    ? [["home", "Home", LayoutDashboard], ["properties", "Properties", Building], ["payments", "Payments", Banknote],
       ["requests", "Requests", Wrench], ["accounts", "Accounts", BookOpen]]
    : tenant
      ? [["home", "Home", House], ["bills", "Bills", ReceiptText], ["requests", "Requests", Wrench], ["profile", "Profile", User]]
      : [["home", role === "caretaker" ? "Jobs" : "Home", House], ["profile", "Profile", User]];
  const known = [...destinations.map(([id]) => id), "profile"];
  const current = known.includes(page) ? page : "home";
  const pages: Record<string, () => React.ReactNode> = {
    home: HomePage,
    properties: PropertyPage,
    payments: AdminPaymentsPage,
    requests: RequestPage,
    bills: BillPage,
    profile: ProfilePage,
    accounts: () => <AccountsPage refreshKey={refreshKey} showContent={showContent} />,
  };
  const content = dashboardReady || current === "profile" ? pages[current]() : null;

  return (
    <div className="shell">
      <a className="skip-link" href="#main-content">Skip to content</a>
      <header className="topbar"><div className="brand"><span className="brand-mark"><House size={22} strokeWidth={2.2} /></span>KodiRent</div><span className="topbar-context">Workspace <span>/</span> <strong>{current === "profile" ? "Profile" : destinations.find(([id]) => id === current)?.[1]}</strong></span><span className="role-chip">{admin ? "Property manager" : role === "tenant" ? "Tenant" : role === "owner" ? "Property owner" : "Caretaker"}</span>
        <button type="button" className="icon-btn" aria-label="Refresh data" title="Refresh data" disabled={busy || dataLoading}
          onClick={() => execute(async () => { await refresh(); return ""; }, false)}>
          <RefreshCw size={22} />
        </button>
        {admin && (
          <button type="button" className="icon-btn" aria-label="Profile" title="Your profile" onClick={() => go("profile")}>
            <CircleUser size={22} />
          </button>
        )}
      </header>
      {(busy || dataLoading) && <div className="progress" role="status" aria-label="Updating your data" />}
      {data.demo === true && <div className="demo-banner">Demo · No real payments or SMS</div>}
      <main className="content" id="main-content" tabIndex={-1} aria-busy={dataLoading}>
        {dashboardError && <div className="page-message" role="alert"><CircleAlert size={22} /><div><strong>We couldn't load your latest information.</strong><p>{dashboardError}{dashboardReady ? " Showing your last loaded information." : ""}</p></div><button type="button" className="btn btn-outline" disabled={busy || dataLoading} onClick={() => execute(async () => { await refresh(); return "Information updated."; }, false)}>Try again</button></div>}
        {!dashboardReady && !dashboardError && current !== "profile" && <p className="empty" role="status">Loading your information…</p>}
        {content}
      </main>
      <nav className="bottom-nav" aria-label="Main"><div className="sidebar-brand"><span className="brand-mark"><House size={23} strokeWidth={2.2} /></span>KodiRent</div><div className="sidebar-caption">WORKSPACE</div>
        {destinations.map(([id, label, Icon]) => (
          <button key={id} type="button" className={"nav-item" + (id === current ? " active" : "")}
            aria-current={id === current ? "page" : undefined}
            onClick={() => go(id)}>
            <span className="pill"><Icon size={22} /></span>
            {label}
          </button>
        ))}
        <button type="button" className="sidebar-profile" onClick={() => go("profile")}><span className="user-initial">{textOf(user?.name).slice(0, 1).toUpperCase() || "K"}</span><span><strong>{textOf(user?.name) || "Your account"}</strong><small>My account</small></span><ChevronRight size={17} /></button>
      </nav>
      {dialogView}
      {toastView}
    </div>
  );
}
