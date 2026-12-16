// Picking the model and the language, in Settings (the Engine section) and on the live bar. Same data, same words.
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, Text, View, type LayoutChangeEvent, type ViewStyle } from "react-native";
import { cloudKeyRpc, modelDeleteRpc, modelDownloadRpc, settingsGetRpc, settingsSetRpc, type BarAction, type DictationSettings, type ModelInfo } from "../shared/contracts.ts";
import { chipWords, languageHint, splitModels, downloadFraction, downloading, downloadWords, effectiveModel, hasMoreLanguages, languageOptions, languagesWords, megabytes } from "./choices";
import { Button, errorText, IconButton, text } from "./kit";
import { PressScale } from "./motion";
import { raised, tabular, withAlpha, type Theme } from "./theme";

type Patch = { model?: string | null; language?: string | null; mainAction?: BarAction; enterKey?: BarAction; moreModels?: boolean; cloudTerms?: string[] | null; cloudCapUsd?: number | null; engine?: "cloud" | "local" | null; cloudDefault?: boolean };

/** One copy of the settings per window, shared by Settings and every live bar, refreshed while anything shows it. */
const store = { data: undefined as DictationSettings | undefined, error: null as string | null, version: 0, listeners: new Set<() => void>() };
function publish(data: DictationSettings | undefined, error: string | null = null) {
  store.data = data ?? store.data;
  store.error = error;
  store.version++;
  for (const listener of store.listeners) listener();
}

