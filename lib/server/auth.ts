import { bumpRate, incrementCodeAttempt, sessionActor } from "./queries";
import { createHmac, randomBytes, randomInt, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import type { Client } from "./db";
import { DEMO, Problem, emailAddress, ensure, type Body, type Row } from "./core";
import { first, insert, update, remove, transaction, type Db } from "./db";
import { audit, lease } from "./logic";
import { checkEmailDelivery, emailConfigured, sendActivation, sendCode } from "./email";

export const SESSION_COOKIE = "kodirent_session";
export const SESSION_SECONDS = 12 * 3600;

const SECRET = process.env.SESSION_SECRET || (DEMO ? "local-demo-secret" : "");

const PASSWORD_MIN = 8;
// The first passwords anyone would guess. Repeated characters ("aaaaaaaa") are refused too.
const COMMON_PASSWORDS = new Set([
  "password", "password1", "passw0rd", "12345678", "123456789", "1234567890", "87654321", "11223344",
  "qwertyui", "qwerty123", "abcd1234", "abc12345", "iloveyou", "kodirent", "kodirent1", "safaricom",
]);
const LOGIN_TRIES = 5;
const LOGIN_WINDOW = 900;
const CODE_SECONDS = 600;
// A tenant may not read the invitation straight away, so its code lasts longer. Five wrong tries still end it.
const INVITE_SECONDS = 72 * 3600;
const USER_FIELDS = { id: true, name: true, role: true, email: true, pin_hash: true };

export function digest(token: string): string {
  return createHmac("sha256", SECRET).update(token).digest("hex");
}

function scrypt(value: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scryptCallback(value, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) =>
      error ? reject(error) : resolve(key),
    ),
  );
}

/** Same salt:hash format as the Python API and hash-admin-password script. */
export async function hashSecret(value: string): Promise<string> {
  const salt = randomBytes(16);
  return salt.toString("hex") + ":" + (await scrypt(value, salt)).toString("hex");
}

export async function secretMatches(value: unknown, stored: unknown): Promise<boolean> {
  if (typeof value !== "string" || value.length > 256 || typeof stored !== "string" || !stored.includes(":")) {
    return false;
  }
  const [salt, expected] = stored.split(":");
  const actual = await scrypt(value, Buffer.from(salt, "hex"));
  const wanted = Buffer.from(expected, "hex");
  return wanted.length === actual.length && timingSafeEqual(actual, wanted);
}

/** Counts attempts per key. Each statement commits, so refused requests still count. */
export async function rate(db: Db, key: string, limit: number, window: number, message = "Please wait before trying again.") {
  const current = Math.floor(Date.now() / 1000);
  const record = await bumpRate(db, key, current, window);
  ensure(Number(record?.attempts) <= limit, message, 429);
}

async function checkAdminPassword(user: Row, body: Body) {
  if (user.role === "admin" && !DEMO && process.env.ADMIN_PASSWORD_HASH) {
    if (!(await secretMatches(body.admin_password, process.env.ADMIN_PASSWORD_HASH))) {
      throw new Problem("Enter your administrator password to continue.", 401);
    }
  }
}

async function startSession(db: Db, user: Row) {
  const token = randomBytes(32).toString("base64url");
  const current = Math.floor(Date.now() / 1000);
  await update(db, "users", { id: user.id }, { activated: 1 });
  await remove(db, "sessions", { expires: { lte: current } });
  await insert(db, "sessions", { token: digest(token), user_id: user.id, expires: current + SESSION_SECONDS });
  return { token, user: { id: user.id, name: user.name, role: user.role, email: user.email } };
}

/**
 * Emails a 6-digit code to someone the manager has added, so they can create their account or
 * choose a new password. Only a person who can read that inbox can continue.
 */
export async function requestCode(db: Client, body: Body, address: string) {
  const email = emailAddress(body.email);
  checkEmailDelivery();
  await rate(db, `email-send-ip:${address}`, 30, 900);
  await rate(db, `email-send:${email}`, 1, 60, "Please wait one minute before asking for another code.");
  await rate(db, `email-send-hour:${email}`, 6, 3600, "Too many codes requested. Please try again in an hour.");
  const challenge = randomBytes(32).toString("base64url");
  // The answer is the same for unknown addresses, so nobody can find out who lives here.
  const result = { challenge, expiresIn: CODE_SECONDS };
  const user = await first(db, "users", { where: { email }, select: { id: true } });
  if (!user) return result;
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const current = Math.floor(Date.now() / 1000);
  await transaction(db, async (tx) => {
    await remove(tx, "email_codes", { OR: [{ user_id: user.id }, { expires: { lte: current } }] });
    await insert(tx, "email_codes", { challenge, user_id: user.id, email, code_hash: digest(`${challenge}:${email}:${code}`), expires: current + CODE_SECONDS });
  });
  try {
    await sendCode(email, code);
  } catch (error) {
    await remove(db, "email_codes", { challenge });
    throw error;
  }
  return result;
}

/**
 * Emails a newly added tenant their activation code and a link to the screen that takes it.
 * Runs after the tenancy is saved, so a mail failure never undoes it; the result says what happened.
 */
