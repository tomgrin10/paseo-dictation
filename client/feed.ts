// One watch per host in each app window: the line of recordings and the dictation settings, pushed by the server when
// they change. Every mic, bar and settings row reads it here, so more open chats don't mean more calls. There is no
// timer while the watch is up; when it can't open or ends, it's opened again, at most a minute apart. No React;
// tests/feed.test.ts.
import type { PluginSubscribeOptions, PluginSubscriptionHandle } from "@getpaseo/plugin/client";
import { queueSubscription, type DictationSettings, type QueueItem } from "../shared/contracts.ts";
import { plainError } from "./errors.ts";

export interface FeedEvent { items: QueueItem[]; settings?: DictationSettings }
export type OpenFeed = (contract: typeof queueSubscription, input: Record<string, never>, onEvent: (event: FeedEvent) => void, options: PluginSubscribeOptions) => PluginSubscriptionHandle;

/** What the feed keeps the host's line in (client/merged.ts). */
export interface HostLine { setHost(items: readonly QueueItem[]): void }

export interface FeedOptions {
  /** How long the watch stays after its last reader: moving between chats takes one mic down before the next is up. */
  lingerMs?: number;
  retryMs?: (attempt: number) => number;
}

export class HostFeed {
  settings: DictationSettings | undefined;
  /** Why the settings couldn't be read or changed; the last good ones stay. */
  error: string | null = null;
  /** Bumps on every change of the settings or the error, for useSyncExternalStore. */
  revision = 0;
  private readonly open: OpenFeed;
  private readonly lingerMs: number;
  private readonly retryMs: (attempt: number) => number;
  private readonly listeners = new Set<() => void>();
  private items: QueueItem[] | null = null;
  private line: HostLine | null = null;
  private readers = 0;
  private attempt = 0;
  private stopped = false;
  private watch: PluginSubscriptionHandle | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(open: OpenFeed, options: FeedOptions = {}) {
    this.open = open;
    this.lingerMs = options.lingerMs ?? 5_000;
    this.retryMs = options.retryMs ?? ((attempt) => Math.min(60_000, 1_000 * 2 ** attempt));
  }

  /** Keeps the watch open until the returned function is called (once; calling it again does nothing). */
  retain(): () => void {
    let held = true;
    if (++this.readers === 1) this.resume();
    return () => {
      if (!held) return;
      held = false;
      if (--this.readers === 0) this.after(this.lingerMs, () => this.end());
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** Where the host's line goes. Every mic of a host shares one, so attaching the same one again does nothing. */
  attach(line: HostLine): void {
    if (this.line === line) return;
    this.line = line;
    if (this.items) line.setHost(this.items);
  }

  /** The server's answer to a change made here, or why it failed. */
  publish(settings: DictationSettings | undefined, error: string | null = null): void {
    this.settings = settings ?? this.settings;
    this.error = error;
    this.revision++;
    for (const listener of [...this.listeners]) listener();
  }

  /** The plugin is unloading. */
  stop(): void {
    this.stopped = true;
    this.end();
  }

  private after(ms: number, run: () => void): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; run(); }, ms);
  }

  private end(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const watch = this.watch;
    this.watch = null;
    this.attempt = 0;
    watch?.();
  }

  private resume(): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.watch) return;
    let mine: PluginSubscriptionHandle | null = null;
    let over = false;
    const lost = (error?: unknown) => {
      if (over) return;
      over = true;
      // Released here, or replaced: nothing to do. (`mine` is null when it ended before `open` returned.)
      if (mine && this.watch !== mine) return;
      this.watch = null;
      if (error) this.publish(undefined, plainError(error));
      if (this.readers > 0 && !this.stopped) this.after(this.retryMs(this.attempt++), () => this.resume());
    };
    try {
      mine = this.open(queueSubscription, {}, (event) => {
        if (over || (mine && this.watch !== mine)) return;
        this.attempt = 0;
        this.items = event.items;
        this.line?.setHost(event.items);
        if (event.settings) this.publish(event.settings);
      }, { onClosed: ({ error }) => lost(error) });
    } catch (error) {
      lost(error);
      return;
    }
    if (over) return;
    this.watch = mine;
    mine.ready.catch(lost);
  }
}
