// Settings → Dictation, Engine: the cloud engine's key (opt-in, AGENTS.md "The cloud engine"). Shown only when the
// plugin has a cloud provider. The key goes to the host once and never comes back: the row only knows "saved".
import { SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Text, TextInput, View } from "react-native";
import { Button, errorText, RowInset, text } from "./kit";
import { useDictationSettings, type SettingsApi } from "./models";
import { capReached, cloudKeyProvider, ENGINE_WORDS } from "./choices";
import type { Theme } from "./theme";

/** The key's rows, a list so each is its own line in Paseo's SettingsCard; empty without a cloud provider. */
export function useCloudRows({ theme, compact, hostLabel, api }: { theme: Theme; compact: boolean; hostLabel: string; api: SettingsApi }): ReactNode[] {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const cloud = api.data?.cloud;
  const provider = cloudKeyProvider(api.data);
  if (!cloud || !provider) return [];
  const c = theme.colors;
  const t = text(c);
  const act = (call: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    // The host's refusal never repeats the key, so it's safe to show.
    call().then(() => setDraft(""), (error: Error) => setProblem(error.message)).finally(() => setBusy(false));
  };
  if (cloud.hasKey && cloud.provider === provider.id) {
    const check = cloud.check;
    const local = api.data?.effective.label ?? ENGINE_WORDS.local;
    // At the monthly cap the cloud engine is skipped until next month, so the row names the local one.
    const capped = capReached(api.data);
    const runsCloud = cloud.active && !capped;
    const engineHint = capped && cloud.active
      ? `Monthly cap reached: ${local} transcribes until next month.`
      : runsCloud
      ? `Live text from ${provider.label}; ${local} takes over when it doesn't answer.`
      : `${local} transcribes on ${hostLabel}. Auto goes back to ${provider.label}.`;
    // The Engine row below says what runs; this row is only about the key.
    const hint = `Your key is saved on ${hostLabel}.`;
    return [
      <View key="cloud">
      <SettingsRow label={`Cloud engine: ${provider.label}`} hint={hint}>
        <Button title="Remove key" theme={theme} compact={compact} small loading={busy} onPress={() => act(() => api.setCloudKey(provider.id, null))} accessibilityLabel={`Remove the ${provider.label} key`} />
      </SettingsRow>
      {check || problem ? <RowInset>
        {check ? <Text testID="dictation-cloud-check" style={{ ...t.meta, color: check.ok ? c.statusSuccess : c.statusDanger }}>{check.message}</Text> : null}
        {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
      </RowInset> : null}
      </View>,
      <SettingsSelect key="engine" label="Engine" hint={engineHint} value={cloud.engine ?? "auto"}
        options={[
          { label: `${ENGINE_WORDS.auto} (now ${capped ? local : provider.label})`, value: "auto" as const },
          { label: local, value: "local" as const },
          { label: provider.label, value: "cloud" as const },
        ]}
        onValueChange={(value) => act(() => api.change({ engine: value === "auto" ? null : value }))} />,
      <CloudTerms key="terms" theme={theme} compact={compact} label={provider.label} />,
      <CloudCap key="cap" theme={theme} compact={compact} label={provider.label} />,
    ];
  }
  return [<View key="cloud">
    <SettingsRow label={`Cloud engine: ${provider.label}`} hint={`Optional. With a key, dictation goes to the cloud for live text, and the local model takes over when it doesn't answer. The key stays on ${hostLabel}.`} />
    <RowInset>
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <TextInput
        testID="dictation-cloud-key"
        value={draft}
        onChangeText={setDraft}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        placeholder={`${provider.label} API key`}
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel={`${provider.label} API key`}
        style={{ ...t.meta, flex: 1, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border }}
      />
      <Button title="Save" theme={theme} compact={compact} small kind="primary" disabled={!draft.trim()} loading={busy} onPress={() => act(() => api.setCloudKey(provider.id, draft))} accessibilityLabel={`Save the ${provider.label} key`} />
    </View>
    {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
    </RowInset>
  </View>];
}

/** Words the cloud engine should know (its context). Only this list is ever sent; empty sends nothing. */
function CloudTerms({ theme, compact, label }: { theme: Theme; compact: boolean; label: string }) {
  const api = useDictationSettings();
  const saved = api.data?.cloud?.terms ?? [];
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const c = theme.colors;
  const t = text(c);
  const value = draft ?? saved.join(", ");
  const save = () => {
    setBusy(true);
    setProblem(null);
    const terms = value.split(/[,\n]/).map((term) => term.trim()).filter(Boolean);
    api.change({ cloudTerms: terms.length ? terms : null }, { inline: true }).then(() => setDraft(null), (error: Error) => setProblem(errorText(error))).finally(() => setBusy(false));
  };
  return <View>
    <SettingsRow label="Words it should know" hint={`Names and terms ${label} gets as context, separated by commas. Only these words are sent with your audio.`} />
    <RowInset>
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <TextInput
        testID="dictation-cloud-terms"
        value={value}
        onChangeText={setDraft}
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="Paseo, Kubernetes, Dana"
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel="Words it should know"
        style={{ ...t.meta, flex: 1, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border }}
      />
      <Button title="Save" theme={theme} compact={compact} small disabled={draft === null} loading={busy} onPress={save} accessibilityLabel="Save the words" />
    </View>
    {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
    </RowInset>
  </View>;
}

const dollars = (value: number) => `$${value.toFixed(2)}`;

/** The monthly spend cap, off by default: only the control. This month's spend against it is the Cloud cost meter (client/usage.tsx). */
function CloudCap({ theme, compact, label }: { theme: Theme; compact: boolean; label: string }) {
  const api = useDictationSettings();
  const cap = api.data?.cloud?.cap ?? null;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const c = theme.colors;
  const t = text(c);
  const set = (usd: number | null) => {
    setBusy(true);
    setProblem(null);
    api.change({ cloudCapUsd: usd }, { inline: true }).then(() => setDraft(""), (error: Error) => setProblem(errorText(error))).finally(() => setBusy(false));
  };
  const amount = Number(draft.replace(/^\$/, ""));
  const valid = draft.trim() !== "" && Number.isFinite(amount) && amount >= 0;
  if (cap) {
    return <SettingsRow label="Monthly cap" hint={`${dollars(cap.usd)} a month. At the cap the local model transcribes instead of ${label} until next month.`}>
      <Button title="Turn off" theme={theme} compact={compact} small loading={busy} onPress={() => set(null)} accessibilityLabel="Turn off the monthly cap" />
    </SettingsRow>;
  }
  return <View>
    <SettingsRow label="Monthly cap" hint={`Not set. Set an amount in US dollars and at it the local model transcribes instead of ${label}.`} />
    <RowInset>
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <TextInput
        testID="dictation-cloud-cap"
        value={draft}
        onChangeText={setDraft}
        keyboardType="decimal-pad"
        placeholder="e.g. 10"
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel="Monthly cap in US dollars"
        style={{ ...t.meta, flex: 1, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border }}
      />
      <Button title="Set cap" theme={theme} compact={compact} small disabled={!valid} loading={busy} onPress={() => set(amount)} accessibilityLabel="Set the monthly cap" />
    </View>
    {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
    </RowInset>
  </View>;
}
