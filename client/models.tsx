// Picking the model and the language, in Settings (the Engine section) and on the live bar. Same data, same words.
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Text, TextInput, View, type ViewStyle } from "react-native";
import { cloudKeyRpc, modelDeleteRpc, modelDownloadRpc, settingsGetRpc, settingsSetRpc, type BarAction, type DictationSettings, type ModelInfo } from "../shared/contracts.ts";
import { ENGINE_WORDS, autoEngine, barEngine, checkedEngine, type EngineFallback, languageHint, menuEngines, menuLabel, menuLanguages, menuWords, pickEngine, splitModels, downloadFraction, downloading, downloadWords, effectiveModel, languageOptions, languagesWords, megabytes, saveLanguage, saveLanguages, withinYours } from "./choices";
import { Button, errorText, RowInset, text } from "./kit";
import { PressScale } from "./motion";
import { edge } from "./edge.ts";
import { raised, tabular, withAlpha, type Theme } from "./theme";

type Patch = { model?: string | null; language?: string | null; languages?: string[] | null; mainAction?: BarAction; enterKey?: BarAction; moreModels?: boolean; cloudTerms?: string[] | null; cloudCapUsd?: number | null; engine?: "cloud" | "local" | null };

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
  /**
   * `inline`: the caller shows the error next to its own field, so the section's error line doesn't repeat it
   * (12-18 renders: Your languages' error showed twice, once without the rows' inset).
   */
  change(patch: Patch, options?: { inline?: boolean }): Promise<void>;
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
  const run = (call: () => Promise<DictationSettings>, inline = false) => call().then((data) => publish(data)).catch((error) => { if (!inline) publish(undefined, errorText(error)); throw error; });
  return {
    data: store.data,
    error: store.error,
    change: (patch, options) => run(() => set(patch), options?.inline),
    download: (id) => run(() => download({ id })),
    remove: (id) => run(() => remove({ id })),
    setCloudKey: (provider, key) => run(() => cloudKey({ provider, key })),
  };
}

const ACTIONS = [{ label: "Send", value: "send" as const }, { label: "Edit first (the pencil)", value: "edit" as const }];

/** Settings → Dictation, Engine: the model list, the language, and what the buttons do. */
export function ModelSettings({ theme, compact = false }: { theme: Theme; compact?: boolean }) {
  const api = useDictationSettings();
  const [languageProblem, setLanguageProblem] = useState<string | null>(null);
  const t = text(theme.colors);
  const data = api.data;
  if (!data) return <SettingsRow label="Model" hint={api.error ?? "Loading…"} />;
  const model = effectiveModel(data);
  const current = data.effective.language;
  const options = withinYours(data, languageOptions(model, current, true));
  const needs = model?.choices.find((choice) => choice.recommended)?.needs;
  const hint = languageHint(data, model, data.models.find((item) => item.id === needs && item.files === "none")?.bytes);
  return <>
    <ModelList theme={theme} api={api} data={data} compact={compact} />
    {options.length > 1
      ? <SettingsSelect label="Language" hint={hint} value={current ?? ""} options={options.map((choice) => ({ label: choice.label, value: choice.id }))}
        onValueChange={(value) => void saveLanguage(value, (patch) => api.change(patch, { inline: true })).then(setLanguageProblem)} />
      : <SettingsRow label="Language" hint={hint} />}
    {languageProblem ? <RowInset><Text testID="dictation-language-problem" style={{ ...t.meta, color: theme.colors.statusDanger, paddingBottom: 8 }}>{languageProblem}</Text></RowInset> : null}
    <PairRow theme={theme} api={api} data={data} compact={compact} />
    {data.language && !data.effective.mismatch
      ? <RowInset><Text style={{ ...t.meta }}>You picked this language. <Text accessibilityRole="button" onPress={() => void api.change({ language: null }).catch(() => undefined)} style={{ color: theme.colors.foreground, textDecorationLine: "underline" }}>Use Paseo's language setting instead</Text></Text></RowInset>
      : null}
    <YourLanguages theme={theme} api={api} data={data} compact={compact} />
    <SettingsSelect label="Main button while you dictate" hint="The big button on the live bar. The other one stays next to it." value={data.mainAction} options={ACTIONS}
      onValueChange={(value) => void api.change({ mainAction: value }).catch(() => undefined)} />
    <SettingsSelect label="Enter while you dictate" value={data.enterKey} options={ACTIONS}
      onValueChange={(value) => void api.change({ enterKey: value }).catch(() => undefined)} />
  </>;
}

