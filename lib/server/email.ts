import nodemailer from "nodemailer";
import { Problem, ensure } from "./core";

export function checkEmailDelivery() {
  ensure(process.env.MAIL_HOST && process.env.MAIL_USERNAME && process.env.MAIL_PASSWORD,
    "Email is not set up yet. Ask the administrator to set it up.", 503);
}

export function emailConfigured(): boolean {
  return Boolean(process.env.MAIL_HOST && process.env.MAIL_USERNAME && process.env.MAIL_PASSWORD);
}

/** Sends a sign-up or new-password code through the configured mailbox (MAIL_* settings). */
export async function sendCode(to: string, code: string) {
  await deliver(to, `${code} is your KodiRent code`,
    `Your KodiRent code is ${code}.\n\nEnter it in KodiRent to choose your password. It works once and expires in 10 minutes.\n\nIf you did not ask for this code, ignore this email and do not share the code.`);
}

/** The invitation a new tenant receives: their activation code and a link to the screen that takes it. */
export async function sendActivation(to: string, name: string, place: string, code: string, link: string, hours: number) {
  const greeting = name ? `Hello ${name},` : "Hello,";
  await deliver(to, `${code} is your KodiRent activation code`,
    `${greeting}\n\nYour property manager has added you to KodiRent for ${place}.\n\n` +
    `Your activation code is: ${code}\n\n` +
    `To activate your account:\n1. Open this link: ${link}\n2. Enter the code above.\n3. Choose a password.\n\n` +
    `The code works once and expires in ${hours} hours. If it expires, open KodiRent, choose Create account and ask for a new code.\n\n` +
    `If you were not expecting this, ignore this email and do not share the code.`);
}

/**
 * Tells an administrator that a tenant's M-Pesa payment did not go through. `prompted` is false when
 * PayHero refused the request, so the tenant's phone never showed anything.
 */
export async function sendFailedPayment(to: string, who: string, amount: string, when: string, prompted: boolean, reason: string) {
  await deliver(to, `Failed payment: KSh ${amount} · ${who}`,
    `A tenant's M-Pesa payment did not go through.\n\nTenant: ${who}\nAmount: KSh ${amount}\nStarted: ${when} (Kenya time)\n\n` +
    (reason ? `PayHero's reason: ${reason}\n\n` : "") +
    (prompted
      ? "No money was recorded. Common reasons are a cancelled or wrong PIN, not enough M-Pesa balance, or the prompt timing out. Check with the tenant, who can try again."
      : "No money was recorded. PayHero refused the request, so the tenant never got an M-Pesa prompt. This is usually a problem with your PayHero account, not the tenant. Check your service wallet balance and payment channel in PayHero, then ask the tenant to try again."));
}

async function deliver(to: string, subject: string, text: string) {
  checkEmailDelivery();
  const port = Number(process.env.MAIL_PORT || 587);
  const mailer = nodemailer.createTransport({
    host: process.env.MAIL_HOST,
    port,
    secure: port === 465,
    // Never send the mailbox password over an unencrypted connection.
    requireTLS: port !== 465,
    auth: { user: process.env.MAIL_USERNAME, pass: process.env.MAIL_PASSWORD },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
  try {
    await mailer.sendMail({
      // Always "KodiRent": the mailbox may be shared with another project.
      from: { name: "KodiRent", address: process.env.MAIL_FROM_ADDRESS || process.env.MAIL_USERNAME! },
      to,
      subject,
      text,
    });
  } catch (error) {
    console.error("KodiRent email failed:", (error as { code?: string }).code ?? "unknown error");
    throw new Problem("We could not send your email. Please try again shortly.", 502);
  }
}
