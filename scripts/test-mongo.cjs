const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { MongoMemoryReplSet } = require("mongodb-memory-server");
const path = require("node:path");

// Keep draining MongoDB's output while checks run; blocking the event loop with
// spawnSync can fill its stdout pipe and stall index creation during db push.
function runNode(args, env, inherit = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: path.resolve(__dirname, ".."), env,
      stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"], timeout: 120000,
    });
    let output = "";
    child.stdout?.on("data", (chunk) => { output += chunk; });
    child.stderr?.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(output || "MongoDB integration check failed or timed out."));
    });
  });
}

exports.runChecks = async function runChecks(checks) {
  let replica;
  try {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1 }, binary: { version: "8.0.17" } });
    for (const check of checks) {
      const uri = replica.getUri("kodirent_test_" + randomBytes(8).toString("hex"));
      const env = { ...process.env, DATABASE_URL: uri, KODIRENT_TEST_DATABASE_URL: uri };
      await runNode([require.resolve("prisma/build/index.js"), "db", "push", "--skip-generate"], env);
      await runNode([check.file, ...(check.args ?? [])], env, true);
    }
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { await replica?.stop(); }
};
