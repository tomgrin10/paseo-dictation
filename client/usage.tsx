// Settings → Dictation, Cloud cost: what the cloud engine cost over time (AGENTS.md "Cloud usage"). Shown only while a
// cloud key is saved (the host answers null otherwise). One series, so one hue and no legend; the section title names it.
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { usageGetRpc, usageSetRpc, type UsageInfo } from "../shared/contracts";
import { Button, errorText, RowInset, SettingsGroup, text } from "./kit";
import { usageWords } from "./choices";
import { useDictationSettings } from "./models";
import { tabular, withAlpha, type Theme } from "./theme";

const PERIODS = [{ value: "day" as const, label: "Days" }, { value: "week" as const, label: "Weeks" }, { value: "month" as const, label: "Months" }];
const CHART_HEIGHT = 96;

export function UsageSection({ theme, compact }: { theme: Theme; compact: boolean }) {
  const get = useRpc(usageGetRpc);
  const set = useRpc(usageSetRpc);
  const [usage, setUsage] = useState<UsageInfo | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Saving or removing the key shows or hides this section at once, and a cap set or turned off shows at once too,
  // not on the next poll.
  const cloud = useDictationSettings().data?.cloud;
  const keyed = `${cloud?.hasKey ?? false}:${cloud?.cap?.usd ?? ""}`;
  useEffect(() => {
    let live = true;
    const load = () => get({}).then((data) => { if (live) { setUsage(data.usage); setProblem(null); } }).catch((error) => { if (live) setProblem(errorText(error)); });
    void load();
    const timer = setInterval(load, 60_000);
    return () => { live = false; clearInterval(timer); };
  }, [keyed]);
  // Hidden entirely while no cloud key is saved.
  if (!usage) return null;
  const change = (patch: { period?: UsageInfo["period"]; usdPerHour?: number | null }) =>
    set(patch).then((data) => { setUsage(data.usage); setProblem(null); }, (error) => setProblem(errorText(error)));
  return <SettingsGroup title="Cloud cost" theme={theme} compact={compact}><SettingsCard>
    <RowInset alone><UsageCard theme={theme} compact={compact} usage={usage} onPeriod={(period) => void change({ period })} /></RowInset>
    {usage.cap ? <RowInset alone><CapMeter theme={theme} cap={usage.cap} /></RowInset> : null}
    <RateRow theme={theme} compact={compact} usage={usage} onRate={(usdPerHour) => change({ usdPerHour })} />
    {problem ? <RowInset alone><Text style={{ ...text(theme.colors).meta, color: theme.colors.statusDanger }}>{problem}</Text></RowInset> : null}
  </SettingsCard></SettingsGroup>;
}

function UsageCard({ theme, compact, usage, onPeriod }: { theme: Theme; compact: boolean; usage: UsageInfo; onPeriod: (period: UsageInfo["period"]) => void }) {
  const c = theme.colors;
  const t = text(c);
  const words = usageWords(usage);
  const [picked, setPicked] = useState<number | null>(null);
  const index = picked !== null && picked < usage.buckets.length ? picked : usage.buckets.length - 1;
  const max = Math.max(...usage.buckets.map((bucket) => bucket.usd), 0);
  return <View style={{ gap: 12 }}>
    <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "flex-start" : "flex-end", justifyContent: "space-between", gap: 10 }}>
      <View style={{ gap: 2 }}>
        <Text style={t.meta}>{`${usage.provider}, all time`}</Text>
        <Text accessibilityLabel={`Total: ${words.total}`} style={{ color: c.foreground, fontSize: 28, lineHeight: 34, fontWeight: "600", ...tabular }}>{words.total}</Text>
        <Text style={t.meta}>{words.totalDetail}</Text>
      </View>
      <View accessibilityRole="radiogroup" style={{ flexDirection: "row", gap: 4, padding: 2, borderRadius: 8, backgroundColor: c.surface2 }}>
        {PERIODS.map((period) => {
          const on = usage.period === period.value;
          return <Pressable key={period.value} accessibilityRole="radio" accessibilityState={{ checked: on }} accessibilityLabel={`Cost per ${period.value}`} onPress={() => { setPicked(null); onPeriod(period.value); }}
            style={{ minHeight: compact ? 44 : 28, paddingHorizontal: 12, borderRadius: 6, justifyContent: "center", backgroundColor: on ? c.surface0 : "transparent", borderWidth: 1, borderColor: on ? c.border : "transparent" }}>
            <Text style={{ ...t.meta, color: on ? c.foreground : c.foregroundMuted }}>{period.label}</Text>
          </Pressable>;
        })}
      </View>
    </View>
    <View style={{ gap: 6 }}>
      <Text style={{ ...t.meta, color: c.foreground }}>{words.bucket(index)}</Text>
      <View accessibilityLabel={words.chartLabel} style={{ height: CHART_HEIGHT, flexDirection: "row", alignItems: "flex-end", gap: 2, borderBottomWidth: 1, borderBottomColor: c.border }}>
        {usage.buckets.map((bucket, at) => {
          const height = max > 0 ? Math.max(bucket.usd > 0 ? 3 : 0, Math.round((bucket.usd / max) * (CHART_HEIGHT - 4))) : 0;
          const on = at === index;
          return <Pressable key={bucket.start} accessibilityRole="button" accessibilityLabel={words.bucket(at)} onPress={() => setPicked(at)} style={{ flex: 1, height: CHART_HEIGHT, justifyContent: "flex-end", alignItems: "center" }}>
            <View style={{ width: "100%", maxWidth: 24, height, borderTopLeftRadius: 4, borderTopRightRadius: 4, backgroundColor: on ? c.accent : withAlpha(c.accent, 0.45) }} />
          </Pressable>;
        })}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={t.small}>{words.first}</Text>
        <Text style={t.small}>{words.last}</Text>
      </View>
    </View>
  </View>;
}

