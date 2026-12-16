// Settings → Dictation, Engine: the cloud engine's key (opt-in, AGENTS.md "The cloud engine"). Shown only when the
// plugin has a cloud provider. The key goes to the host once and never comes back: the row only knows "saved".
import { SettingsRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, TextInput, View } from "react-native";
import { Button, text } from "./kit";
import { useDictationSettings } from "./models";
import type { Theme } from "./theme";

export function CloudKeyRow({ theme, compact, hostLabel }: { theme: Theme; compact: boolean; hostLabel: string }) {
  const api = useDictationSettings();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const cloud = api.data?.cloud;
  if (!cloud || cloud.providers.length === 0) return null;
  const provider = cloud.providers.find((item) => item.id === cloud.provider) ?? cloud.providers[0]!;
  const c = theme.colors;
  const t = text(c);
  const act = (call: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    // The host's refusal never repeats the key, so it's safe to show.
    call().then(() => setDraft(""), (error: Error) => setProblem(error.message)).finally(() => setBusy(false));
  };
  if (cloud.hasKey && cloud.provider === provider.id) {
    return <SettingsRow label={`Cloud engine: ${provider.label}`} hint={`Your key is saved on ${hostLabel}. Live text comes from the cloud while you talk; the local model takes over when it doesn't answer.`}>
      <Button title="Remove key" theme={theme} compact={compact} small loading={busy} onPress={() => act(() => api.setCloudKey(provider.id, null))} accessibilityLabel={`Remove the ${provider.label} key`} />
    </SettingsRow>;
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
