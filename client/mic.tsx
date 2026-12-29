import { useActionHandler, useActionScope, useComposer, useComposers, usePaseo, useRpc, useSubscription, type AgentRef, type PluginChatFooterItemProps, type PluginComposer, type PluginComposerItemProps, type PluginNewWorkspaceItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Animated, Text, useWindowDimensions, View } from "react-native";
import { personMessageId } from "../shared/by-person.ts";
import { base64ToBytes } from "../shared/audio.ts";
import { cancelRpc, chunkRpc, claimRpc, fallbackRpc, finishRpc, insertedRpc, parkRpc, retryRpc, startRpc, statusRpc, streamRpc, targetKey, transcribeOnGetRpc, warmRpc, watchSubscription, wavRpc, type DictationEventInfo, type QueueItem, type TranscribeOn } from "../shared/contracts.ts";
import { chooseWhere, deviceName, findThisDevice, isRegistered, onCopiesChange, savedSetting } from "./devices";
import { watchDeviceLine, type LineItem, type QueueApi } from "./across.ts";
import { MergedLine } from "./merged.ts";
import { Router, type HostApi, type Where } from "./route";
import { canRecord, openMic } from "./capture";
import { barParts, micButton, stackBar } from "./placement";
import { Button, IconButton, text } from "./kit";
import { Spinner } from "./motion";
import { Clock, Landing, LevelDot, LiveWords, Meter, Notes, QueuedRows, Shell, useLanding, type Note } from "./bar";
import type { Destination, LandedItem } from "./line.ts";
import { doneFraction } from "./wave.ts";
import { DictationSession, randomId, type SendResult, type SessionView } from "./session";
import { clock, joinPrompt } from "./text";
import type { Theme } from "./theme";
import { useFeed } from "./feed-context";
import { BarMenu, MenuButton, useDictationSettings } from "./models";
import { fallbackWords } from "./choices";
import { WatchLeases, type Lease } from "./watch";
import { canSaveFiles, captureEnter, desktopHost, downloadFile, insertNearBox, mirror, paneHasAttachments, TOOLBAR_MIC, ownSetupLine, watchRailWidth, watchToolbarMic, whenOnline, whenPageHides } from "./web";

export const TOGGLE_ACTION = "toggle";
export const CANCEL_ACTION = "cancel";
/** Enter while recording: send the text, like Paseo's own dictation. */
export const SEND_ACTION = "send";
const ATTACHMENTS_STAY = "Added to the box with your attachments. Press Enter to send.";
export const RECORDING_SCOPE = "recording";


function Watch({ id, onEvent }: { id: string; onEvent: (event: DictationEventInfo) => void }) {
  useSubscription(watchSubscription, { id }, onEvent);
  return null;
}

/** A recording's events, once per window however many views ask (client/watch.ts): only the lease holder subscribes. */
function SharedWatch({ entry, id }: { entry: Shared; id: string }) {
  const [lease, setLease] = useState<Lease | null>(null);
  useEffect(() => {
    const claimed = entry.watches.claim(id);
    setLease(claimed);
    return () => claimed.release();
  }, [entry, id]);
  useSyncExternalStore((listener) => entry.watches.subscribe(listener), () => entry.watches.revision, () => entry.watches.revision);
  return lease && lease.id === id && entry.watches.holds(lease) ? <Watch id={id} onEvent={(event) => entry.session.apply(event)} /> : null;
}

type Api = HostApi;
interface Shared {
  session: DictationSession;
  /** Picks where each recording is transcribed: this computer's copy or this host (client/route.ts). */
  router: Router;
  api: { current: Api | null };
  /** The "Transcribe on" setting, read from this host when a recording starts. */
  setting: { current: ((input: Record<string, never>) => Promise<{ transcribeOn: TranscribeOn }>) | null };
  label: { current: string };
  /** The text box the recording started from. */
  target: { current: PluginComposer | null };
  /** A box to fall back on when that one is gone (the chat footer's agent). */
  fallback: { current: PluginComposer | null };
  views: number;
  /** One watch per recording in this window, shared by the mic button and the bar. */
  watches: WatchLeases;
  /**
   * The line of stopped recordings across the host and this computer's copy (client/merged.ts), and the boxes in this
   * window it can deliver to.
   */
  merged: MergedLine;
  lineApi: { current: QueueApi | null };
  /** This computer's copy while it's registered and isn't the host itself; its name for a row ("this Mac"). */
  device: { current: { api: QueueApi & { wav(input: { id: string }): Promise<{ wav: string; name: string }> }; label: string } | null };
  destinations: Map<string, Destination>;
  /** The chat footer's pencil, so the toolbar mic in a chat stops into that chat too. */
  chatStop: { current: (() => void) | null };
  /** That chat's line name, so a recording started from the toolbar mic there ends into it too. */
  chatTarget: { current: string | null };
  /** Where the live recording goes if the mic ends on its own (as "edit"); set at each start. */
  endTarget: { current: string | null };
  /** The New workspace screen's box, kept by its toolbar mic while that's mounted (phones fold it into a sheet). */
  newBox: { current: PluginComposer | null };
  /** The recording started from the New workspace screen's own mic (phones), so that screen's bar shows it. */
  onNewWorkspace: { current: boolean };
}
/** One session per host, shared by the toolbar mic, the features-sheet row and the chat footer bar. */
const shared = new Map<string, Shared>();

