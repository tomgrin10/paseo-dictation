// Settings → Dictation, Engine: the cloud engine's key (opt-in, AGENTS.md "The cloud engine"). Shown only when the
// plugin has a cloud provider. The key goes to the host once and never comes back: the row only knows "saved".
import { SettingsRow, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { Button, text } from "./kit";
import { useDictationSettings } from "./models";
import { cloudKeyProvider } from "./choices";
import type { Theme } from "./theme";

export function CloudKeyRow({ theme, compact, hostLabel }: { theme: Theme; compact: boolean; hostLabel: string }) {
  const api = useDictationSettings();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const cloud = api.data?.cloud;
  const provider = cloudKeyProvider(api.data);
  if (!cloud || !provider) return null;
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
    // Not the default yet (a provider still being checked): it runs only when picked here.
    const hint = cloud.active
      ? `Your key is saved on ${hostLabel}. Live text comes from ${provider.label} while you talk; the local model takes over when it doesn't answer.`
      : `Your key is saved on ${hostLabel}. ${cloud.isDefault ? "You picked the local model." : `${provider.label} isn't the default yet, so it runs only when you pick it.`}`;
    return <View style={{ gap: 8 }}>
      <SettingsRow label={`Cloud engine: ${provider.label}`} hint={hint}>
        <Button title="Remove key" theme={theme} compact={compact} small loading={busy} onPress={() => act(() => api.setCloudKey(provider.id, null))} accessibilityLabel={`Remove the ${provider.label} key`} />
      </SettingsRow>
      <SettingsSelect label="Transcribe with" value={cloud.active ? "cloud" : "local"}
        options={[{ label: "The local model", value: "local" as const }, { label: provider.label, value: "cloud" as const }]}
        onValueChange={(value) => act(() => api.change({ engine: value === (cloud.isDefault ? "cloud" : "local") ? null : value }))} />
      {!cloud.isDefault
        ? <SettingsRow label={`Make ${provider.label} the default`} hint="Every recording goes to it unless you pick the local model.">
          <Button title="Make default" theme={theme} compact={compact} small loading={busy} onPress={() => act(() => api.change({ cloudDefault: true, engine: null }))} accessibilityLabel={`Make ${provider.label} the default`} />
        </SettingsRow>
        : null}
      {check ? <Text testID="dictation-cloud-check" style={{ ...t.meta, color: check.ok ? c.statusSuccess : c.statusDanger }}>{check.message}</Text> : null}
      {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
      <CloudTerms theme={theme} compact={compact} label={provider.label} />
      <CloudCap theme={theme} compact={compact} label={provider.label} />
    </View>;
  }
  return <View style={{ gap: 8 }}>
    <SettingsRow label={`Cloud engine: ${provider.label}`} hint={`Optional. With a key, dictation goes to the cloud for live text, and the local model takes over when it doesn't answer. The key stays on ${hostLabel}.`} />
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
        style={{ ...t.meta, flex: 1, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.surface2 }}
      />
      <Button title="Save" theme={theme} compact={compact} small kind="primary" disabled={!draft.trim()} loading={busy} onPress={() => act(() => api.setCloudKey(provider.id, draft))} accessibilityLabel={`Save the ${provider.label} key`} />
    </View>
    {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
  </View>;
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
    api.change({ cloudTerms: terms.length ? terms : null }).then(() => setDraft(null), (error: Error) => setProblem(error.message)).finally(() => setBusy(false));
  };
  return <View style={{ gap: 8 }}>
    <SettingsRow label="Words it should know" hint={`Names and terms ${label} gets as context, separated by commas. Only these words are sent with your audio.`} />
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
        style={{ ...t.meta, flex: 1, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.surface2 }}
      />
      <Button title="Save" theme={theme} compact={compact} small disabled={draft === null} loading={busy} onPress={save} accessibilityLabel="Save the words" />
    </View>
    {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
  </View>;
}

const dollars = (value: number) => `$${value.toFixed(2)}`;

/** The monthly spend cap: off by default; on, it shows this month's spend against it. */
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
    api.change({ cloudCapUsd: usd }).then(() => setDraft(""), (error: Error) => setProblem(error.message)).finally(() => setBusy(false));
  };
  const amount = Number(draft.replace(/^\$/, ""));
  const valid = draft.trim() !== "" && Number.isFinite(amount) && amount >= 0;
  if (cap) {
    const reached = cap.spentUsd >= cap.usd;
    return <SettingsRow label="Monthly cap" hint={`${dollars(cap.spentUsd)} of ${dollars(cap.usd)} this month (estimated).${reached ? " The cap is reached: the local model transcribes until next month." : ` At the cap the local model transcribes instead of ${label}.`}`}>
      <Button title="Turn off" theme={theme} compact={compact} small loading={busy} onPress={() => set(null)} accessibilityLabel="Turn off the monthly cap" />
    </SettingsRow>;
  }
  return <View style={{ gap: 8 }}>
    <SettingsRow label="Monthly cap" hint={`Off. Set an amount in US dollars and at it the local model transcribes instead of ${label}.`} />
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <TextInput
        testID="dictation-cloud-cap"
        value={draft}
        onChangeText={setDraft}
        keyboardType="decimal-pad"
        placeholder="10"
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel="Monthly cap in US dollars"
        style={{ ...t.meta, flex: 1, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface1, borderWidth: 1, borderColor: c.surface2 }}
      />
      <Button title="Set cap" theme={theme} compact={compact} small disabled={!valid} loading={busy} onPress={() => set(amount)} accessibilityLabel="Set the monthly cap" />
    </View>
    {problem ? <Text style={{ ...t.meta, color: c.statusDanger }}>{problem}</Text> : null}
  </View>;
}
