// Generates the salt:hash value for ADMIN_PASSWORD_HASH (same format as the Python API).
import { randomBytes, scryptSync } from "node:crypto";
import { createInterface } from "node:readline/promises";

const rl = createInterface({ input: process.stdin, output: process.stdout });
const password = await rl.question("Administrator password (12+ characters): ");
const repeat = await rl.question("Repeat password: ");
rl.close();
if (password.length < 12) {
  console.error("Use at least 12 characters.");
  process.exit(1);
}
if (password !== repeat) {
  console.error("The passwords differ.");
  process.exit(1);
}
const salt = randomBytes(16);
const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
console.log(`${salt.toString("hex")}:${hash.toString("hex")}`);