/**
 * Puts a recording's text in a box: at the cursor, or after the draft for a recording an earlier page left (after a
 * reload the cursor is at the start of the restored draft, so the cursor would glue it in front: "eyes.Yes, and").
 */
function place(entry: Shared, box: PluginComposer | null, value: string, id: string): boolean {
  return entry.session.fromEarlierPage(id) ? appendTo(box, value) : insertInto(box, value);
}

/** After what the box holds, a space or a line apart. */
function appendTo(box: PluginComposer | null, value: string): boolean {
  if (!box) return false;
  try {
    box.setPrompt(joinPrompt(box.prompt, value));
    return true;
  } catch {
    return false;
  }
}

function insertInto(box: PluginComposer | null, value: string): boolean {
  if (!box) return false;
  try {
    const before = box.prompt;
    box.insertText(joinPrompt(before, value).slice(before.length));
    return true;
  } catch {
    return false;
  }
}

function sharedFor(hostId: string): Shared {
  let entry = shared.get(hostId);
  if (entry) return entry;
  const api: Shared["api"] = { current: null };
  const setting: Shared["setting"] = { current: null };
  const label: Shared["label"] = { current: hostId };
  const target: Shared["target"] = { current: null };
  const fallback: Shared["fallback"] = { current: null };
  const lineApi: Shared["lineApi"] = { current: null };
  const device: Shared["device"] = { current: null };
  const destinations = new Map<string, Destination>();
  let session: DictationSession | null = null;
  let router: Router | null = null;
  const merged = new MergedLine({
    owner: randomId(),
    host: () => lineApi.current,
    device: () => device.current?.api ?? null,
    pending: () => router?.pending() ?? [],
    destinations: () => [...destinations.values()],
  });
  // This computer's line, while its copy is registered. Not when the message box's host is this computer: that's
  // the same line, already watched.
  void desktopHost().then((desktop) => {
    if (!desktop || desktop.serverId === hostId) return;
    watchDeviceLine(desktop, (items) => {
      const copy = items ? findThisDevice(desktop) : null;
      device.current = copy ? { api: copy.engine, label: deviceName(copy.device.platform) } : null;
      merged.setDevice(items);
    });
  }, () => undefined);
  router = new Router({
    host: () => api.current,
    hostLabel: () => label.current,
    async choose() {
      const desktop = await desktopHost();
      const saved = await savedSetting(setting.current);
      const hostIsThisDevice = Boolean(desktop?.serverId && desktop.serverId === hostId);
      // The host's cloud engine is on (its status names it): Auto goes to the host, the only one holding the key.
      const hostCloud = saved === "auto" && !hostIsThisDevice && desktop ? Boolean((await api.current?.status?.({}).catch(() => null))?.cloud) : false;
      return chooseWhere({ setting: saved, copy: findThisDevice(desktop), hostIsThisDevice, hostLabel: label.current, desktop, hostCloud });
    },
    isRegistered: (copy) => isRegistered(copy),
    onCopiesChange: (listener) => onCopiesChange(listener),
    emit: (event) => session?.apply(event),
  });
  session = new DictationSession({
    host: hostId,
    // Every stopped recording joins its copy's line, this Mac's or the host's: you can record the next one at once,
    // and the merged line delivers them in the order you spoke (client/merged.ts).
    queue: true,
    endTarget: () => entry?.endTarget.current ?? null,
    api: router,
    openMic,
    mirror,
    insert: (value) => insertInto(target.current, value) || insertInto(fallback.current, value),
  });
  entry = { session, router, api, setting, label, target, fallback, views: 0, watches: new WatchLeases(), merged, lineApi, device, destinations, chatStop: { current: null }, chatTarget: { current: null }, endTarget: { current: null }, newBox: { current: null }, onNewWorkspace: { current: false } };
  shared.set(hostId, entry);
  // Never only in memory when a phone freezes the page; parts an earlier page left go to the host by themselves.
  whenPageHides(() => entry!.session.persist());
  whenOnline(() => void entry!.session.recover());
  return entry;
}