/**
 * The languages the person speaks, any they like, in their order (codes or names). Every part is transcribed in one of
 * them: Whisper stays within them and the cloud engine gets them as its language hints. Empty: any language.
 */
function YourLanguages({ theme, api, data, compact }: { theme: Theme; api: SettingsApi; data: DictationSettings; compact: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const c = theme.colors;
  const t = text(c);
  const value = draft ?? data.languages.map(languageWord).join(", ");
  const save = () => {
    setBusy(true);
    setProblem(null);
    // The typed text stays in the field until it's saved: a name it doesn't know is named, never dropped.
    void saveLanguages(value, (patch) => api.change(patch, { inline: true })).then((words) => { setProblem(words); if (!words) setDraft(null); }).finally(() => setBusy(false));
  };
  return <>
    <SettingsRow label="Your languages" hint={data.languages.length ? "Every recording is transcribed in one of these. Clear them to allow any language." : "Any language. List the ones you speak, separated by commas, and dictation never picks another."} />
    <RowInset>
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center", paddingBottom: 8 }}>
        <TextInput
          testID="dictation-languages"
          value={value}
          onChangeText={setDraft}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="Any language"
          placeholderTextColor={c.foregroundMuted}
          accessibilityLabel="Your languages"
          style={{ ...t.meta, flex: 1, minWidth: 0, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface1, ...edge(c.surface2) }}
        />
        <Button title="Save" theme={theme} compact={compact} small disabled={draft === null} loading={busy} onPress={save} accessibilityLabel="Save your languages" />
      </View>
      {problem ? <Text testID="dictation-languages-problem" style={{ ...t.meta, color: c.statusDanger, paddingBottom: 8 }}>{problem}</Text> : null}
    </RowInset>
  </>;
}

/** A language code's name for people ("pt" → "Portuguese"); the code when the device doesn't know it. */
function languageWord(code: string): string {
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code; } catch { return code; }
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
  // The same word as the bar's menu (ENGINE_WORDS): Auto, and what it runs now.
  const auto = autoEngine(data);
  const followLabel = auto ? `${ENGINE_WORDS.auto} · now ${auto.label}` : ENGINE_WORDS.auto;
  return <View style={{ gap: 6 }}>
    <Text style={t.label}>Model</Text>
    <Text style={t.meta}>{data.effective.problem ?? "Switching lets anything still transcribing finish first."}</Text>
    <View style={{ ...raised(c), backgroundColor: c.surface1, borderRadius: 8, overflow: "hidden" } as ViewStyle}>
      <Choice theme={theme} picked={data.model === null} onPress={() => void api.change({ model: "auto" }).catch(() => undefined)} title={followLabel}
        detail={paseo ? "Follows Paseo's dictation setting, so it changes when you change it there." : "Uses Paseo's dictation setting, or the first model you downloaded."} />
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

/** The live bar's menu button: "Auto" until something is picked, then the engine's short name and the language. */
export function MenuButton({ theme, settings, fallback, compact, open, onPress }: { theme: Theme; settings: DictationSettings | undefined; /** The local model standing in for the cloud: the button names it. */ fallback?: EngineFallback | null; compact: boolean; open: boolean; onPress: () => void }) {
  const c = theme.colors;
  if (!settings || !barEngine(settings, fallback).label) return null;
  return <PressScale accessibilityRole="button" accessibilityLabel={menuLabel(settings, fallback)} accessibilityState={{ expanded: open }} onPress={onPress} hitSlop={compact ? 0 : 4}
    outerStyle={{ alignSelf: "center", flexShrink: 1, minWidth: 0 }}
    style={({ hovered, pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: compact ? 44 : 28, paddingHorizontal: 8, borderRadius: 6, backgroundColor: open || pressed ? c.surface2 : hovered ? withAlpha(c.foreground, 0.05) : "transparent" })}>
    <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted, flexShrink: 1, ...tabular }}>{menuWords(settings, fallback)}</Text>
    <Icon name={open ? "ChevronDown" : "ChevronUp"} size={12} color={c.foregroundMuted} />
  </PressScale>;
}

