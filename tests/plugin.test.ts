import { strict as assert } from "node:assert";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DictationService, parseLaunch, summarize } from "../server/service.ts";
import { describeRecording, dictationTools } from "../server/tools.ts";
import { joinPrompt, tail } from "../client/text.ts";
import { personMessageId } from "../shared/by-person.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => readFile(join(root, path), "utf8");
async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await files(path)));
    else if (/\.tsx?$/.test(entry.name)) out.push(path);
  }
  return out;
}

const stripComments = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("plugin", () => {
  test("every RPC and subscription name passes the SDK's own check (Paseo refuses the plugin at install otherwise)", async () => {
    // Loading the contracts runs @getpaseo/plugin's defineRpc/defineSubscription, which throw on a bad name (lowercase,
    // digits, ".", "_", "-"): 'dictation.queueWatch' passed every test and failed only at install (2026-12-15).
    const contracts = await import("../shared/contracts.ts");
    const { defineRpc, defineSubscription } = await import("@getpaseo/plugin");
    const defined = Object.entries(contracts).filter(([, value]) => value && typeof value === "object" && typeof (value as { name?: unknown }).name === "string" && "input" in (value as object));
    assert.ok(defined.length >= 10, "found the contracts");
    for (const [key, value] of defined) {
      const contract = value as { name: string; output?: unknown; event?: unknown };
      // Again through the SDK, so a contract made some other way is checked too, and the rule can't drift from install.
      assert.doesNotThrow(() => ("event" in contract ? defineSubscription(contract as never) : defineRpc(contract as never)), `${key}: "${contract.name}"`);
      assert.equal(contract.name, contract.name.trim(), `${key}: no spaces around the name`);
    }
  });

  test("manifest and package agree, and every listed image exists", async () => {
    const manifest = JSON.parse(await read("paseo-plugin.json"));
    const pkg = JSON.parse(await read("package.json"));
    assert.equal(manifest.id, "dictation");
    assert.equal(pkg.name, "paseo-dictation");
    for (const media of manifest.media) await readFile(join(root, media));
    await readFile(join(root, manifest.icon));
  });

  test("every RPC and subscription name is one Paseo accepts (lowercase, as Paseo's plugin-process checks)", async () => {
    const modules = [await import("../shared/contracts.ts"), await import("../shared/paseo-dictation.ts")];
    const names = modules.flatMap((mod) => Object.values(mod).filter((value): value is { name: string } => typeof value === "object" && value !== null && typeof (value as { name?: unknown }).name === "string").map((value) => value.name));
    assert.ok(names.length >= 14, `found ${names.length}`);
    for (const name of names) assert.match(name, /^[a-z][a-z0-9._-]*$/, name);
  });

  test("the core imports only node: modules and its own files, never Paseo", async () => {
    for (const file of await files("server/dictation-core")) {
      const source = await read(file);
      for (const [, spec] of source.matchAll(/from "([^"]+)"/g)) assert.ok(spec.startsWith("node:") || spec.startsWith("./") || spec === "../../shared/audio.ts", `${file} imports ${spec}`);
    }
  });

  test("the UI never says \"host\": it names the host by its label", async () => {
    // Words a person reads (strings and JSX text in client/), comments stripped. "host" stays fine in code and in
    // agent tool text; on screen the host is "dev-box" (its Paseo label) or "this Mac".
    for (const file of await files("client")) {
      const source = (await read(file)).replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
      const said = source.match(/\b(?:this|its|the|your|a|on|to) host\b/i);
      assert.equal(said, null, `${file} says "${said?.[0]}" on screen`);
    }
    // Paseo shows the manifest's description and OVERVIEW.md on the plugin's page.
    const manifest = JSON.parse(await read("paseo-plugin.json"));
    for (const [name, words] of [["paseo-plugin.json", manifest.description], ["OVERVIEW.md", await read("OVERVIEW.md")]]) assert.doesNotMatch(words, /\b(?:this|its|your|the|on|to) host\b/i, name);
  });

  test("RPCs keep their contract's types: no cast around useRpc", async () => {
    // A cast once let the setting be read with no input; Paseo refused it and every setting read as Auto.
    for (const file of await files("client")) assert.doesNotMatch(await read(file), /useRpc\([^)]*\)\s*as\b/, file);
  });

  test("touch targets: every Button and IconButton takes the layout's compact (44 px on phones)", async () => {
    for (const file of await files("client")) {
      for (const [element] of (await read(file)).matchAll(/<(?:Button|IconButton)\b[\s\S]*?\/>/g)) assert.match(element, /\bcompact\b/, `${file}: ${element.slice(0, 80)}`);
    }
  });

  // Paseo's phone app can't save a file from a plugin: a Download button there would do nothing. Every place that
  // offers one asks canSaveFiles() first (the recording stays in Settings → Dictation, and dictation_wav for agents).
  test("Download is offered only where a file can be saved", async () => {
    for (const file of await files("client")) {
      if (file.endsWith("web.ts")) continue;
      const source = await read(file);
      if (/downloadFile\(/.test(source)) assert.match(source, /canSaveFiles\(\)/, `${file} offers Download without asking canSaveFiles()`);
      // A piece that only draws the button (the live bar's queued rows) takes the handler as optional, and its caller asks.
      if (/label="Download the recording/.test(source) && !/canSaveFiles\(\)/.test(source)) {
        assert.match(source, /onDownload(\?:|: [^;]*\| null)/, `${file} draws a recording Download whose handler isn't optional`);
      }
    }
  });

  test("DOM access stays in client/web.ts", async () => {
    for (const file of await files("client")) {
      if (file.endsWith("web.ts")) continue;
      const source = await read(file);
      assert.doesNotMatch(source, /\b(document|window|navigator|indexedDB)\./, file);
    }
  });

  /**
   * The only files allowed network code, each with why, the one import it may use, and its own checks. Everything
   * else fails on fetch, node:http(s), XMLHttpRequest or WebSocket (AGENTS.md: local only, never audio off the host).
   */
  const NETWORK_EXCEPTIONS: { file: string; why: string; allowedImport: string; check: (source: string) => void }[] = [
    {
      file: "server/endpoint.ts",
      why: "Use for Paseo's dictation: listens on 127.0.0.1 for Paseo's daemon on this host; never calls out.",
      allowedImport: 'import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";',
      check(source) {
        assert.match(source, /export const LOOPBACK = "127\.0\.0\.1";/);
        assert.deepEqual([...source.matchAll(/\.listen\(([^)]*)\)/g)].map((m) => m[1]), ["options.port, LOOPBACK, ("]);
        assert.doesNotMatch(source, /\b(request|get|connect)\(\s*\{|https?\.request|node:net"|node:dgram"|node:tls"|\bfetch\(/);
      },
    },
    {
      file: "server/dictation-core/download.ts",
      why: "Models: downloads the weights the catalog lists, over https; never sees audio.",
      allowedImport: 'import { request as httpsRequest } from "node:https";',
      check(source) {
        for (const [, spec] of source.matchAll(/from "([^"]+)"/g)) assert.ok(spec.startsWith("node:") || spec === "./catalog.ts", `imports ${spec}: it may only see the model list`);
        assert.doesNotMatch(source, /node:(net|dgram|tls|http)"|\bfetch\(|\.listen\(/);
        assert.doesNotMatch(stripComments(source), /\b(pcm|wav|audio|chunk|recording)s?\b/i, "never handles audio");
        assert.match(source, /protocol !== "https:" && !local/, "https only, plain http only to 127.0.0.1 in tests");
      },
    },
    {
      file: "server/dictation-core/socket.ts",
      why: "The socket for other plugins (docs/socket.md): a Unix socket file on this host; never calls out.",
      allowedImport: 'import { connect, createServer, type Server, type Socket } from "node:net";',
      check(source) {
        assert.deepEqual([...source.matchAll(/\.listen\(([^,)]*)/g)].map((m) => m[1]), ["path"], "listens on a socket file only, never a port");
        assert.deepEqual([...source.matchAll(/\bconnect\(([^)]*)\)/g)].map((m) => m[1]), ["path"], "connects only to its own socket file");
      },
    },
    {
      file: "server/soniox.ts",
      why: "The Soniox cloud engine (Q300): audio goes to Soniox only when the person saved its key; one fixed host.",
      allowedImport: "const SocketClass = globalThis.WebSocket;",
      check(source) {
        for (const [, spec] of source.matchAll(/from "([^"]+)"/g)) assert.equal(spec, "./dictation-core/cloud.ts", `imports ${spec}: it only sees what the core hands it`);
        assert.match(source, /url: "wss:\/\/stt-rt\.soniox\.com\/transcribe-websocket"/, "the fixed Soniox address");
        assert.ok(source.includes(String.raw`if (!/^wss:\/\/stt-rt\.soniox\.com\//.test(url) && !/^ws:\/\/127\.0\.0\.1:\d+\//.test(url))`), "another address only on 127.0.0.1 (tests)");
        assert.match(source, /\["soniox-api-key", key\]/, "the key travels in the subprotocol, never in a message");
        assert.doesNotMatch(source, /api_key/, "never the key in a message");
        for (const [call] of source.matchAll(/\blog\(([^;]*)\);/g)) for (const [, value] of call.matchAll(/\$\{([^}]*)\}/g)) assert.match(value!, /\.length$/, `logs never carry the key, audio or words: ${call}`);
      },
    },
  ];

  test("no network calls with audio: no fetch, http or sockets outside the listed exceptions", async () => {
    for (const file of [...(await files("server")), ...(await files("client")), ...(await files("shared"))]) {
      const source = await read(file);
      const exception = NETWORK_EXCEPTIONS.find((entry) => entry.file === file);
      const rest = exception ? source.split(exception.allowedImport).join("") : source;
      assert.doesNotMatch(rest, /\bfetch\b|node:(https?|net|tls|dgram|http2)"|XMLHttpRequest|\bWebSocket\b|\bEventSource\b/, file);
    }
  });

  for (const exception of NETWORK_EXCEPTIONS) {
    test(`network exception ${exception.file} stays within its rules (${exception.why})`, async () => {
      const source = await read(exception.file);
      assert.equal(source.split(exception.allowedImport).length, 2, "the allowed import appears exactly once");
      exception.check(source);
    });
  }

  test("only the service hands work to the model download, so it never gets audio", async () => {
    for (const file of [...(await files("server")), ...(await files("client")), ...(await files("shared"))]) {
      if (file === "server/dictation-core/download.ts" || file === "server/service.ts") continue;
      assert.doesNotMatch(await read(file), /download\.ts"/, `${file} imports the model download`);
    }
  });

  test("summaries say when a recording is deleted, and only then", () => {
    const base = { id: "abcdef12", createdAt: 0, updatedAt: 0, total: 1, chunks: [{ seq: 0, bytes: 64_000, state: "done" as const, text: "hi", attempts: 1 }], text: "hi", source: "composer" };
    assert.equal(summarize({ ...base, state: "done" }).deletesAt, undefined);
    assert.equal(summarize({ ...base, state: "done", insertedAt: 1000 }).deletesAt, 1000 + 24 * 3_600_000);
    assert.equal(summarize({ ...base, state: "done" }).seconds, 2);
  });

  test("agent tool text is plain and short", () => {
    const line = describeRecording({ id: "abcdef12", createdAt: Date.UTC(2026, 0, 2, 3, 4), state: "failed", text: "", seconds: 12, pending: 0, source: "composer", error: "The speech engine stopped." });
    assert.equal(line, "- abcdef12 · 2026-01-02 03:04 UTC · 12s · couldn't be transcribed (audio saved) (The speech engine stopped.)");
  });

  test("the live line keeps the newest words", () => {
    assert.equal(tail("short"), "short");
    const long = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen";
    const shown = tail(long, 30);
    assert.ok(shown.startsWith("…") && shown.endsWith("fifteen") && shown.length <= 30);
  });

  test("sent text follows what was already typed, with one space", () => {
    assert.equal(joinPrompt("", "hello"), "hello");
    assert.equal(joinPrompt("Yes, and", "ship it"), "Yes, and ship it");
    assert.equal(joinPrompt("Yes, and ", "ship it"), "Yes, and ship it");
    assert.equal(joinPrompt("line one\n", "two"), "line one\ntwo");
  });

  test("dictation_send sends a recording's text to an agent, as Send on the live bar does", async () => {
    const home = await mkdtemp(join(tmpdir(), "dictation-send-"));
    const service = new DictationService({ home, engine: { transcribe: async () => "deploy the fix" } });
    const sent: Array<[string, string]> = [], ids: string[] = [];
    let lost = false;
    const paseo = { agents: { ref: (agent: string) => ({ send: async (text: string, options?: { messageId?: string }) => { sent.push([agent, text]); ids.push(options?.messageId ?? ""); if (lost) throw new Error("no answer"); } }) } };
    try {
      await service.start();
      const rec = await service.core.start({ id: "abcdef9999" });
      await service.core.addChunk(rec.id, 0, new Uint8Array(32).fill(7));
      await service.core.finish(rec.id, 1);
      for (let i = 0; i < 200 && service.core.get(rec.id)?.state !== "done"; i++) await new Promise((r) => setTimeout(r, 5));
      const tool = dictationTools(service).find((candidate) => candidate.name === "dictation_send")!;
      const result = await tool.execute({ id: rec.id, agentId: "agent-42" }, { paseo } as never);
      assert.deepEqual(sent, [["agent-42", "deploy the fix"]]);
      assert.match(result.text ?? "", /Sent/);
      assert.match(ids[0]!, /^by-person:[0-9a-f-]{36}$/, "the id says a person wrote it (`says-who-wrote-it`)");
      lost = true;
      await assert.rejects(Promise.resolve(tool.execute({ id: rec.id, agentId: "agent-42" }, { paseo } as never)), /no answer/);
      lost = false;
      await tool.execute({ id: rec.id, agentId: "agent-42" }, { paseo } as never);
      await tool.execute({ id: rec.id, agentId: "agent-42" }, { paseo } as never);
      assert.equal(ids[2], ids[1], "a repeat after a lost answer keeps its id, so Paseo can't take it twice");
      assert.equal(new Set(ids).size, 3, "a send asked for again after it arrived is a new message");
      assert.ok(service.require(rec.id).insertedAt, "the 24 h clock starts, as when the text goes in a box");
      await assert.rejects(Promise.resolve(tool.execute({ id: "abcdef0000", agentId: "agent-42" }, { paseo } as never)));
    } finally {
      await service.stop();
    }
    await rm(home, { recursive: true, force: true });
  });

  test("Send on the live bar says in the message id that a person wrote it", async () => {
    const mic = await read("client/mic.tsx");
    assert.match(mic, /\.send\(joinPrompt\(before, value\), \{ messageId: personMessageId\(\) \}\)/);
    assert.match(personMessageId(), /^by-person:[0-9a-f-]{36}$/);
    assert.notEqual(personMessageId(), personMessageId());
  });

  test("the launch prefix takes JSON or words", () => {
    assert.equal(parseLaunch(""), undefined);
    assert.deepEqual(parseLaunch("nice -n 5"), ["nice", "-n", "5"]);
    assert.deepEqual(parseLaunch('["systemd-run","--user","--scope"]'), ["systemd-run", "--user", "--scope"]);
    assert.throws(() => parseLaunch("[1]"));
  });

  test("the service runs end to end with a stand-in engine, and its status names the problem when there's no model", async () => {
    const home = await mkdtemp(join(tmpdir(), "dictation-service-"));
    const service = new DictationService({ home, serveSocket: true, engine: { transcribe: async () => "hello" } });
    try {
      await service.start();
      const rec = await service.core.start({ id: "abcdef1234" });
      await service.core.addChunk(rec.id, 0, new Uint8Array(32).fill(7));
      await service.core.finish(rec.id, 1);
      for (let i = 0; i < 200 && service.core.get(rec.id)?.state !== "done"; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(service.require(rec.id).text, "hello");
      const status = await service.status();
      assert.match(status.problem ?? "", /No local speech model/);
      assert.ok(status.socket?.endsWith("engine.sock"));
      assert.ok((await service.exportWav(rec.id)).endsWith(".wav"));
    } finally {
      await service.stop();
    }
    await rm(home, { recursive: true, force: true });
  });
});