/** Mounts one view of the shared session: keeps its RPCs fresh, and stops a recording nobody can see any more. */
function useShared(host: { id: string; label: string }): { entry: Shared; view: SessionView; where: Where; wav: (input: { id: string }) => Promise<{ wav: string; name: string }> } {
  const entry = sharedFor(host.id);
  entry.api.current = {
    start: useRpc(startRpc), chunk: useRpc(chunkRpc), finish: useRpc(finishRpc), cancel: useRpc(cancelRpc),
    retry: useRpc(retryRpc), inserted: useRpc(insertedRpc), warm: useRpc(warmRpc), wav: useRpc(wavRpc),
    stream: useRpc(streamRpc), status: useRpc(statusRpc),
  };
  entry.setting.current = useRpc(transcribeOnGetRpc);
  entry.label.current = useHostLabel(host);
  const claim = useRpc(claimRpc);
  const fallback = useRpc(fallbackRpc);
  const inserted = useRpc(insertedRpc);
  const park = useRpc(parkRpc);
  const cancel = useRpc(cancelRpc);
  const retry = useRpc(retryRpc);
  entry.lineApi.current = { claim, fallback, inserted, park, cancel, retry };
  // The host's line, over the window's one watch however many mics are up: it sends the line first, then every change.
  const feed = useFeed();
  useEffect(() => feed.attach(entry.merged), [feed, entry]);
  const view: SessionView = useSyncExternalStore((listener) => entry.session.subscribe(listener), () => entry.session.state, () => entry.session.state);
  useSyncExternalStore((listener) => entry.router.subscribe(listener), () => entry.router.revision, () => entry.router.revision);
  const where = entry.router.where(view.id);
  const wav = (input: { id: string }) => entry.router.wav(input);
  // Once per page, when the host is reachable: send what an earlier page left on this device (the line delivers it).
  useEffect(() => { void entry.session.recover(); }, [entry]);
  useEffect(() => {
    entry.views++;
    return () => {
      entry.views--;
      // Leaving mid-recording never drops audio: stop, and the text goes in (or waits in Settings).
      setTimeout(() => { if (entry.views === 0 && entry.session.state.phase === "recording") void entry.session.stop(); }, 500);
    };
  }, [entry]);
  return { entry, view, where, wav };
}

/** The host's label, or "this Mac" when the message box's host is the computer the app runs on. */
const thisDeviceLabel = new Map<string, string>();
function useHostLabel(host: { id: string; label: string }): string {
  const [, rerender] = useState(0);
  useEffect(() => {
    if (thisDeviceLabel.has(host.id)) return;
    void desktopHost().then((desktop) => {
      thisDeviceLabel.set(host.id, desktop?.serverId === host.id ? deviceName(desktop.platform) : "");
      rerender((n) => n + 1);
    });
  }, [host.id]);
  return thisDeviceLabel.get(host.id) || host.label;
}

/**
 * What the mobile work adds to the session view (the mic ending on its own, offline, recordings only on this device).
 * Optional here so the bar builds before that lands; the names are the session's own.
 */
type Mobile = { ended?: string | null; offline?: boolean; unsaved?: boolean; local?: { id: string; seconds: number; since: number }[] };
/** The mobile work's own words (#10), so the live bar, the stopped row and its note match. */
const OFFLINE = "Saved on this device. It's sent when you're back online.";
/** Offline with a part this device couldn't keep (SessionView.unsaved): never claim it's saved. */
const UNSAVED = "Couldn't save on this device. Keep this page open until you're back online.";

/** The notes a box shows above its lines: why the mic stopped, and recordings still only on this device. */
function notesFor(view: SessionView & Mobile, session: DictationSession): Note[] {
  const notes: Note[] = [];
  if (view.ended && view.phase === "idle") notes.push({ key: "ended", icon: "MicOff", text: view.ended, onDismiss: () => session.dismiss() });
  for (const local of view.local ?? []) notes.push({ key: `local-${local.id}`, icon: "CloudOff", text: `${OFFLINE} · ${clock(Math.round(local.seconds))}` });
  return notes;
}

/** This box's part of the line (oldest first), and what just landed in it. Registers the box for delivery. */
/** `destination` registers the box for delivery; without it the hook only reads (a bar shown away from its box). */
function useLine(entry: Shared, target: string | null, destination: Omit<Destination, "target"> | null = null): { items: LineItem[]; landed: LandedItem[] } {
  const line = entry.merged.line;
  const version = useSyncExternalStore((listener) => line.subscribe(listener), () => line.landed.length + ":" + entry.merged.itemsFor(target ?? "").map((item) => `${item.id}/${item.where}/${item.state}/${item.pending}/${item.text.length}/${item.deliverable}`).join(","));
  const key = destination ? target : null;
  const current = useRef(destination);
  current.current = destination;
  useEffect(() => {
    if (!key) return;
    // A stable entry that always calls this render's send and insert.
    const proxy: Destination = { target: key, insert: (value, id) => current.current?.insert(value, id) ?? false, ...(destination?.send ? { send: (value: string) => current.current!.send!(value) } : {}) };
    entry.destinations.set(key, proxy);
    entry.merged.refresh();
    return () => { if (entry.destinations.get(key) === proxy) entry.destinations.delete(key); };
  }, [key, Boolean(destination?.send)]);
  void version;
  if (!target) return { items: [], landed: [] };
  return { items: entry.merged.itemsFor(target), landed: line.landed.filter((done) => done.item.target === target) };
}