/** Spend vs the monthly cap, only while the cap is on. */
function CapMeter({ theme, cap }: { theme: Theme; cap: NonNullable<UsageInfo["cap"]> }) {
  const c = theme.colors;
  const t = text(c);
  const share = Math.min(1, cap.spentUsd / cap.usd);
  const over = cap.spentUsd >= cap.usd;
  return <View style={{ gap: 6 }} accessibilityLabel={`This month: $${cap.spentUsd.toFixed(2)} of the $${cap.usd.toFixed(2)} monthly cap`}>
    <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
      <Text style={t.label}>Monthly cap</Text>
      <Text style={{ ...t.meta, color: over ? c.statusWarning : c.foreground }}>{`$${cap.spentUsd.toFixed(2)} of $${cap.usd.toFixed(2)}`}</Text>
    </View>
    <View style={{ height: 6, borderRadius: 3, backgroundColor: c.surface2, overflow: "hidden" }}>
      <View style={{ width: `${Math.round(share * 100)}%`, height: 6, borderRadius: 3, backgroundColor: over ? c.statusWarning : c.accent }} />
    </View>
    {over ? <Text style={t.meta}>The cap is reached: the local model transcribes until next month.</Text> : null}
  </View>;
}

/** The price per hour the dollars come from: the provider's published one, or one set here. */
function RateRow({ theme, compact, usage, onRate }: { theme: Theme; compact: boolean; usage: UsageInfo; onRate: (usdPerHour: number | null) => Promise<void> }) {
  const c = theme.colors;
  const t = text(c);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const rate = usage.rate;
  const value = Number(draft);
  const valid = draft.trim() !== "" && Number.isFinite(value) && value >= 0 && value <= 1000;
  const save = (next: number | null) => { setBusy(true); void onRate(next).finally(() => { setBusy(false); setDraft(""); }); };
  const hint = rate
    ? `${usage.estimate ? "The cost is an estimate: billed time × " : "Rate: "}$${rate.usdPerHour.toFixed(2)} per hour${rate.source === "user" ? ", set here." : `, ${usage.provider}'s published price${rate.from ? ` (${rate.from})` : ""}.`}`
    : `${usage.provider} has no published price here. Set the price per hour to see dollars.`;
  return <View>
    <SettingsRow label="Price per hour" hint={hint}>
      {rate?.source === "user" ? <Button title="Use published" theme={theme} compact={compact} small loading={busy} onPress={() => save(null)} accessibilityLabel={`Use ${usage.provider}'s published price`} /> : null}
    </SettingsRow>
    <RowInset>
    <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
      <TextInput
        testID="dictation-usage-rate"
        value={draft}
        onChangeText={setDraft}
        inputMode="decimal"
        placeholder={rate ? rate.usdPerHour.toFixed(2) : "0.00"}
        placeholderTextColor={c.foregroundMuted}
        accessibilityLabel="Price per hour, in US dollars"
        style={{ ...t.meta, width: 120, minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 8, color: c.foreground, backgroundColor: c.surface0, borderWidth: 1, borderColor: c.border }}
      />
      <Text style={t.meta}>US$ per hour</Text>
      <Button title="Save" theme={theme} compact={compact} small disabled={!valid} loading={busy} onPress={() => save(value)} accessibilityLabel="Save the price per hour" />
    </View>
    </RowInset>
  </View>;
}