export interface SettingsApi {
  data: DictationSettings | undefined;
  error: string | null;
  change(patch: Patch): Promise<void>;
  download(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  /** Saves (or with null, deletes) the cloud engine's key. The key only goes to the host; nothing sends it back. */
  setCloudKey(provider: string, key: string | null): Promise<void>;
}

export function useDictationSettings(): SettingsApi {
  const get = useRpc(settingsGetRpc);
  const set = useRpc(settingsSetRpc);
  const download = useRpc(modelDownloadRpc);
  const remove = useRpc(modelDeleteRpc);
  const cloudKey = useRpc(cloudKeyRpc);
  useSyncExternalStore((listener) => { store.listeners.add(listener); return () => store.listeners.delete(listener); }, () => store.version);
  const busy = downloading(store.data);
  useEffect(() => {
    let live = true;
    const load = () => get({}).then((data) => { if (live) publish(data); }).catch((error) => { if (live) publish(undefined, errorText(error)); });
    void load();
    // Every second while a download runs (the progress), otherwise every 15 s.
    const timer = setInterval(load, busy ? 1_000 : 15_000);
    return () => { live = false; clearInterval(timer); };
  }, [busy]);
  const run = (call: () => Promise<DictationSettings>) => call().then((data) => publish(data)).catch((error) => { publish(undefined, errorText(error)); throw error; });
  return {
    data: store.data,
    error: store.error,
    change: (patch) => run(() => set(patch)),
    download: (id) => run(() => download({ id })),
    remove: (id) => run(() => remove({ id })),
    setCloudKey: (provider, key) => run(() => cloudKey({ provider, key })),
  };
}

const ACTIONS = [{ label: "Send", value: "send" as const }, { label: "Edit first (the pencil)", value: "edit" as const }];

/** Settings → Dictation, Engine: the model list, the language, and what the buttons do. */
export function ModelSettings({ theme, compact = false }: { theme: Theme; compact?: boolean }) {
  const api = useDictationSettings();
  const t = text(theme.colors);
  const data = api.data;
  if (!data) return <SettingsRow label="Model" hint={api.error ?? "Loading…"} />;
  const model = effectiveModel(data);
  const current = data.effective.language;
  const options = languageOptions(model, current, true);
  const needs = model?.choices.find((choice) => choice.recommended)?.needs;
  const hint = languageHint(data, model, data.models.find((item) => item.id === needs && item.files === "none")?.bytes);
  return <>
    <ModelList theme={theme} api={api} data={data} compact={compact} />
    {options.length > 1
      ? <SettingsSelect label="Language" hint={hint} value={current ?? ""} options={options.map((choice) => ({ label: choice.label, value: choice.id }))}
        onValueChange={(value) => void api.change({ language: value }).catch(() => undefined)} />
      : <SettingsRow label="Language" hint={hint} />}
    <PairRow theme={theme} api={api} data={data} compact={compact} />
    {data.language && !data.effective.mismatch
      ? <Text style={{ ...t.meta }}>You picked this language. <Text accessibilityRole="button" onPress={() => void api.change({ language: null }).catch(() => undefined)} style={{ color: theme.colors.foreground, textDecorationLine: "underline" }}>Use Paseo's language setting instead</Text></Text>
      : null}
    <SettingsSelect label="Main button while you dictate" hint="The big button on the live bar. The other one stays next to it." value={data.mainAction} options={ACTIONS}
      onValueChange={(value) => void api.change({ mainAction: value }).catch(() => undefined)} />
    <SettingsSelect label="Enter while you dictate" value={data.enterKey} options={ACTIONS}
      onValueChange={(value) => void api.change({ enterKey: value }).catch(() => undefined)} />
  </>;
}

/** The language the person chose, by name (not the one a model fell back to). */
function chosenLabel(data: DictationSettings): string | null {
  const id = data.language ?? data.effective.language;
  return data.models.flatMap((model) => model.choices).find((choice) => choice.id === id)?.label ?? data.effective.languageLabel;
}

/** Every model the plugin can run: pick one, download one (size first), see which ones understand your language. */
function ModelList({ theme, api, data, compact }: { theme: Theme; api: SettingsApi; data: DictationSettings; compact: boolean }) {
  const c = theme.colors;
  const t = text(c);
  const paseo = data.effective.from !== "plugin";
  const { front, more } = splitModels(data);
  const open = data.moreModels;
  const row = (model: ModelInfo) => <ModelRow key={model.id} theme={theme} model={model} picked={data.model === model.id} language={chosenLabel(data)} api={api} compact={compact} />;
  const followLabel = data.model === null && data.effective.label ? `Same as Paseo's dictation (${data.effective.label})` : "Same as Paseo's dictation";
  return <View style={{ gap: 6 }}>
    <Text style={t.label}>Model</Text>
    <Text style={t.meta}>{data.effective.problem ?? "Switching lets anything still transcribing finish first."}</Text>
    <View style={{ ...raised(c), backgroundColor: c.surface1, borderRadius: 8, overflow: "hidden" } as ViewStyle}>
      <Choice theme={theme} picked={data.model === null} onPress={() => void api.change({ model: null }).catch(() => undefined)} title={followLabel}
        detail={paseo ? "Changes when you change it in Paseo's Settings." : "Use the model you picked in Paseo's Settings, under Dictation."} />
      {front.map(row)}
      {more.length
        ? <PressScale accessibilityRole="button" accessibilityState={{ expanded: open }} accessibilityLabel={open ? "Fewer models" : `More models (${more.length})`}
          onPress={() => void api.change({ moreModels: !open }).catch(() => undefined)}
          style={({ hovered }) => ({ flexDirection: "row", alignItems: "center", gap: 6, minHeight: compact ? 44 : 36, paddingHorizontal: 12, borderTopWidth: 1, borderTopColor: withAlpha(c.foreground, 0.08), backgroundColor: hovered ? withAlpha(c.foreground, 0.04) : "transparent" })}>
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={c.foregroundMuted} />
          <Text numberOfLines={1} style={{ ...t.meta, color: c.foreground, flexShrink: 0 }}>{open ? "Fewer models" : "More models"}</Text>
          {open ? null : <Text numberOfLines={1} style={{ ...t.meta, flex: 1, minWidth: 0 }}>{more.map((model) => model.label).join(", ")}</Text>}
        </PressScale>
        : null}
      {open ? more.map(row) : null}
    </View>
    {api.error ? <Text style={{ ...t.meta, color: c.statusDanger }}>{api.error}</Text> : null}
  </View>;
}

function ModelRow({ theme, model, picked, language, api, compact }: { theme: Theme; model: ModelInfo; picked: boolean; language: string | null; api: SettingsApi; compact: boolean }) {
  const c = theme.colors;
  const t = text(c);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const have = model.files !== "none";
  const act = (call: () => Promise<void>) => { setBusy(true); void call().catch(() => undefined).finally(() => setBusy(false)); };
  const progress = model.download;
  const trailing = progress && progress.state !== "failed"
    ? null
    : !have
      ? <Button title={progress ? "Try again" : `Download · ${megabytes(model.bytes)}`} icon={progress ? "RotateCw" : "Download"} small compact={compact} inRow loading={busy} onPress={() => act(() => api.download(model.id))} theme={theme}
        accessibilityLabel={`Download ${model.label} (${megabytes(model.bytes)})`} />
      : model.files === "plugin" && !picked
        ? confirm
          ? <Button title="Delete for good" icon="Trash2" small compact={compact} inRow loading={busy} onPress={() => act(() => api.remove(model.id))} theme={theme} />
          : <Button title="Delete" small compact={compact} inRow kind="ghost" onPress={() => setConfirm(true)} theme={theme} accessibilityLabel={`Delete ${model.label}'s files (${megabytes(model.bytes)})`} />
        : null;
  const facts = [languagesWords(model), megabytes(model.bytes), model.files === "paseo" ? "Paseo's download" : null].filter(Boolean).join(" · ");
  return <Choice theme={theme} picked={picked} disabled={!have} onPress={() => void api.change({ model: model.id }).catch(() => undefined)} title={model.label} detail={model.description} facts={facts}
    warning={picked && !model.handlesChoice && language ? `Doesn't understand ${language}` : null} trailing={trailing}>
    {progress && progress.state !== "failed"
      ? <View accessibilityRole="progressbar" accessibilityLabel={`Downloading ${model.label}`} accessibilityValue={{ min: 0, max: 100, now: Math.round(downloadFraction(progress) * 100) }} style={{ gap: 4, paddingTop: 2 }}>
        <View style={{ height: 4, borderRadius: 2, backgroundColor: withAlpha(c.foreground, 0.1), overflow: "hidden" }}>
          <View style={{ height: 4, width: `${Math.round(downloadFraction(progress) * 100)}%`, backgroundColor: c.foreground, borderRadius: 2 } as ViewStyle} />
        </View>
        <Text style={{ ...t.small }}>{downloadWords(progress)}</Text>
      </View>
      : progress?.state === "failed" ? <Text style={{ ...t.small, color: c.statusWarning }}>{downloadWords(progress)}</Text> : null}
    {model.credit ? <Credit theme={theme} credit={model.credit} /> : null}
  </Choice>;
}

/** Who made a model and its license, with the link: "By ivrit.ai · CC BY 4.0". */
function Credit({ theme, credit }: { theme: Theme; credit: NonNullable<ModelInfo["credit"]> }) {
  const t = text(theme.colors);
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
    <Text style={t.small}>By</Text>
    <ExternalLink href={credit.url} accessibilityLabel={`${credit.name}, ${credit.license} (opens the model's page)`}><Text style={{ ...t.small, color: theme.colors.foreground, textDecorationLine: "underline" }}>{credit.name}</Text></ExternalLink>
    <Text style={t.small}>· {credit.license}</Text>
  </View>;
}

/**
 * Hebrew + English needs ivrit.ai's Hebrew model beside Whisper. Picking the choice shows what it downloads (the size,
 * the credit) and one button to start it; until then Whisper runs alone, detecting.
 */
function PairRow({ theme, api, data, compact = false }: { theme: Theme; api: SettingsApi; data: DictationSettings; compact?: boolean }) {
  const c = theme.colors;
  const t = text(c);
  const needs = data.effective.needs;
  const [busy, setBusy] = useState(false);
  if (!needs) return null;
  const entry = data.models.find((model) => model.id === needs.id);
  const progress = entry?.download;
  const running = progress && progress.state !== "failed";
  return <View style={{ ...raised(c), backgroundColor: c.surface1, borderRadius: 8, padding: 12, gap: 8 } as ViewStyle}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <Icon name="Languages" size={14} color={c.foreground} />
      <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
        <Text style={t.label}>{`${data.effective.languageLabel ?? "This language"} needs ${needs.label}`}</Text>
        <Text style={t.meta}>{`${megabytes(needs.bytes)}, downloaded once. Until then ${data.effective.label ?? "Whisper"} works out the language by itself.`}</Text>
      </View>
      {running ? null : <Button title={progress ? "Try again" : `Download · ${megabytes(needs.bytes)}`} icon={progress ? "RotateCw" : "Download"} kind="primary" small={!compact} compact={compact} inRow loading={busy}
        onPress={() => { setBusy(true); void api.download(needs.id).catch(() => undefined).finally(() => setBusy(false)); }} theme={theme} accessibilityLabel={`Download ${needs.label} (${megabytes(needs.bytes)})`} />}
    </View>
    {running
      ? <View accessibilityRole="progressbar" accessibilityLabel={`Downloading ${needs.label}`} accessibilityValue={{ min: 0, max: 100, now: Math.round(downloadFraction(progress) * 100) }} style={{ gap: 4 }}>
        <View style={{ height: 4, borderRadius: 2, backgroundColor: withAlpha(c.foreground, 0.1), overflow: "hidden" }}>
          <View style={{ height: 4, width: `${Math.round(downloadFraction(progress) * 100)}%`, backgroundColor: c.foreground, borderRadius: 2 } as ViewStyle} />
        </View>
        <Text style={t.small}>{downloadWords(progress)}</Text>
      </View>
      : progress?.state === "failed" ? <Text style={{ ...t.small, color: c.statusWarning }}>{downloadWords(progress)}</Text> : null}
    {entry?.credit ? <Credit theme={theme} credit={entry.credit} /> : null}
  </View>;
}

/** One line in the model list: a radio, the name, what it is, and its button. Only downloaded models can be picked. */
function Choice({ theme, picked, disabled = false, onPress, title, detail, facts, warning, trailing, children }: {
  theme: Theme; picked: boolean; disabled?: boolean; onPress: () => void; title: string; detail: string; facts?: string; warning?: string | null; trailing?: ReactNode; children?: ReactNode;
}) {
  const c = theme.colors;
  const t = text(c);
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingRight: 10, borderTopWidth: 1, borderTopColor: withAlpha(c.foreground, 0.06) }}>
    <PressScale accessibilityRole="radio" accessibilityState={{ checked: picked, disabled }} accessibilityLabel={title} disabled={disabled} onPress={onPress} outerStyle={{ flex: 1, minWidth: 0 }}
      style={({ hovered }) => ({ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 10, paddingLeft: 12, minHeight: 44, backgroundColor: hovered && !disabled ? withAlpha(c.foreground, 0.03) : "transparent" })}>
      <View style={{ width: 16, height: 16, marginTop: 2, borderRadius: 8, borderWidth: picked ? 5 : 1.5, borderColor: picked ? c.foreground : withAlpha(c.foreground, disabled ? 0.2 : 0.35) }} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Text style={{ ...t.label, color: disabled ? c.foregroundMuted : c.foreground }}>{title}</Text>
          {facts ? <Text style={{ ...t.small, ...tabular }}>{facts}</Text> : null}
        </View>
        <Text style={t.meta}>{detail}</Text>
        {warning ? <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}><Icon name="TriangleAlert" size={11} color={c.statusWarning} /><Text style={{ ...t.small, color: c.statusWarning }}>{warning}</Text></View> : null}
        {children}
      </View>
    </PressScale>
    {trailing}
  </View>;
}