function Rows({ entry, items, landed, theme, compact, wav }: { entry: Shared; items: LineItem[]; landed: LandedItem[]; theme: Theme; compact: boolean; wav: (input: { id: string }) => Promise<{ wav: string; name: string }> }) {
  const merged = entry.merged;
  // Each action goes to the copy that holds the recording: this computer's or the host's.
  const download = async (id: string) => {
    const copy = merged.where(id) === "device" ? entry.device.current : null;
    const file = copy ? await copy.api.wav({ id }) : await wav({ id });
    downloadFile(base64ToBytes(file.wav), file.name);
  };
  // Where each row runs, only when this box's rows run on both (one place needs no name).
  const mixed = new Set(items.map((item) => item.where)).size > 1;
  const place = mixed ? (item: LineItem) => `on ${item.where === "device" ? entry.device.current?.label ?? deviceName("") : entry.label.current}` : null;
  return <QueuedRows theme={theme} items={items} landed={landed} compact={compact} place={place}
    onCancel={(id) => void merged.cancel(id).catch(() => undefined)} onRetry={(id) => void merged.retry(id).catch(() => undefined)}
    onDownload={canSaveFiles() ? (id) => void download(id).catch(() => undefined) : null} onPark={(id) => void merged.park(id).catch(() => undefined)} onForget={(id) => merged.line.forget(id)} />;
}

/** The New workspace screen has one composer: its line is addressed by this name, so its bar can find it. */
const NEW_WORKSPACE_BOX = targetKey({ composer: "new-workspace" });

export function MicItem({ theme, host, layout }: PluginComposerItemProps) {
  const composer = useComposer();
  const { entry, view } = useShared(host);
  const session = entry.session;
  // This item is always one icon button of one size (client/placement.ts): Paseo measures composer items and moves
  // them out of the toolbar when they grow, so the live bar lives right above the box (the pill slot in a chat, a
  // New workspace item there), never here. In an agent chat that bar owns the shortcut, Enter and Escape.
  const inChat = composer.context === "agent";
  // A new agent's box has no id of its own: this mount names it, for the line.
  const boxId = useRef(randomId()).current;
  const box = useRef(composer);
  box.current = composer;
  const target = inChat ? null : composer.context === "new-workspace" ? NEW_WORKSPACE_BOX : targetKey({ composer: boxId });
  // Delivery for this box happens here, bar or no bar (a draft tab has none). The New workspace screen's bar does it
  // there, since phones don't mount this item.
  useLine(entry, target, target && target !== NEW_WORKSPACE_BOX ? { insert: (value, id) => place(entry, box.current, value, id) } : null);
  useEffect(() => {
    if (composer.context !== "new-workspace") return;
    entry.newBox.current = composer;
    return () => { if (entry.newBox.current === composer) entry.newBox.current = null; };
  }, [composer]);
  const start = () => startFrom(entry, composer, inChat ? entry.chatTarget.current : target);
  // There's no agent to send to yet: the text goes in the box, and Paseo's Enter sends it.
  const stop = () => {
    if (inChat && entry.chatStop.current) { entry.chatStop.current(); return; }
    void session.stop(target ? { intent: "edit", target } : {});
  };
  const live = view.phase === "recording" || view.phase === "starting";
  const scope = useActionScope(RECORDING_SCOPE, { active: !inChat && live });
  useActionHandler(TOGGLE_ACTION, () => { if (live) stop(); else start(); }, { enabled: !inChat && canRecord() });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: !inChat && live });
  useActionHandler(SEND_ACTION, stop, { scope, enabled: !inChat && live });
  // Enter while recording: Paseo's box takes Enter itself, so it's caught before the box, in this pane only (#5).
  const here = useRef<View>(null);
  const latestStop = useRef(stop);
  latestStop.current = stop;
  useEffect(() => (!inChat && live ? captureEnter(here.current, () => latestStop.current()) : undefined), [inChat, live]);
  if (!canRecord()) return null;
  const button = micButton(view);
  const press = () => {
    if (button.press === "start") { if (!live) start(); }
    else if (button.press === "stop") stop();
    else if (button.press === "retry") void session.retry();
    else if (button.press === "dismiss") session.dismiss();
  };
  const color = button.tone === "danger" ? theme.colors.statusDanger : button.tone === "warning" ? theme.colors.statusWarning : undefined;
  return <View ref={here} style={{ flexDirection: "row", alignItems: "center" }}>
    {/* The live words arrive through this watch even when no bar is on screen (a draft tab, a folded toolbar). */}
    <SessionWatch entry={entry} view={view} />
    <IconButton testID={TOOLBAR_MIC} icon={button.icon} label={button.label} on={live || undefined} color={color}
      disabled={button.press === null} onPress={press} theme={theme} compact={layout.compact} />
  </View>;
}

