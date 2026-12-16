// Downloads a model this plugin lists, into this plugin's own models folder. The only file in the plugin that talks to
// the network, and it never sees audio: it fetches model weights from the URL in the catalog, nothing else
// (tests/plugin.test.ts holds it to that). A person or an agent tool starts it, after seeing the size.
//
// Safe to stop at any point: bytes go to `<id>.part` (resumed with a Range request, or restarted when the server
// won't resume), the whole file is checked against the catalog's size and sha256, unpacked into a temp folder, and
// only then renamed into place. A half-done download never looks like a model.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat, truncate } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import type { CatalogEntry } from "./catalog.ts";

type Request = typeof httpsRequest;
type Response = Parameters<NonNullable<Parameters<Request>[2]>>[0];

export type DownloadState = "downloading" | "verifying" | "unpacking" | "done" | "failed";

export interface DownloadProgress {
  id: string;
  state: DownloadState;
  received: number;
  total: number;
  error?: string;
}

export interface DownloaderOptions {
  /** This plugin's models folder: `<PASEO_HOME>/dictation/models`. */
  dir: string;
  entry: (id: string) => CatalogEntry | undefined;
  onProgress?: (progress: DownloadProgress) => void;
  /** How often progress is reported while bytes arrive. */
  progressMs?: number;
  /** Tests only: plain http to 127.0.0.1, through this request function. Everything else is https. */
  loopbackRequest?: Request;
}

export interface Downloader {
  /** Starts (or resumes) a download and returns at once; `progress` follows it. */
  start(id: string): DownloadProgress;
  progress(): DownloadProgress[];
  /** Resolves when the download in flight for `id` ends (done or failed). */
  settled(id: string): Promise<DownloadProgress | undefined>;
  /** Deletes this plugin's copy of a model and any half-done download of it. Never touches Paseo's files. */
  remove(id: string): Promise<boolean>;
}

const REDIRECTS = 5;

export function createDownloader(options: DownloaderOptions): Downloader {
  const states = new Map<string, DownloadProgress>();
  const running = new Map<string, Promise<DownloadProgress>>();
  const temp = join(options.dir, ".downloads");
  const every = options.progressMs ?? 250;

  function report(progress: DownloadProgress, force = false) {
    states.set(progress.id, { ...progress });
    if (force) options.onProgress?.({ ...progress });
  }

  async function run(entry: CatalogEntry): Promise<DownloadProgress> {
    const progress: DownloadProgress = { id: entry.id, state: "downloading", received: 0, total: entry.bytes };
    report(progress, true);
    try {
      await mkdir(temp, { recursive: true, mode: 0o700 });
      const files = "archive" in entry.source
        ? [{ name: `${entry.id}.archive`, ...entry.source.archive }]
        : entry.source.files.map((file) => ({ ...file, name: join(entry.id, file.name) }));
      let before = 0;
      for (const file of files) {
        const part = join(temp, `${file.name}.part`);
        await mkdir(join(part, ".."), { recursive: true, mode: 0o700 });
        await fetchResumable(get(options.loopbackRequest), file.url, part, file.bytes, (bytes) => {
          progress.received = before + bytes;
          report(progress);
        }, every, () => options.onProgress?.({ ...progress }));
        progress.state = "verifying";
        report(progress, true);
        await verify(part, file.bytes, file.sha256);
        await rename(part, join(temp, file.name));
        before += file.bytes;
        progress.state = "downloading";
      }
      const target = join(options.dir, entry.folder);
      const staging = join(temp, `${entry.id}.unpack`);
      await rm(staging, { recursive: true, force: true });
      await mkdir(staging, { recursive: true, mode: 0o700 });
      if ("archive" in entry.source) {
        progress.state = "unpacking";
        report(progress, true);
        await untar(join(temp, `${entry.id}.archive`), staging);
        await rm(join(temp, `${entry.id}.archive`), { force: true });
      } else {
        await rename(join(temp, entry.id), join(staging, entry.folder));
      }
      const unpacked = await folderWithFiles(staging, entry);
      await rm(target, { recursive: true, force: true });
      await rename(unpacked, target);
      await rm(staging, { recursive: true, force: true });
      progress.state = "done";
      progress.received = entry.bytes;
      report(progress, true);
    } catch (error) {
      progress.state = "failed";
      progress.error = (error as Error).message;
      report(progress, true);
    }
    return progress;
  }

  return {
    start(id) {
      const entry = options.entry(id);
      if (!entry) throw new Error(`"${id}" isn't a model this plugin lists.`);
      const busy = [...running.keys()].find((other) => other !== id);
      if (busy) throw new Error(`${options.entry(busy)?.label ?? busy} is downloading; one download at a time.`);
      if (!running.has(id)) {
        const job = run(entry).finally(() => running.delete(id));
        running.set(id, job);
      }
      return { ...states.get(id)! };
    },
    progress: () => [...states.values()].map((progress) => ({ ...progress })),
    settled: async (id) => (running.has(id) ? running.get(id) : states.get(id)),
    async remove(id) {
      const entry = options.entry(id);
      if (!entry) throw new Error(`"${id}" isn't a model this plugin lists.`);
      if (running.has(id)) throw new Error(`${entry.label} is downloading; wait for it to finish.`);
      const target = join(options.dir, entry.folder);
      const had = await stat(target).then(() => true, () => false);
      await rm(target, { recursive: true, force: true });
      for (const leftover of [`${entry.id}.archive.part`, `${entry.id}.archive`, entry.id, `${entry.id}.unpack`]) await rm(join(temp, leftover), { recursive: true, force: true });
      states.delete(id);
      return had;
    },
  };
}

