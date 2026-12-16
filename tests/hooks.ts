import { after, before } from "node:test";

/**
 * File-wide setup whose cleanup always waits for it. With a name pattern that filters out every test, node starts a
 * file's root `after` while its `before` is still awaiting; a cleanup that read half-set variables threw, and what the
 * setup opened afterwards (a socket server, a connection) kept the process alive (12-15: six runs hung for 17 h).
 * `after` awaits the same setup (starting it if `before` never did), then closes exactly what it opened.
 * AGENTS.md "Test files always exit".
 */
export function fileSetup<T>(open: () => Promise<T>, close: (opened: T) => Promise<void>): void {
  let opened: Promise<T> | null = null;
  const start = () => (opened ??= open());
  before(async () => { await start(); });
  after(async () => { await close(await start()); });
}