/** The live bar on the New workspace screen, with the setup fields right above its composer. */
export function MicNewWorkspace({ theme, host, layout }: PluginNewWorkspaceItemProps) {
  const { entry, view, where, wav } = useShared(host);
  // Always on screen (zero size, out of the fields' flow): finds this screen's box and its toolbar mic.
  const probe = useRef<View>(null);
  // This screen's box: through its composer when the toolbar mic is mounted, else found next to this item (phones).
  const { items, landed } = useLine(entry, NEW_WORKSPACE_BOX, { insert: (value, id) => entry.newBox.current ? place(entry, entry.newBox.current, value, id) : insertNearBox(probe.current, value) });
  const [toolbarMic, setToolbarMic] = useState(true);
  useEffect(() => watchToolbarMic(probe.current, setToolbarMic), []);
  // Only for a recording that started in a New workspace composer; a chat's has its own bar.
  const mine = entry.target.current?.context === "new-workspace" || entry.onNewWorkspace.current;
  // Paseo folded the toolbar mic into the model sheet (phones, a narrow window): one tap here instead.
  const tap = !toolbarMic && view.phase === "idle"
    ? <OneTap theme={theme} onPress={() => startFrom(entry, entry.newBox.current, NEW_WORKSPACE_BOX, true)} />
    : null;
  // The bar gets a line of its own, last among the setup fields, right above the box (like in a chat): never beside
  // or over the project, host or directory (client/setup-line.ts). One root, always mounted, so the probe stays put.
  const root = useRef<View>(null);
  // Recordings only on this device (offline, a reload) say so here too, like a chat's bar: never a blank bar.
  const notes = mine ? notesFor(view, entry.session) : [];
  const shown = !((view.phase === "idle" || !mine) && !items.length && !landed.length && !tap && !notes.length);
  useEffect(() => (shown ? ownSetupLine(root.current) : undefined), [shown]);
  if (!canRecord()) return null;
  return <View ref={root} style={shown ? { width: "100%" } : { position: "absolute", width: 0, height: 0 }}>
    <View ref={probe} pointerEvents="none" style={{ position: "absolute", width: 0, height: 0 }} />
    {shown ? <>
      <Notes theme={theme} notes={notes} compact={layout.compact} />
      <Rows entry={entry} items={items} landed={landed} theme={theme} compact={layout.compact} wav={wav} />
      {mine ? <SessionBar entry={entry} view={view} where={where} wav={wav} theme={theme} layout={layout} send={null} stop={() => void entry.session.stop({ intent: "edit", target: NEW_WORKSPACE_BOX })} idle={tap} /> : tap}
    </> : null}
  </View>;
}

/** Every start names the box it came from; `newWorkspace` marks the New workspace screen's own mic (no composer). */
function startFrom(entry: Shared, box: PluginComposer | null, endTarget: string | null, newWorkspace = false): void {
  entry.target.current = box;
  entry.endTarget.current = endTarget;
  entry.onNewWorkspace.current = newWorkspace || box?.context === "new-workspace";
  void entry.session.start();
}

/** The phone's one-tap start: right-aligned above the box, under the thumb, 44pt. */
function OneTap({ theme, onPress }: { theme: Theme; onPress: () => void }) {
  return <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingBottom: 6 }}>
    <IconButton icon="Mic" label="Dictate" onPress={onPress} theme={theme} compact />
  </View>;
}

/** This host's recordings come through its subscription; the router reads this computer's on a timer (client/route.ts). */
function SessionWatch({ entry, view }: { entry: Shared; view: SessionView }) {
  return view.id && !entry.router.where(view.id).onDevice && view.phase !== "idle" && view.phase !== "error" ? <SharedWatch entry={entry} id={view.id} /> : null;
}