type Get = (url: string, headers: Record<string, string>) => Promise<Response>;

/** Fetches `url` into `part`, resuming from what's there; restarts when the server won't resume. */
async function fetchResumable(get: Get, url: string, part: string, total: number, onBytes: (bytes: number) => void, every: number, tick: () => void): Promise<void> {
  let have = await stat(part).then((info) => info.size, () => 0);
  if (have > total) { await truncate(part, 0); have = 0; }
  if (have === total) { onBytes(have); return; }
  const response = await get(url, have ? { Range: `bytes=${have}-` } : {});
  if (response.statusCode === 416) { response.resume(); await truncate(part, 0); return fetchResumable(get, url, part, total, onBytes, every, tick); }
  if (response.statusCode !== 200 && response.statusCode !== 206) {
    response.resume();
    throw new Error(`The download server answered ${response.statusCode}. Try again later.`);
  }
  const resumed = response.statusCode === 206 && have > 0;
  if (!resumed) { have = 0; await truncate(part, 0).catch(() => undefined); }
  let bytes = have;
  let last = 0;
  onBytes(bytes);
  // Settles only when `out` is closed, so every byte counted is on disk and no write lands after: a dropped
  // connection ends the file (flushing what's queued) instead of rejecting while the open and writes still wait in
  // libuv's queue (the busy-machine flake), and the size check below says it stopped early.
  await new Promise<void>((resolve, reject) => {
    const out = createWriteStream(part, { flags: resumed ? "a" : "w", mode: 0o600 });
    response.on("data", (data: Buffer) => {
      bytes += data.length;
      onBytes(bytes);
      const now = Date.now();
      if (now - last >= every) { last = now; tick(); }
    });
    response.on("error", () => { response.unpipe(out); out.end(); });
    out.on("error", reject);
    out.on("close", resolve);
    response.pipe(out);
  });
  tick();
  if (bytes < total) throw new Error("The download stopped early. Start it again to resume.");
}

/** A GET that follows redirects: https only, or plain http to 127.0.0.1 when a test hands in its own request. */
function get(loopback: Request | undefined): Get {
  const fetchOne = (url: string, headers: Record<string, string>, redirects: number): Promise<Response> => {
    const parsed = new URL(url);
    const local = parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && loopback;
    if (parsed.protocol !== "https:" && !local) return Promise.reject(new Error(`Models download over https only (${parsed.protocol}).`));
    const request = local ? loopback : httpsRequest;
    return new Promise((resolve, reject) => {
      const req = request(parsed.toString(), { headers: { "User-Agent": "paseo-dictation", ...headers } }, (response) => {
        const location = response.headers.location;
        if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && location) {
          response.resume();
          if (redirects <= 0) { reject(new Error("The download redirected too many times.")); return; }
          resolve(fetchOne(new URL(location, parsed).toString(), headers, redirects - 1));
          return;
        }
        resolve(response);
      });
      req.on("error", (error) => reject(new Error(`The download couldn't connect: ${error.message}`)));
      req.end();
    });
  };
  return (url, headers) => fetchOne(url, headers, REDIRECTS);
}

async function verify(path: string, bytes: number, sha256: string): Promise<void> {
  const size = (await stat(path)).size;
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(path).on("data", (data) => hash.update(data)).on("end", resolve).on("error", reject);
  });
  if (size !== bytes || hash.digest("hex") !== sha256) {
    await rm(path, { force: true });
    throw new Error("The downloaded file didn't match its checksum, so it was deleted. Start the download again.");
  }
}

function untar(archive: string, into: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", ["-xf", archive, "-C", into], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (data) => { stderr = (stderr + String(data)).slice(-500); });
    child.on("error", (error) => reject(new Error(`Couldn't unpack the model: ${error.message}`)));
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`Couldn't unpack the model (tar ${code}): ${stderr.trim()}`))));
  });
}

/** The unpacked folder that holds every file the model needs: the archive's own folder, or the staging folder. */
async function folderWithFiles(staging: string, entry: CatalogEntry): Promise<string> {
  const has = async (dir: string) => (await Promise.all(Object.values(entry.files).map((file) => stat(join(dir, file)).then(() => true, () => false)))).every(Boolean);
  const named = join(staging, entry.folder);
  if (await has(named)) return named;
  for (const child of await readdir(staging, { withFileTypes: true })) {
    if (child.isDirectory() && (await has(join(staging, child.name)))) return join(staging, child.name);
  }
  throw new Error(`The download didn't contain ${entry.label}'s files.`);
}
