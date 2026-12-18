import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

// dictation-caps-its-runners (2026-12-18): the GitHub account's 20 concurrent jobs are shared by every repository of
// its owner. Dictation's verify holds at most two of them at once: job-level concurrency with `queue: max`, two slots.
const CAP = 2;
const wf = (name: string) => readFileSync(`.github/workflows/${name}`, "utf8");
/** Each job's id and its body (two-space job ids under `jobs:`). */
const jobs = (yaml: string) =>
  [...(yaml.split(/^jobs:\n/m)[1] ?? "").matchAll(/^  ([\w-]+):\n((?:(?: {4}.*)?\n)*)/gm)].map(([, id, body]) => ({ id: id!, body: body! }));
const jobGroup = (body: string) => body.match(/^ {4}concurrency:\n {6}group: (.+)\n {6}queue: max$/m)?.[1] ?? null;
const SLOTS = "paseo-dictation-runner-${{ matrix.os == 'macos-latest' && 'a' || 'b' }}";

test("dictation-caps-its-runners: verify takes one of two account-wide slots, PRs and pushes alike", () => {
  const verify = jobs(wf("verify.yml")).find((j) => j.id === "verify");
  assert.ok(verify, "verify.yml has job verify");
  assert.equal(jobGroup(verify.body), SLOTS, "job-level concurrency, queue: max, no per-run fallback");
  const oses = [...verify.body.matchAll(/^ {8}os: \[(.+)\]$/gm)].flatMap((m) => m[1]!.split(",").map((o) => o.trim()));
  const slots = new Set(oses.map((os) => (os === "macos-latest" ? "a" : "b")));
  assert.ok(slots.size <= CAP, `${slots.size} slots, at most ${CAP}`);
  assert.match(wf("verify.yml"), /^concurrency:\n {2}group: verify-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n {2}cancel-in-progress: true$/m, "a PR's newer push still replaces its own run");
});

test("dictation-caps-its-runners: every other workflow runs one at a time, and a new one must be counted", () => {
  assert.match(wf("publish-npm.yml"), /^concurrency:\n {2}group: npm-publish-\$\{\{ github\.repository \}\}\n {2}cancel-in-progress: false$/m, "one publish at a time");
  const workflows = readdirSync(".github/workflows").filter((f) => /\.ya?ml$/.test(f));
  assert.deepEqual(workflows.sort(), ["publish-npm.yml", "verify.yml"], "an uncounted workflow: give it a slot or count it here");
});