/** The live bar above an agent chat's message box: always on screen while you dictate. */
export function MicFooter({ theme, host, layout, agentId }: Pick<PluginChatFooterItemProps, "theme" | "host" | "layout" | "agentId">) {
  const [composer] = useComposers({ agentId });
  const { entry, view, where, wav } = useShared(host);
  entry.fallback.current = composer ?? entry.fallback.current;
  const session = entry.session;
  const live = view.phase === "recording" || view.phase === "starting";
  const scope = useActionScope(RECORDING_SCOPE, { active: live });
  const paseo = usePaseo();
  const box = useRef(composer);
  box.current = composer;
  const here = useRef<View>(null);
  const target = targetKey({ agent: agentId, host: host.id });
  // Send, like Paseo's own: what's typed plus the new text goes to this chat's agent, and the box empties.
  // A plugin can't send the box's attachments, so with attachments the text stays in the box for Enter.
  const send = async (value: string): Promise<SendResult> => {
    if (paneHasAttachments(here.current)) return { sent: false, why: ATTACHMENTS_STAY };
    const before = box.current?.prompt ?? "";
    box.current?.setPrompt("");
    try {
      const agent: AgentRef = { kind: "agent", key: `${host.id}:${agentId}`, hostId: host.id, id: agentId };
      await paseo.agents.ref(agent).send(joinPrompt(before, value), { messageId: personMessageId() });
      return { sent: true };
    } catch (error) {
      box.current?.setPrompt(before);
      throw error;
    }
  };
  const { items, landed } = useLine(entry, target, { send, insert: (value, id) => place(entry, box.current, value, id) });
  // Where the text goes is fixed when you stop; the line delivers it, in order, while you record the next one.
  // `send` is for a recording on this Mac, which sends its own text (the line does it for the host's).
  const stopAndSend = () => { void session.stop({ intent: "send", target, send }); };
  const stopAndEdit = () => { void session.stop({ intent: "edit", target }); };
  entry.chatStop.current = stopAndEdit;
  entry.chatTarget.current = target;
  useEffect(() => () => { if (entry.chatStop.current === stopAndEdit) entry.chatStop.current = null; });
  // Enter does what Settings says (Send by default, like Paseo's own dictation), even with the cursor in the box
  // (#5: caught before Paseo's box, in this pane only).
  const choices = useDictationSettings().data;
  const enterAction = choices?.enterKey === "edit" ? stopAndEdit : stopAndSend;
  useActionHandler(SEND_ACTION, enterAction, { scope, enabled: live && Boolean(composer) });
  const latestSend = useRef(enterAction);
  latestSend.current = enterAction;
  const canSend = live && Boolean(composer);
  useEffect(() => (canSend ? captureEnter(here.current, () => latestSend.current()) : undefined), [canSend]);
  useActionHandler(TOGGLE_ACTION, () => {
    if (live) { stopAndEdit(); return; }
    startFrom(entry, composer ?? null, target);
  }, { enabled: canRecord() && Boolean(composer) });
  useActionHandler(CANCEL_ACTION, () => { void session.cancel(); }, { scope, enabled: live });
  if (!canRecord()) return null;
  // One tap from here whenever Paseo folded the toolbar mic into a sheet (phones, a narrow panel): never two mics.
  const [toolbarMic, setToolbarMic] = useState(true);
  useEffect(() => watchToolbarMic(here.current, setToolbarMic), []);
  const notes = notesFor(view, session);
  // Anything on screen here (the bar, its landing, rows, notes, the one-tap mic) takes a line of its own in Paseo's
  // pill track, as wide as the composer: Paseo's pills keep the line above (client/rail.ts). Held a moment after the
  // bar goes idle, so its landing fades on its own line.
  const own = useLinger(view.phase !== "idle" || items.length > 0 || landed.length > 0 || notes.length > 0 || (!toolbarMic && Boolean(composer)), 1200);
  // The pill track sizes items to their content: take the composer's width, or the window's less its 16px sides.
  const windowWidth = useWindowDimensions().width;
  const [rail, setRail] = useState<number | null>(null);
  useEffect(() => watchRailWidth(here.current, own, setRail), [own]);
  const width = rail ?? Math.max(240, windowWidth - 32);
  // Always mounted (it has no size while idle): Send looks for attachments from here. Idle, it has no width either,
  // so it never makes the track scroll beside Paseo's pills.
  return <View ref={here} style={own ? { width } : null}>
    <Notes theme={theme} notes={notes} compact={layout.compact} />
    <Rows entry={entry} items={items} landed={landed} theme={theme} compact={layout.compact} wav={wav} />
    {/* Phones: Paseo moves the toolbar mic into the model sheet (three taps). Here it's one tap, under the thumb,
        right above the box; the live bar takes its place while you talk, and it comes back only once that bar is gone. */}
    <SessionBar entry={entry} view={view} where={where} wav={wav} theme={theme} layout={layout} width={width} send={composer ? stopAndSend : null} stop={stopAndEdit}
      idle={!toolbarMic && view.phase === "idle" && composer ? <OneTap theme={theme} onPress={() => startFrom(entry, composer, target)} /> : null} />

  </View>;
}

