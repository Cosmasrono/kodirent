import { randomBytes } from "node:crypto";

export type Row = Record<string, unknown>;
export type Body = Record<string, unknown>;

export const DEMO = process.env.DEMO_MODE === "1";
/**
 * Lets tenants "pay" in the app without any money moving. Off unless asked for, even in demo mode,
 * because demo mode may be running on real records. Only use it with throwaway data.
 */
export const SIMULATE_PAYMENTS = DEMO && process.env.SIMULATE_PAYMENTS === "1";
/**
 * PayHero's Basic Auth token: PAYHERO_TOKEN as shown in the PayHero dashboard, or built from
 * PAYHERO_API_USERNAME and PAYHERO_API_PASSWORD.
 */
export const PAYHERO_AUTH = (() => {
  const token = (process.env.PAYHERO_TOKEN || "").trim().replace(/^Basic\s+/i, "");
  if (token) return token;
  const username = (process.env.PAYHERO_API_USERNAME || "").trim();
  const password = (process.env.PAYHERO_API_PASSWORD || "").trim();
  return username && password ? Buffer.from(`${username}:${password}`).toString("base64") : "";
})();
export const PAYHERO_URL = (process.env.PAYHERO_BASE_URL || "https://backend.payhero.co.ke/api/v2").replace(/\/+$/, "");
/** Whether tenants can pay inside the app. Demo mode never charges anyone. */
export const ONLINE_PAYMENTS = SIMULATE_PAYMENTS || (!DEMO && Boolean(PAYHERO_AUTH));
/** M-Pesa's largest single PayBill payment. */
export const MAX_PAYMENT = 250_000;
export const PAYBILL = process.env.PAYBILL || (DEMO ? "123456" : "");
export const PUBLIC_URL = (process.env.PUBLIC_URL || "").replace(/\/+$/, "");
export const APP_LINK = process.env.APP_LINK || "";

/** An error whose message is shown to the person using the app. */
export class Problem extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

export function ensure(condition: unknown, message: string, status = 400): asserts condition {
  if (!condition) throw new Problem(message, status);
}

/**
 * A record number sent by a browser. Anything else is refused, so a crafted object such as
 * {"gt": 0} can never reach a database lookup as a filter.
 */
export function recordId(value: unknown): number {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value > 0, "Invalid request data.");
  return value;
}

/** UTC timestamp in the same format the Python API stored. */
export function now(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

/** Today's date in Kenya (UTC+3), as YYYY-MM-DD. */
export function today(): string {
  return new Date(Date.now() + 3 * 3600_000).toISOString().slice(0, 10);
}

/** Normalizes a Kenyan mobile number to +2547XXXXXXXX or +2541XXXXXXXX. */
export function phone(value: unknown): string {
  let digits = String(value ?? "").replace(/[ +()-]/g, "");
  if (digits.length === 10 && digits.startsWith("0")) digits = "254" + digits.slice(1);
  ensure(/^254[17][0-9]{8}$/.test(digits), "Enter a valid Kenyan mobile number.");
  return "+" + digits;
}

export function emailAddress(value: unknown): string {
  ensure(typeof value === "string" && value.trim().length <= 254 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()), "Enter a valid email address.");
  return value.trim().toLowerCase();
}

export function text(body: Body, key: string, limit = 120): string {
  const value = body[key];
  ensure(
    typeof value === "string" && value.trim().length > 0 && value.trim().length <= limit,
    `Enter a valid ${key}.`,
  );
  return value.trim();
}

export function money(value: unknown, allowZero = false): number {
  ensure(
    typeof value === "number" &&
      Number.isInteger(value) &&
      value >= (allowZero ? 0 : 1) &&
      value <= 10_000_000,
    "Enter a valid amount in whole Kenyan shillings.",
  );
  return value;
}

export function isoDate(value: unknown): string {
  const valid =
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(Date.parse(value + "T00:00:00Z")) &&
    new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
  ensure(valid, "Use a valid date in YYYY-MM-DD format.");
  return value;
}

export function accountCode(): string {
  return "KR" + randomBytes(4).toString("hex").toUpperCase();
}

export function shillings(value: unknown): string {
  return Number(value ?? 0).toLocaleString("en-US");
}