/** The live bar's chip: the model and language in use. Opens the choices row. */
export function ModelChip({ theme, settings, compact, open, onPress }: { theme: Theme; settings: DictationSettings | undefined; compact: boolean; open: boolean; onPress: () => void }) {
  const c = theme.colors;
  const words = chipWords(settings, compact);
  if (!words) return null;
  const warn = Boolean(settings?.effective.mismatch);
  return <PressScale accessibilityRole="button" accessibilityLabel={`Model and language: ${chipWords(settings)}`} accessibilityState={{ expanded: open }} onPress={onPress} hitSlop={compact ? 0 : 4}
    outerStyle={{ alignSelf: "center", flexShrink: 1, minWidth: 0 }}
    style={({ hovered, pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: compact ? 44 : 24, paddingHorizontal: 8, borderRadius: 6, backgroundColor: open || pressed ? c.surface2 : hovered ? withAlpha(c.foreground, 0.05) : "transparent" })}>
    {warn ? <Icon name="TriangleAlert" size={11} color={c.statusWarning} /> : null}
    <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted, flexShrink: 1, ...tabular }}>{words}</Text>
    <Icon name={open ? "ChevronDown" : "ChevronUp"} size={12} color={c.foregroundMuted} />
  </PressScale>;
}

/**
 * The choices row above the live bar: the language (Detect, Hebrew, English, and the one in use), then the downloaded
 * models. A switch takes effect for what you say next; what's already transcribing finishes on the model it started on.
 */