/** True while `on`, and for `ms` after it turns false. */
function useLinger(on: boolean, ms: number): boolean {
  const [held, setHeld] = useState(on);
  useEffect(() => {
    if (on) { setHeld(true); return undefined; }
    const timer = setTimeout(() => setHeld(false), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on || held;
}

/**
 * The live bar. One capsule, one row: the meter (your voice, newest on the right), the time, the words so far, and the
 * actions on the right. Each state keeps that shape, so nothing jumps: listening is live, transcribing freezes the meter
 * and inks it as parts finish, a failure tints it, and when the text lands in the box the bar fills, drops and fades.
 */
type BarProps = { entry: Shared; view: SessionView; /** Where it runs: this Mac or the host (client/route.ts). */ where: Where; wav: (input: { id: string }) => Promise<{ wav: string; name: string }>; theme: Theme; layout: PluginComposerItemProps["layout"]; /** In the toolbar of a box with no chat footer (a new agent's). */ inline?: boolean; /** Null where there's no agent to send to yet (a new agent's box). */ send: (() => void) | null; /** Stop into the box to edit (the pencil). */ stop: () => void; /** Shown once no bar is on screen (after its landing). */ idle?: ReactNode; /** The bar's width in px (the pill rail's), so a narrow pane stacks like a phone. */ width?: number };
function SessionBar(props: BarProps) {
  const { shown, landing, motion } = useLanding(props.view);
  if (!shown) return <>{props.idle ?? null}</>;
  const body = <BarBody {...props} view={shown} landing={landing} motion={motion} />;
  if (props.inline) return <View style={{ flexShrink: 1, minWidth: 0, maxWidth: 520 }}>{body}</View>;
  // Full width of the message box, so the bar reads as part of it.
  return <View style={{ paddingBottom: 8, width: "100%" }}>{body}</View>;
}

function BarBody({ entry, view, where, wav, theme, layout, inline = false, width = Infinity, send, stop, landing, motion }: BarProps & { landing: "inserted" | "cancelled" | null; motion: Animated.Value }) {
  const session = entry.session;
  const c = theme.colors;
  const t = text(c);
  const compact = layout.compact;
  const bars = inline ? (compact ? 12 : 20) : compact ? 18 : 36;
  const watch = !landing && view.id && !where.onDevice && view.phase !== "idle" && view.phase !== "error" ? <SharedWatch entry={entry} id={view.id} /> : null;
  // Engine and language: one small menu between the words and the actions ("Auto" until you pick), opening above the bar.
  const settings = useDictationSettings();
  const [choosing, setChoosing] = useState(false);
  const slot = landing || inline ? null : <MenuButton theme={theme} settings={settings.data} fallback={view.cloudFallback ?? null} compact={compact} open={choosing} onPress={() => setChoosing(!choosing)} />;
  const panel = choosing && !landing && (view.phase === "recording" || view.phase === "starting")
    ? <BarMenu theme={theme} api={settings} compact={compact} onClose={() => setChoosing(false)} /> : null;
  // The cloud fallback in words (one helper with Settings): the local model and the host by name; short on a phone.
  const fellBack = view.cloudFallback
    ? fallbackWords(view.cloudFallback, { local: settings.data?.effective.label ?? "the local model", host: where.onDevice ? null : where.label, short: inline || compact })
    : view.fallback;
  const main = settings.data?.mainAction ?? "send";
  const enter = settings.data?.enterKey ?? "send";

  if (view.phase === "starting" || view.phase === "recording") {
    const live = view.phase === "recording" && !landing;
    const offline = (view as SessionView & Mobile).offline;
    // Phones get two lines: what you're saying on top, the actions under your thumb (44pt each).
    const stacked = stackBar({ compact, inline, width });
    // What gives way first when it's narrow; X and the actions never do (tests/placement.test.ts).
    const parts = barParts({ width, compact });
    const line = <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 8 : 10, minHeight: stacked ? 36 : undefined, flex: stacked ? undefined : 1, minWidth: 0, overflow: "hidden" }}>
      <LevelDot theme={theme} level={view.level} live={live} />
      <Meter theme={theme} levels={live ? view.levels : []} count={stacked ? 14 : bars} tone="live" fit />
      <Clock theme={theme} value={clock(view.seconds)} />
      <View accessibilityLiveRegion="polite" style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
        {offline ? <Icon name="CloudOff" size={12} color={c.foregroundMuted} /> : null}
        <LiveWords theme={theme} value={offline ? ((view as SessionView & Mobile).unsaved ? UNSAVED : OFFLINE) : view.message ?? view.text} max={inline || compact ? 40 : 96} dir={offline || view.message ? null : view.dir} placeholder={fellBack ?? where.note ?? (view.phase === "starting" ? "Starting the mic…" : "Listening…")} />
      </View>
    </View>;
    // Which one is the big button, and which one Enter presses, are in Settings; Send by default, like Paseo's own.
    const actions = send
      ? main === "send"
        ? <>
          <IconButton icon="Pencil" label="Stop and insert the text to edit" onPress={stop} theme={theme} compact={compact} />
          <Button title="Send" icon="ArrowUp" kind="primary" small inRow compact={compact} trailing={parts.hint && enter === "send" ? "↵" : undefined} onPress={send} theme={theme} accessibilityLabel="Stop and send" />
        </>
        : <>
          <IconButton icon="ArrowUp" label="Stop and send" onPress={send} theme={theme} compact={compact} />
          <Button title="Edit" icon="Pencil" kind="primary" small inRow compact={compact} trailing={parts.hint && enter === "edit" ? "↵" : undefined} onPress={stop} theme={theme} accessibilityLabel="Stop and insert the text to edit" />
        </>
      : <Button title="Insert" icon="Pencil" kind="primary" small inRow compact={compact} onPress={stop} theme={theme} accessibilityLabel="Stop and insert the text to edit" />;
    const cancel = <IconButton icon="X" label="Cancel dictation" onPress={() => void session.cancel()} theme={theme} compact={compact} />;
    return <>{watch}{panel}<Landing motion={motion} landing={landing}><Shell theme={theme} tone="live" level={live ? view.level : 0} compact={compact} stacked={stacked}>
      {line}
      {stacked ? null : slot}
      {stacked
        ? <View style={{ flexDirection: "row", alignItems: "center", marginLeft: -12 }}>{cancel}<View style={{ flex: 1, minWidth: 0 }} />{slot ?? null}{actions}</View>
        : <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>{cancel}{actions}</View>}
    </Shell></Landing></>;
  }

  if (view.phase === "transcribing") {
    const landed = landing === "inserted";
    const fill = landed ? 1 : doneFraction(view.parts, view.pending);
    const left = view.pending > 1 ? ` · ${view.pending} parts left` : "";
    const words = landed ? (view.sending ? "Sent" : "In the message box") : view.ended ?? (view.offline ? (view.unsaved ? UNSAVED : OFFLINE) : !view.saved ? "Saving your recording…" : fellBack ?? where.note ?? (view.sending ? `Transcribing, then it sends${left}` : `Transcribing${left}`));
    return <>{watch}{panel}<Landing motion={motion} landing={landing}><Shell theme={theme} tone="working" compact={compact}>
      <View style={{ width: 16, alignItems: "center" }}>{landed ? <Icon name={view.sending ? "ArrowUp" : "Check"} size={14} color={c.foreground} /> : <Spinner color={c.foregroundMuted} size={12} label="Transcribing" />}</View>
      <View accessibilityRole="progressbar" accessibilityLabel="Transcribed" accessibilityValue={{ min: 0, max: 100, now: Math.round(fill * 100) }}>
        <Meter theme={theme} levels={view.levels} count={bars} tone="working" fill={fill} />
      </View>
      <Clock theme={theme} value={clock(view.seconds)} />
      <View accessibilityLiveRegion="polite" style={{ flex: 1, minWidth: 0, flexDirection: "row" }}>
        <Text numberOfLines={view.ended && !landed ? 2 : 1} style={{ ...t.meta, flexShrink: 1 }} accessibilityHint={view.saved && !landed ? "Your recording is saved. Slow is never lost." : undefined}>
          {words}
        </Text>
      </View>
    </Shell></Landing></>;
  }

  const download = async () => {
    if (!view.id) return;
    const file = await wav({ id: view.id });
    downloadFile(base64ToBytes(file.wav), file.name);
  };
  if (view.phase === "failed") {
    return <>{watch}<Landing motion={motion} landing={landing}><Shell theme={theme} tone="warning" compact={compact}>
      <Icon name="TriangleAlert" size={14} color={c.statusWarning} />
      {inline ? null : <Meter theme={theme} levels={view.levels} count={bars} tone="warning" fill={doneFraction(view.parts, view.pending)} />}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row" }}>
        <Text numberOfLines={1} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }} accessibilityHint={view.message ?? undefined}>{compact || inline ? "Couldn't transcribe" : "Couldn't transcribe. Your recording is saved."}</Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <Button title="Retry" icon="RotateCw" kind="primary" small inRow compact={compact} onPress={() => void session.retry()} theme={theme} />
        {!canSaveFiles() ? null : compact || inline
          ? <IconButton icon="Download" label="Download the recording (.wav)" onPress={() => void download()} theme={theme} compact={compact} />
          : <Button title="Download" icon="Download" small inRow compact={compact} kind="ghost" onPress={() => void download()} theme={theme} accessibilityLabel="Download the recording (.wav)" />}
        {/* X only ever cancels a recording; a failed one is dismissed with a word, since it stays in Settings. */}
        <Button title="Dismiss" small inRow kind="ghost" compact={compact} onPress={() => session.dismiss()} theme={theme} accessibilityLabel="Dismiss (it stays in Settings)" />
      </View>
    </Shell></Landing></>;
  }

  // "error" (the mic or the engine couldn't start) and "done" (the text box went away).
  // A send that couldn't go out put the text in the box: a warning, not a mic error.
  const error = view.phase === "error" && !view.sendFailed;
  const tone = view.sendFailed ? "warning" : error ? "danger" : "quiet";
  return <Landing motion={motion} landing={landing}><Shell theme={theme} tone={tone} compact={compact}>
    <Icon name={view.sendFailed ? "TriangleAlert" : error ? "MicOff" : "Check"} size={14} color={view.sendFailed ? c.statusWarning : error ? c.statusDanger : c.foregroundMuted} />
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", paddingVertical: 8 }}>
      <Text numberOfLines={2} style={{ ...t.meta, color: c.foreground, flexShrink: 1 }}>{view.message}</Text>
    </View>
    <IconButton icon="X" label="Dismiss" onPress={() => session.dismiss()} theme={theme} compact={compact} />
  </Shell></Landing>;
}
