import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

// Every test file exits on its own, even when a name pattern filters out all its tests. Node then runs a file's
// root-level `after` while its `before` is still awaiting: setup opened after cleanup ran (a socket server, a
// connection, a timer) kept the process alive. On 12-15 six filtered runs hung for 17 h (AGENTS.md "Test files
// always exit").
const here = new URL(".", import.meta.url).pathname;
const LIMIT_MS = 20_000;

/** A fresh runner: inside `node --test`, NODE_TEST_CONTEXT makes a child report to this one instead of running on its own. */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runFiltered(file: string): Promise<{ code: number | null; ms: number; output: string }> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", "--experimental-strip-types", "--test-name-pattern=^matches no test at all$", join(here, file)], { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), LIMIT_MS);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, ms: Date.now() - started, output }); });
  });
}

test("every test file exits by itself when a name pattern filters out all its tests", { timeout: 120_000 }, async () => {
  const files = (await readdir(here)).filter((file) => file.endsWith(".test.ts") && file !== "exits.test.ts").sort();
  const stuck: string[] = [];
  const queue = [...files];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let file = queue.shift(); file; file = queue.shift()) {
      const run = await runFiltered(file);
      if (run.code !== 0) stuck.push(`${file}: ${run.code === null ? `still running after ${LIMIT_MS / 1000} s` : `exit ${run.code}`}\n${run.output.slice(-400)}`);
    }
  }));
  assert.deepEqual(stuck, []);
});