export function BarChoices({ theme, api, compact, onClose }: { theme: Theme; api: SettingsApi; compact: boolean; onClose: () => void }) {
  const c = theme.colors;
  const data = api.data;
  if (!data) return null;
  const model = effectiveModel(data);
  const languages = languageOptions(model, data.effective.language);
  const models = data.models.filter((item) => item.files !== "none" || item.id === data.effective.model);
  const pill = (key: string, label: string, on: boolean, onPress: () => void, warning = false, onPicked?: (x: number, width: number) => void) =>
    <PressScale key={key} accessibilityRole="radio" accessibilityState={{ checked: on }} accessibilityLabel={label} onPress={onPress}
      onLayout={on && onPicked ? (event: LayoutChangeEvent) => onPicked(event.nativeEvent.layout.x, event.nativeEvent.layout.width) : undefined}
      style={({ hovered }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: compact ? 44 : 26, paddingHorizontal: 10, borderRadius: 13, borderWidth: 1,
        borderColor: on ? c.foreground : withAlpha(c.foreground, 0.12), backgroundColor: on ? c.surface2 : hovered ? withAlpha(c.foreground, 0.05) : "transparent" })}>
      {warning ? <Icon name="TriangleAlert" size={11} color={c.statusWarning} /> : null}
      <Text style={{ fontSize: 12, lineHeight: 16, color: on ? c.foreground : c.foregroundMuted, fontWeight: on ? "600" : "400" }}>{label}</Text>
    </PressScale>;
  const label = { fontSize: 11, lineHeight: 15, color: c.foregroundMuted, ...tabular };
  // Phones: one line per group that scrolls sideways, so the panel stays two rows high and never climbs under the
  // header when the keyboard is open. The edge fades so a cut pill reads as "more this way", and the picked pill
  // scrolls into view. Wider screens wrap.
  const row = (name: string, children: (onPicked: (x: number, width: number) => void) => ReactNode) => compact
    ? <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Text style={label}>{name}</Text>
      <View style={{ flex: 1, minWidth: 0 }}><SideScroll fade={c.surface1}>{children}</SideScroll></View>
    </View>
    : <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}><Text style={label}>{name}</Text>{children(() => undefined)}</View>;
  return <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, padding: 8, paddingLeft: 12, marginBottom: 6, borderRadius: 10, backgroundColor: c.surface1, boxShadow: `0px 0px 0px 1px ${withAlpha(c.foreground, 0.08)}` } as ViewStyle}>
    <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
      {languages.length > 1 ? row("Language", (onPicked) => <>
        {languages.map((choice) => pill(choice.id, choice.label, choice.id === data.effective.language, () => void api.change({ language: choice.id }).catch(() => undefined), false, onPicked))}
        {hasMoreLanguages(model, data.effective.language) ? <Text style={label}>More in Settings</Text> : null}
      </>) : null}
      {row("Model", (onPicked) => <>
        {models.map((item) => pill(item.id, item.label, item.id === data.effective.model, () => void api.change({ model: item.id }).catch(() => undefined), !item.handlesChoice, onPicked))}
      </>)}
      {data.effective.mismatch ? <Text style={{ fontSize: 11, lineHeight: 15, color: c.statusWarning }}>{data.effective.mismatch}</Text> : null}
      <PairRow theme={theme} api={api} data={data} compact={compact} />
    </View>
    <IconButton icon="X" label="Close" onPress={onClose} theme={theme} compact={compact} size={compact ? 44 : 24} />
  </View>;
}

