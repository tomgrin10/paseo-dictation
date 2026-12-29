import type { PluginClientContext } from "@getpaseo/plugin/client";
import { detectHostRecorder } from "./client/capture";
import { joinRendezvous } from "./client/copy";
import { HostFeed } from "./client/feed.ts";
import { withFeed } from "./client/feed-context";
import { CANCEL_ACTION, MicFooter, MicItem, MicNewWorkspace, RECORDING_SCOPE, SEND_ACTION, TOGGLE_ACTION } from "./client/mic";
import { SettingsScreen } from "./client/settings";
import { SHORTCUT } from "./shared/contracts.ts";
import { linkStatusRpc } from "./shared/paseo-dictation.ts";

export default function contribute(client: PluginClientContext) {
  // A phone mic for plugins, if this Paseo has one (feature-detected by name; never required).
  detectHostRecorder(client);
  // Gives the server a Paseo connection soon after start, to re-check "Use for Paseo's dictation" (and restore
  // Paseo's own provider if this engine can't run).
  void client.rpc(linkStatusRpc, {}).catch(() => undefined);
  // The line and the settings of this host, one watch however many mics and settings rows are up (client/feed.ts).
  const feed = new HostFeed((contract, input, onEvent, options) => client.subscribe(contract, input, onEvent, options));
  const removers = [
    () => feed.stop(),
    // Offer this host's engine to the other copies in the app (transcribing on this Mac; client/devices.ts).
    // Its line reaches the other copies through its own subscription when this Paseo has the non-hook one.
    joinRendezvous(client.rpc.bind(client), undefined, typeof client.subscribe === "function" ? (contract, input, onEvent) => client.subscribe(contract, input, onEvent) : null),
    client.addComposerItem({ id: "mic", Component: withFeed(feed, MicItem) }),
    // The live bar lives beside the composer, never in the composer item (client/placement.ts). In a chat it's
    // Paseo's pill slot, anchored right above the message box on every size; the chat footer slot ends the timeline
    // (in a short chat, far above the box), so it's only the fallback for Paseo without pill items.
    typeof client.addComposerPillItem === "function"
      ? client.addComposerPillItem({ id: "live", title: "Dictation", Component: withFeed(feed, MicFooter) })
      : client.addChatFooterItem({ id: "live", Component: withFeed(feed, MicFooter) }),
    client.addNewWorkspaceItem({ id: "live", Component: withFeed(feed, MicNewWorkspace) }),
    client.addAction({ id: TOGGLE_ACTION, title: "Start/stop local dictation", icon: "Mic", context: "global" }),
    client.addKeybinding({ action: TOGGLE_ACTION, combo: SHORTCUT }),
    client.addAction({ id: CANCEL_ACTION, title: "Cancel local dictation", icon: "X", context: "global" }),
    client.addKeybinding({ action: CANCEL_ACTION, combo: "Escape", when: { scope: RECORDING_SCOPE } }),
    client.addAction({ id: SEND_ACTION, title: "Send local dictation", icon: "ArrowUp", context: "global" }),
    client.addSettingsScreen({ id: "settings", title: "Dictation", icon: "Mic", Component: withFeed(feed, SettingsScreen) }),
  ];
  return () => {
    for (const remove of removers) void remove();
  };
}