/**
 * The menu above the live bar: Engine (Auto, then the engines that can run now) and Language (what the engine in
 * effect really handles, Auto's resolved one included). Nothing that can't run now is offered, so nothing warns; the
 * rest, and downloads, are in Settings. A pick applies to what you say next and closes the menu. It sits in the flow
 * above the bar (never over the chat), side by side on phones so it stays short.
 */
export function BarMenu({ theme, api, compact, onClose }: { theme: Theme; api: SettingsApi; compact: boolean; onClose: () => void }) {
  const c = theme.colors;
  const data = api.data;
  if (!data) return null;
  const auto = autoEngine(data);
  const engines = menuEngines(data);
  const languages = menuLanguages(data);
  const language = barEngine(data).language;
  const rowH = compact ? 44 : 30;
  const pick = (patch: Parameters<SettingsApi["change"]>[0]) => { void api.change(patch).catch(() => undefined); onClose(); };
  const header = (words: string) => <Text accessibilityRole="header" style={{ fontSize: 11, lineHeight: 15, color: c.foregroundMuted, paddingHorizontal: 10, paddingTop: 6, paddingBottom: 2 }}>{words}</Text>;
  const row = (key: string, label: string, on: boolean, onPress: () => void, detail?: string) =>
    <PressScale key={key} accessibilityRole="radio" accessibilityState={{ checked: on }} accessibilityLabel={detail ? `${label}, ${detail}` : label} onPress={onPress}
      style={({ hovered }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: rowH, paddingHorizontal: 10, borderRadius: 6, backgroundColor: hovered ? withAlpha(c.foreground, 0.05) : "transparent" })}>
      <View style={{ width: 14, alignItems: "center" }}>{on ? <Icon name="Check" size={13} color={c.foreground} /> : null}</View>
      {/* Phones: the detail goes under the name, so a row stays 44 pt in a half-width column. */}
      <View style={{ flex: 1, minWidth: 0, flexDirection: compact ? "column" : "row", alignItems: compact ? "flex-start" : "center", gap: compact ? 0 : 8 }}>
        <Text numberOfLines={1} style={{ fontSize: 13, lineHeight: 18, color: c.foreground, flexShrink: 1 }}>{label}</Text>
        {detail ? <Text numberOfLines={1} style={{ fontSize: compact ? 11 : 12, lineHeight: compact ? 14 : 16, color: c.foregroundMuted, marginLeft: compact ? 0 : "auto", flexShrink: 1 }}>{detail}</Text> : null}
      </View>
    </PressScale>;
  const engine = <View style={{ flex: compact ? 1 : undefined, minWidth: 0 }}>
    {header("Engine")}
    {row("auto", ENGINE_WORDS.auto, checkedEngine(data) === "auto", () => pick(pickEngine(data, "auto")), auto ? `now ${auto.label}` : undefined)}
    {engines.map((item) => row(item.id, item.label, checkedEngine(data) === item.id, () => pick(pickEngine(data, item.id))))}
  </View>;
  const languageColumn = languages.length ? <View style={{ flex: compact ? 1 : undefined, minWidth: 0 }}>
    {header("Language")}
    {languages.map((choice) => choice.id === "auto"
      ? row(choice.id, ENGINE_WORDS.auto, language === "auto", () => pick({ language: "auto" }), ENGINE_WORDS.detects)
      : row(choice.id, choice.label, choice.id === language, () => pick({ language: choice.id })))}
  </View> : null;
  return <View style={{ alignSelf: compact ? "stretch" : "flex-end", width: compact ? undefined : 280, padding: 3, marginBottom: 6, borderRadius: 10, backgroundColor: c.surface1, ...edge(withAlpha(c.foreground, 0.08), `0px 8px 24px ${withAlpha("#000000", 0.12)}`) } as ViewStyle}>
    <View style={{ flexDirection: compact ? "row" : "column", gap: compact ? 4 : 0 }}>{engine}{languageColumn}</View>
    <View style={{ height: 1, backgroundColor: withAlpha(c.foreground, 0.06), marginVertical: 4, marginHorizontal: 6 }} />
    <Text style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted, paddingHorizontal: 10, paddingVertical: compact ? 8 : 6 }}>More engines and downloads in Settings</Text>
  </View>;
}
