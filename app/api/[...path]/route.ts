import { after, type NextRequest } from "next/server";
import type { Client } from "@/lib/server/db";
import { DEMO, Problem, ensure, type Body, type Row } from "@/lib/server/core";
import { database, first, remove, } from "@/lib/server/db";
import {
  SESSION_COOKIE, SESSION_SECONDS, activationEmail, actorFor, digest, isAdminEmail, login, rate, register, requestCode, sendInvitation,
} from "@/lib/server/auth";
import {
  adminAction, assignPayment, changeTicket, createTicket, dashboard, deliverSms, editRoom, payheroCallback, photo,
  payAccount, recordPayment, startPayment, syncGateway, syncPending, tenancyAccess, tenancyAction,
  giveNotice, mpesaConfirmation, runAutomation, dailyAutomation, updateSettings, withdrawNotice,
  decideWifi, requestWifi, updateWifi,
} from "@/lib/server/logic";
import { accountLedger, ledgerCsv, ledgerReport, period, statement } from "@/lib/server/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

function json(status: number, value: unknown, headers: HeadersInit = {}) {
  return Response.json(value, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function sessionCookie(request: NextRequest, token: string, maxAge: number) {
  const secure = request.nextUrl.protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/** The caller's address, for rate limits. Only trusted behind a known proxy such as Vercel. */
function clientAddress(request: NextRequest): string {
  if (process.env.VERCEL || process.env.TRUST_PROXY === "1") {
    return request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  }
  return "local";
}

async function readBody(request: NextRequest): Promise<Body> {
  const size = Number(request.headers.get("content-length") || 0);
  ensure(size <= 6_200_000, "Request is too large.", 413);
  const raw = await request.text();
  ensure(raw.length <= 6_200_000, "Request is too large.", 413);
  if (!raw) return {};
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Problem("Invalid JSON body.");
  }
  ensure(payload && typeof payload === "object" && !Array.isArray(payload), "Expected a JSON object.");
  return payload as Body;
}

/** Blocks cross-site form posts: requests must be JSON from this same site. */
function checkOrigin(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (origin && new URL(origin).host !== request.headers.get("host")) {
    throw new Problem("Request blocked.", 403);
  }
  ensure((request.headers.get("content-type") || "").includes("application/json"), "Send JSON.", 415);
}

async function route(client: Client, request: NextRequest, method: string, path: string, body: Body): Promise<unknown> {
  const address = clientAddress(request);
  if (method === "GET" && path === "/health") return { ok: true, demo: DEMO };
  if (method === "POST" && path === "/webhooks/payhero") return payheroCallback(client, body);

  // Safaricom M-Pesa C2B confirmation. The secret in the address keeps others from posting fake payments.
  const c2b = path.match(/^\/webhooks\/mpesa\/c2b\/([A-Za-z0-9_-]{16,})$/);
  if (method === "POST" && c2b) {
    const secret = process.env.MPESA_C2B_SECRET || "";
    ensure(secret.length >= 16 && c2b[1] === secret, "Not found.", 404);
    return mpesaConfirmation(client, body);
  }
  // Daily job for hosting schedulers (e.g. Vercel Cron), authorised with CRON_SECRET.
  if (method === "GET" && path === "/cron") {
    const secret = process.env.CRON_SECRET || "";
    ensure(secret.length >= 16 && request.headers.get("authorization") === `Bearer ${secret}`, "Not found.", 404);
    return runAutomation(client);
  }

  if (method === "POST" && path === "/auth/code") return requestCode(client, body, address);
  if (method === "POST" && path === "/auth/activation") return activationEmail(client, body, address);
  if (method === "POST" && path === "/auth/admin-email") return isAdminEmail(client, body, address);
  if (method === "POST" && (path === "/auth/register" || path === "/auth/login")) {
    const authenticate = path === "/auth/register" ? register : login;
    const { token, user } = await authenticate(client, body, address);
    return json(200, { user, demo: DEMO }, { "Set-Cookie": sessionCookie(request, token, SESSION_SECONDS) });
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const actor = await actorFor(client, token);
  if (!actor) {
    const response = json(401, { error: "Sign in to continue." });
    if (token) response.headers.set("Set-Cookie", sessionCookie(request, "", 0));
    return response;
  }
  const role = actor.role;

  if (method === "GET" && path === "/session") return { user: { id: actor.id, name: actor.name, role, email: actor.email }, demo: DEMO };
  if (method === "GET" && path === "/dashboard") {
    // The daily billing job also runs when anyone opens the app, so it works without a scheduler.
    await dailyAutomation(client);
    const result = await dashboard(client, actor);
    // PayHero can take seconds to answer, so waiting payments are checked after the page has its data.
    if ((result.payments as Row[] | undefined)?.some((item) => item.source === "PayHero" && item.status === "Pending")) {
      after(() => syncPending(client, actor).catch((error) => console.error("KodiRent payment check failed:", error)));
    }
    return { ...result, demo: DEMO };
  }
  if (method === "POST" && path === "/auth/logout") {
    await remove(client, "sessions", { token: digest(token!) });
    return json(200, { ok: true }, { "Set-Cookie": sessionCookie(request, "", 0) });
  }
  if (method === "POST" && path === "/auth/revoke-others") {
    await remove(client, "sessions", { user_id: actor.id, token: { not: digest(token!) } });
    return { ok: true };
  }

  if (method === "GET" && path.startsWith("/ledger") && role === "admin") {
    const { from, to } = period(request.nextUrl.searchParams);
    if (path === "/ledger") return ledgerReport(client, from, to);
    if (path === "/ledger/export") {
      return new Response(await ledgerCsv(client, from, to), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="kodirent-ledger-${from}-to-${to}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }
    const account = path.match(/^\/ledger\/accounts\/(\d{4})$/);
    if (account) return accountLedger(client, account[1], from, to);
  }
  const statementMatch = path.match(/^\/leases\/(\d+)\/statement$/);
  if (method === "GET" && statementMatch) {
    await tenancyAccess(client, actor, Number(statementMatch[1]));
    return statement(client, Number(statementMatch[1]));
  }

  let match = path.match(/^\/photos\/(\d+)$/);
  if (method === "GET" && match) {
    const content = await photo(client, actor, Number(match[1]));
    return new Response(new Uint8Array(content), {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, no-store" },
    });
  }
  if (method !== "POST") throw new Problem("Route not found or access denied.", 404);

  if ((match = path.match(/^\/bills\/(\d+)\/pay$/))) {
    return startPayment(client, actor, body, Number(match[1]), rate);
  }
  if ((match = path.match(/^\/leases\/(\d+)\/pay$/))) {
    return payAccount(client, actor, Number(match[1]), body, rate);
  }
  if ((match = path.match(/^\/payments\/(\d+)\/refresh$/))) {
    const item = await first(client, "payments", { where: { id: Number(match[1]) } });
    ensure(item, "Payment not found.", 404);
    if (role !== "admin") {
      const owned = await first(client, "leases", { where: { id: item.lease_id, user_id: actor.id }, select: { id: true } });
      ensure(owned, "Record not found.", 404);
    }
    if (!DEMO) await rate(client, `status-user:${actor.id}`, 40, 600);
    return syncGateway(client, item as Row);
  }
  if ((match = path.match(/^\/payments\/(\d+)\/assign$/)) && role === "admin") {
    return assignPayment(client, actor, Number(match[1]), body);
  }
  if (path === "/tickets") return createTicket(client, actor, body);
  if ((match = path.match(/^\/tickets\/(\d+)\/update$/))) return changeTicket(client, actor, Number(match[1]), body);
  if ((match = path.match(/^\/leases\/(\d+)\/notice$/))) return giveNotice(client, actor, Number(match[1]), body);
  if ((match = path.match(/^\/leases\/(\d+)\/notice\/withdraw$/))) return withdrawNotice(client, actor, Number(match[1]));
  if (path === "/settings" && role === "admin") return updateSettings(client, actor, body);
  if ((match = path.match(/^\/leases\/(\d+)\/wifi$/))) return requestWifi(client, actor, Number(match[1]));
  if ((match = path.match(/^\/wifi-requests\/(\d+)$/)) && role === "admin") return decideWifi(client, actor, Number(match[1]), body);
  if ((match = path.match(/^\/properties\/(\d+)\/wifi$/)) && role === "admin") return updateWifi(client, actor, Number(match[1]), body);
  if ((match = path.match(/^\/leases\/(\d+)\/payments$/)) && role === "admin") {
    return recordPayment(client, actor, Number(match[1]), body);
  }
  if ((match = path.match(/^\/units\/(\d+)$/)) && role === "admin") {
    return editRoom(client, actor, Number(match[1]), body);
  }
  // The tenant's activation email goes out only after the tenancy or email change is saved.
  const base = process.env.APP_LINK || request.nextUrl.origin;
  if ((match = path.match(/^\/leases\/(\d+)\/activation$/)) && role === "admin") {
    return { activation: await sendInvitation(client, Number(match[1]), base) };
  }
  if ((match = path.match(/^\/leases\/(\d+)\/(end|invite|phone|email|reset-password|next-month)$/)) && role === "admin") {
    const result = await tenancyAction(client, actor, Number(match[1]), match[2], body);
    if (match[2] === "email") return { ...result, activation: await sendInvitation(client, Number(match[1]), base) };
    return result;
  }
  if (path === "/leases" && role === "admin") {
    const item = (await adminAction(client, actor, path, body)) as Row;
    return { ...item, activation: await sendInvitation(client, item.id, base) };
  }
  if (role === "admin") return adminAction(client, actor, path, body);
  throw new Problem("Route not found or access denied.", 404);
}

async function handle(request: NextRequest, context: Context, method: "GET" | "POST") {
  const path = "/" + (await context.params).path.join("/");
  try {
    let body: Body = {};
    if (method === "POST") {
      if (!path.startsWith("/webhooks/")) checkOrigin(request);
      body = await readBody(request);
    }
    const client = await database();
    const result = await route(client, request, method, path, body);
    if (method === "POST") {
      // Send any SMS this request queued, after the response has gone out.
      after(() => deliverSms(client).catch(() => undefined));
    }
    return result instanceof Response ? result : json(200, result);
  } catch (error) {
    if (error instanceof Problem) return json(error.status, { error: error.message });
    const message = String((error as { code?: string })?.code ?? "") + " " + String((error as Error)?.message ?? "");
    if (/CONSTRAINT|P2002|P2003|E11000/i.test(message)) {
      return json(409, { error: "This record already exists or the selected record is unavailable." });
    }
    if (error instanceof TypeError || error instanceof RangeError) {
      return json(400, { error: "Invalid request data." });
    }
    if (/P1000|P1001|P1013|P2010|P2031|P6001|replica set|Server selection timeout/i.test(message)) {
      console.error("KodiRent MongoDB connection failed:", (error as { code?: string }).code ?? "connection error");
      return json(503, { error: "MongoDB is unavailable. Check DATABASE_URL, database access, and the replica set configuration." });
    }
    if (/PrismaClientValidationError/.test((error as Error)?.name ?? "")) {
      return json(400, { error: "Invalid request data." });
    }
    console.error("KodiRent API error:", error);
    return json(500, { error: "Server error. Try again." });
  }
}

export function GET(request: NextRequest, context: Context) {
  return handle(request, context, "GET");
}

export function POST(request: NextRequest, context: Context) {
  return handle(request, context, "POST");
}
