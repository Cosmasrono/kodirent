// Isolated auth checks: MongoDB replica set and mocked email delivery, no real messages.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");

if (!process.argv.includes("--demo") && !process.argv.includes("--live")) {
  require("./test-mongo.cjs").runChecks([{ file: __filename, args: ["--demo"] }, { file: __filename, args: ["--live"] }]);
} else {
  runMode();
}

function runMode() {
if (!process.env.KODIRENT_TEST_DATABASE_URL) throw new Error("Run this check through its isolated MongoDB test runner.");

const live = process.argv.includes("--live");
Object.assign(process.env, {
  DEMO_MODE: live ? "0" : "1",
  DATABASE_URL: process.env.KODIRENT_TEST_DATABASE_URL,
  SESSION_SECRET: "isolated-auth-test-secret-with-at-least-32-characters",
  ADMIN_PHONE: "0712345678",
  ADMIN_EMAIL: "admin@example.com",
  PAYBILL: "123456",
  PAYHERO_TOKEN: "",
  MAIL_HOST: "mail.invalid",
  MAIL_PORT: "587",
  MAIL_USERNAME: "login@example.com",
  MAIL_PASSWORD: "test-password-never-sent",
  MAIL_FROM_ADDRESS: "login@example.com",
});

require.extensions[".ts"] = (module, filename) => {
  const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

// Replaces the mail connection, so no message ever leaves this computer.
let delivery;
let failDelivery = false;
require("nodemailer").createTransport = (options) => ({
  async sendMail(message) {
    assert.equal(options.requireTLS, true);
    if (failDelivery) throw new Error("Unavailable");
    delivery = message;
  },
});

const auth = require("../lib/server/auth.ts");
const logic = require("../lib/server/logic.ts");
const { database, first, insert, remove, update } = require("../lib/server/db.ts");
const { Problem } = require("../lib/server/core.ts");

async function main() {
  process.env.ADMIN_PASSWORD_HASH = await auth.hashSecret("a-strong-test-password");
  const db = await database();
  const admin_password = "a-strong-test-password";
  const expectStatus = (work, status) => assert.rejects(work, (error) => error instanceof Problem && error.status === status);
  const user = (email) => first(db, "users", { where: { email } });
  async function request(email) {
    await remove(db, "auth_limits");
    delivery = undefined;
    const { challenge } = await auth.requestCode(db, { email }, "test");
    const code = delivery?.text.match(/code is (\d{6})/)[1];
    return { email, challenge, code: code ?? "123456" };
  }

  try {
    // ADMIN_EMAIL is the administrator's sign-in address.
    const admin = await user("admin@example.com");
    assert.equal(admin.role, "admin");

    // Nothing is stored when email isn't set up or can't be sent.
    delete process.env.MAIL_PASSWORD;
    await expectStatus(() => auth.requestCode(db, { email: "admin@example.com" }, "test"), 503);
    process.env.MAIL_PASSWORD = "test-password-never-sent";
    failDelivery = true;
    await expectStatus(() => auth.requestCode(db, { email: "admin@example.com" }, "test"), 502);
    failDelivery = false;
    assert.equal(await db.email_codes.count(), 0);

    // The administrator signs up with an emailed code, and a password in live mode.
    let code = await request(" ADMIN@EXAMPLE.COM ");
    assert.equal(delivery.to, "admin@example.com");
    assert.equal(delivery.from.name, "KodiRent");
    assert.notEqual((await first(db, "email_codes", { where: { challenge: code.challenge } })).code_hash, code.code);
    await expectStatus(() => auth.requestCode(db, { email: "admin@example.com" }, "test"), 429);
    for (const password of ["short77", "12345678", "Password", "aaaaaaaa", "admin@example.com", "x".repeat(129), undefined]) {
      await expectStatus(() => auth.register(db, { ...code, password, admin_password }, "test"), 400);
    }
    if (live) await expectStatus(() => auth.register(db, { ...code, password: "mango tree 39", admin_password: "wrong" }, "test"), 401);
    assert.equal((await user("admin@example.com")).pin_hash, null);
    const registered = await auth.register(db, { ...code, password: "mango tree 39", admin_password }, "test");
    assert.equal(registered.user.id, admin.id);
    assert.equal((await auth.actorFor(db, registered.token)).email, "admin@example.com");
    assert.equal(await auth.secretMatches("mango tree 39", (await user("admin@example.com")).pin_hash), true);
    await expectStatus(() => auth.register(db, { ...code, password: "blue matatu 68", admin_password }, "test"), 401);
    if (live) await expectStatus(() => auth.login(db, { email: "admin@example.com", password: "mango tree 39" }, "test"), 401);
    assert.equal((await auth.login(db, { email: "Admin@example.com", password: "mango tree 39", admin_password }, "test")).user.id, admin.id);

    // A person the manager hasn't added gets no email and can't sign up.
    const stranger = await request("stranger@example.com");
    assert.equal(delivery, undefined);
    await expectStatus(() => auth.register(db, { ...stranger, password: "blue matatu 68" }, "test"), 401);

    // Wrong, expired, replaced and over-tried codes are refused.
    await insert(db, "users", { name: "Test Tenant", phone: "+254700000001", role: "tenant", email: "tenant@example.com" });
    code = await request("tenant@example.com");
    const wrong = code.code === "111111" ? "222222" : "111111";
    for (let attempt = 0; attempt < 5; attempt++) {
      await expectStatus(() => auth.register(db, { ...code, code: wrong, password: "blue matatu 68" }, "test"), 401);
    }
    await expectStatus(() => auth.register(db, { ...code, password: "blue matatu 68" }, "test"), 401);
    code = await request("tenant@example.com");
    await update(db, "email_codes", {}, { expires: 0 });
    await expectStatus(() => auth.register(db, { ...code, password: "blue matatu 68" }, "test"), 401);
    const old = await request("tenant@example.com");
    code = await request("tenant@example.com");
    await expectStatus(() => auth.register(db, { ...old, password: "blue matatu 68" }, "test"), 401);
    // Someone else's code can't be used for this email.
    await expectStatus(() => auth.register(db, { ...code, email: "admin@example.com", password: "blue matatu 68", admin_password }, "test"), 401);

    // One code creates one account, even when used twice at once.
    const competing = await Promise.allSettled([
      auth.register(db, { ...code, password: "blue matatu 68" }, "test"), auth.register(db, { ...code, password: "blue matatu 68" }, "test"),
    ]);
    assert.equal(competing.filter((item) => item.status === "fulfilled").length, 1);
    const first1 = competing.find((item) => item.status === "fulfilled").value;
    assert.equal(first1.user.role, "tenant");

    // Five wrong passwords lock the email; a new emailed code unlocks it, and signs out other devices.
    await remove(db, "auth_limits");
    for (let attempt = 0; attempt < 5; attempt++) {
      await expectStatus(() => auth.login(db, { email: "tenant@example.com", password: "wrong guess 97" }, "test"), 401);
    }
    await expectStatus(() => auth.login(db, { email: "tenant@example.com", password: "blue matatu 68" }, "test"), 429);
    await remove(db, "auth_limits", { key: "email-send:tenant@example.com" });
    const { challenge } = await auth.requestCode(db, { email: "tenant@example.com" }, "test");
    await auth.register(db, { email: "tenant@example.com", challenge, code: delivery.text.match(/code is (\d{6})/)[1], password: "new kettle 28" }, "test");
    assert.equal(await auth.actorFor(db, first1.token), null);
    await expectStatus(() => auth.login(db, { email: "tenant@example.com", password: "blue matatu 68" }, "test"), 401);
    assert.equal((await auth.login(db, { email: "tenant@example.com", password: "new kettle 28" }, "test")).user.name, "Test Tenant");

    // A 4-digit PIN chosen before passwords still signs in.
    await remove(db, "auth_limits");
    await update(db, "users", { email: "tenant@example.com" }, { pin_hash: await auth.hashSecret("6842") });
    assert.equal((await auth.login(db, { email: "tenant@example.com", password: "6842" }, "test")).user.role, "tenant");

    // The manager adds a tenant without an email, then adds it later. Emails can't be shared.
    const property = await logic.adminAction(db, admin, "/properties", { name: "Email Court" });
    const unit = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "1", rent: 4000 });
    const lease = await logic.adminAction(db, admin, "/leases", { unit_id: unit.id, name: "Late Email", phone: "0700000003", due_day: 5, start_date: "2026-11-01", deposit: 0 });
    assert.equal(lease.email, null);
    await expectStatus(() => logic.tenancyAction(db, admin, lease.id, "email", { email: "tenant@example.com" }), 409);
    await expectStatus(() => logic.tenancyAction(db, admin, lease.id, "email", { email: "nonsense" }), 400);
    await logic.tenancyAction(db, admin, lease.id, "email", { email: "Late@example.com" });
    code = await request("late@example.com");
    const late = await auth.register(db, { ...code, password: "blue matatu 68" }, "test");
    // Saving the same email again changes nothing; a new one ends the old access.
    await logic.tenancyAction(db, admin, lease.id, "email", { email: "late@example.com" });
    assert.ok(await auth.actorFor(db, late.token));
    await logic.tenancyAction(db, admin, lease.id, "email", { email: "new@example.com" });
    assert.equal(await auth.actorFor(db, late.token), null);
    await expectStatus(() => auth.login(db, { email: "late@example.com", password: "blue matatu 68" }, "test"), 401);
    await expectStatus(() => auth.login(db, { email: "new@example.com", password: "blue matatu 68" }, "test"), 401);

    // A tenant added with an email is emailed an activation code and link; the link's page shows
    // their email, and the code with a new password activates the account. It works once.
    await remove(db, "auth_limits");
    const room2 = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "2", rent: 4000 });
    const invited = await logic.adminAction(db, admin, "/leases", { unit_id: room2.id, name: "Invited Tenant", phone: "0700000005", email: "Invited@example.com", due_day: 5, start_date: "2026-11-01", deposit: 0 });
    delivery = undefined;
    assert.equal(await auth.sendInvitation(db, invited.id, "https://rent.example.com/"), "sent");
    assert.equal(delivery.to, "invited@example.com");
    assert.match(delivery.subject, /^\d{6} is your KodiRent activation code$/);
    assert.match(delivery.text, /Email Court, Room 2/);
    const activationCode = delivery.text.match(/activation code is: (\d{6})/)[1];
    const activationChallenge = delivery.text.match(/https:\/\/rent\.example\.com\/\?activate=([A-Za-z0-9_-]{43})/)[1];
    const invite = await first(db, "email_codes", { where: { challenge: activationChallenge } });
    assert.ok(invite.expires - Date.now() / 1000 > 71 * 3600);
    assert.deepEqual(await auth.activationEmail(db, { challenge: activationChallenge }, "test"), { email: "invited@example.com" });
    await expectStatus(() => auth.activationEmail(db, { challenge: "x".repeat(43) }, "test"), 404);
    const activated = await auth.register(db, { email: "invited@example.com", challenge: activationChallenge, code: activationCode, password: "red jacaranda 51" }, "test");
    assert.equal(activated.user.role, "tenant");
    await expectStatus(() => auth.activationEmail(db, { challenge: activationChallenge }, "test"), 404);
    // Once activated, or without an email, or on SMS only, nothing more is sent.
    assert.equal(await auth.sendInvitation(db, invited.id, "https://rent.example.com"), "skipped");
    assert.equal(await auth.sendInvitation(db, lease.id, "https://rent.example.com"), "sent");
    const room3 = await logic.adminAction(db, admin, "/units", { property_id: property.id, room: "3", rent: 4000 });
    const smsOnly = await logic.adminAction(db, admin, "/leases", { unit_id: room3.id, name: "Basic Phone", phone: "0700000006", email: "basic@example.com", sms_only: true, due_day: 5, start_date: "2026-11-01", deposit: 0 });
    assert.equal(await auth.sendInvitation(db, smsOnly.id, "https://rent.example.com"), "skipped");
    // A failed or unconfigured mailbox leaves the tenancy in place and no code behind.
    await remove(db, "email_codes");
    failDelivery = true;
    assert.equal(await auth.sendInvitation(db, lease.id, "https://rent.example.com"), "failed");
    failDelivery = false;
    delete process.env.MAIL_PASSWORD;
    assert.equal(await auth.sendInvitation(db, lease.id, "https://rent.example.com"), "not-configured");
    process.env.MAIL_PASSWORD = "test-password-never-sent";
    assert.equal(await db.email_codes.count(), 0);

    // Staff are invited by email.
    await expectStatus(() => logic.adminAction(db, admin, "/staff", { name: "No Email", phone: "0700000004", role: "caretaker" }), 400);
    assert.equal(await db.users.count({ where: { phone: "+254700000004" } }), 0);
    await logic.adminAction(db, admin, "/staff", { name: "Caretaker", phone: "0700000004", email: "care@example.com", role: "caretaker" });
    code = await request("care@example.com");
    assert.equal((await auth.register(db, { ...code, password: "blue matatu 68" }, "test")).user.role, "caretaker");
    // One more administrator can be invited, never a third. Only their emails offer administrator access.
    assert.deepEqual(await auth.isAdminEmail(db, { email: "ADMIN@example.com" }, "test"), { admin: true });
    assert.deepEqual(await auth.isAdminEmail(db, { email: "care@example.com" }, "test"), { admin: false });
    assert.deepEqual(await auth.isAdminEmail(db, { email: "nobody@example.com" }, "test"), { admin: false });
    assert.deepEqual(await auth.isAdminEmail(db, { email: "not an email" }, "test"), { admin: false });
    await logic.adminAction(db, admin, "/staff", { name: "Second Admin", phone: "0700000007", email: "second@example.com", role: "admin" });
    assert.deepEqual(await auth.isAdminEmail(db, { email: "second@example.com" }, "test"), { admin: true });
    await expectStatus(() => logic.adminAction(db, admin, "/staff", { name: "Third Admin", phone: "0700000008", email: "third@example.com", role: "admin" }), 409);
    assert.equal(await db.users.count({ where: { role: "admin" } }), 2);
    await expectStatus(() => logic.adminAction(db, admin, "/staff", { name: "Bad Role", phone: "0700000009", email: "bad@example.com", role: "tenant" }), 400);
    code = await request("second@example.com");
    if (live) await expectStatus(() => auth.register(db, { ...code, password: "blue matatu 68" }, "test"), 401);
    assert.equal((await auth.register(db, { ...code, password: "blue matatu 68", admin_password }, "test")).user.role, "admin");
    console.log(`Email sign-up, sign-in and password reset checks passed (${live ? "live password required" : "demo"}).`);
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
}