/** A row of pills that scrolls sideways (phones): the right edge fades, and the picked pill is scrolled into view. */
function SideScroll({ fade, children }: { fade: string; children: (onPicked: (x: number, width: number) => void) => ReactNode }) {
  const ref = useRef<ScrollView>(null);
  const [width, setWidth] = useState(0);
  const [picked, setPicked] = useState<{ x: number; width: number } | null>(null);
  const [atEnd, setAtEnd] = useState(false);
  const [atStart, setAtStart] = useState(true);
  useEffect(() => {
    if (!picked || !width || picked.x + picked.width + FADE <= width) return;
    // Start the row at the picked pill (just past the left fade), so no pill is cut where the eye lands.
    const x = Math.max(0, picked.x - FADE / 2);
    ref.current?.scrollTo({ x, animated: false });
    setAtStart(x <= 2);
  }, [picked?.x, picked?.width, width]);
  return <View style={{ position: "relative" }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
    <ScrollView ref={ref} horizontal showsHorizontalScrollIndicator={false} scrollEventThrottle={32}
      onScroll={(event) => { const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent; setAtEnd(contentOffset.x + layoutMeasurement.width >= contentSize.width - 2); setAtStart(contentOffset.x <= 2); }}
      onContentSizeChange={(contentWidth) => setAtEnd(contentWidth <= width + 2)}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingRight: FADE }}>
      {children((x, w) => setPicked((now) => (now && now.x === x && now.width === w ? now : { x, width: w })))}
    </ScrollView>
    {atStart ? null : <View pointerEvents="none" style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: FADE / 2, flexDirection: "row-reverse" }}>
      {FADE_STEPS.map((alpha) => <View key={alpha} style={{ flex: 1, backgroundColor: withAlpha(fade, alpha) }} />)}
    </View>}
    {atEnd ? null : <View pointerEvents="none" style={{ position: "absolute", right: 0, top: 0, bottom: 0, width: FADE, flexDirection: "row" }}>
      {FADE_STEPS.map((alpha) => <View key={alpha} style={{ flex: 1, backgroundColor: withAlpha(fade, alpha) }} />)}
    </View>}
  </View>;
}
const FADE = 32;
const FADE_STEPS = [0.15, 0.35, 0.55, 0.75, 0.9, 1];