export async function sendInvitation(db: Client, leaseId: unknown, base: string): Promise<"sent" | "skipped" | "not-configured" | "limited" | "failed"> {
  const item = await lease(db, leaseId);
  if (!item.email || Number(item.sms_only) === 1 || Number(item.activated) === 1 || item.end_date) return "skipped";
  if (!emailConfigured()) return "not-configured";
  const email = String(item.email);
  try {
    await rate(db, `invite:${email}`, 5, 3600);
  } catch {
    return "limited";
  }
  const challenge = randomBytes(32).toString("base64url");
  const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
  const current = Math.floor(Date.now() / 1000);
  await transaction(db, async (tx) => {
    await remove(tx, "email_codes", { OR: [{ user_id: item.user_id }, { expires: { lte: current } }] });
    await insert(tx, "email_codes", { challenge, user_id: item.user_id, email, code_hash: digest(`${challenge}:${email}:${code}`), expires: current + INVITE_SECONDS });
  });
  const link = `${base.replace(/\/+$/, "")}/?activate=${challenge}`;
  try {
    await sendActivation(email, String(item.tenant ?? ""), `${item.property}, Room ${item.room}`, code, link, INVITE_SECONDS / 3600);
  } catch {
    await remove(db, "email_codes", { challenge });
    return "failed";
  }
  return "sent";
}

/** The email an activation link was sent to, so the activation screen can show it. */
export async function activationEmail(db: Client, body: Body, address: string) {
  await rate(db, `activate-ip:${address}`, 30, 900);
  const { challenge } = body;
  const invalid = "This activation link has expired or was already used. Choose Create account to get a new code.";
  ensure(typeof challenge === "string" && /^[A-Za-z0-9_-]{43}$/.test(challenge), invalid, 404);
  const pending = await first(db, "email_codes", {
    where: { challenge, expires: { gt: Math.floor(Date.now() / 1000) }, attempts: { lt: 5 } },
    select: { email: true },
  });
  ensure(pending, invalid, 404);
  return { email: pending.email };
}

/** Whether an email belongs to an administrator, so the sign-in screen only offers administrator access to them. */
export async function isAdminEmail(db: Client, body: Body, address: string) {
  await rate(db, `admin-check-ip:${address}`, 60, 900);
  if (!process.env.ADMIN_PASSWORD_HASH) return { admin: false };
  let email: string;
  try {
    email = emailAddress(body.email);
  } catch {
    return { admin: false };
  }
  const user = await first(db, "users", { where: { email, role: "admin" }, select: { id: true } });
  return { admin: Boolean(user) };
}

/** Creates the account, or replaces a forgotten password, for the owner of the emailed code. */
export async function register(db: Client, body: Body, address: string) {
  await rate(db, `register-ip:${address}`, 35, 600);
  const email = emailAddress(body.email);
  const { password, challenge, code } = body;
  ensure(typeof challenge === "string" && /^[A-Za-z0-9_-]{43}$/.test(challenge) &&
    typeof code === "string" && /^\d{6}$/.test(code), "Enter the 6-digit code from your email.");
  ensure(typeof password === "string" && password.length >= PASSWORD_MIN, `Use at least ${PASSWORD_MIN} characters for your password.`);
  ensure(password.length <= 128, "Use a shorter password.");
  ensure(!COMMON_PASSWORDS.has(password.toLowerCase()) && !/^(.)\1*$/.test(password) && password.toLowerCase() !== email,
    "Choose a password that is harder to guess.");
  // Counted before checking, so failed attempts persist and simultaneous requests share a limit.
  const pending = await incrementCodeAttempt(db, challenge, email, Math.floor(Date.now() / 1000));
  ensure(pending, "That code is wrong or has expired. Check it, or ask for a new code.", 401);
  const expected = Buffer.from(String(pending.code_hash), "hex");
  const actual = Buffer.from(digest(`${challenge}:${email}:${code}`), "hex");
  ensure(expected.length === actual.length && timingSafeEqual(expected, actual),
    "That code is wrong or has expired. Check it, or ask for a new code.", 401);
  const passwordHash = await hashSecret(password);
  return transaction(db, async (tx) => {
    // The manager may have changed this person's email since the code was sent.
    const user = await first(tx, "users", { where: { id: pending.user_id, email }, select: USER_FIELDS });
    ensure(user, "That code is wrong or has expired. Check it, or ask for a new code.", 401);
    await checkAdminPassword(user, body);
    const used = await remove(tx, "email_codes", { challenge, expires: { gt: Math.floor(Date.now() / 1000) } });
    ensure(used.changes === 1, "That code has already been used. Ask for a new code.", 401);
    await update(tx, "users", { id: user.id }, { pin_hash: passwordHash });
    // A new password signs out every other device and lifts a lock from wrong attempts.
    await remove(tx, "sessions", { user_id: user.id });
    await remove(tx, "auth_limits", { key: `login-email:${email}` });
    await audit(tx, user.id, user.pin_hash ? "account.password_changed" : "account.registered", user.id);
    return startSession(tx, user);
  });
}

export async function login(db: Client, body: Body, address: string) {
  await rate(db, `login-ip:${address}`, 35, 600);
  const email = emailAddress(body.email);
  await rate(db, `login-email:${email}`, LOGIN_TRIES, LOGIN_WINDOW, "Too many attempts. Wait 15 minutes and try again.");
  const user = await first(db, "users", { where: { email }, select: USER_FIELDS });
  // Accounts made before passwords still hold a 4-digit PIN here, which keeps working until changed.
  if (!user || !(await secretMatches(body.password, user.pin_hash))) {
    throw new Problem("Incorrect email or password. If this is your first time, choose Create account.", 401);
  }
  await checkAdminPassword(user, body);
  await remove(db, "auth_limits", { key: `login-email:${email}` });
  return startSession(db, user);
}

/** The signed-in person for a session cookie, or null. */
export async function actorFor(db: Db, token: string | undefined): Promise<Row | null> {
  if (!token) return null;
  return sessionActor(db, digest(token), Math.floor(Date.now() / 1000));
}
