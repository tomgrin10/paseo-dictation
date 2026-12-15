import type { PluginClientContext } from "@getpaseo/plugin/client";
import { detectHostRecorder } from "./client/capture";
import { joinRendezvous } from "./client/copy";
import { CANCEL_ACTION, MicFooter, MicItem, MicNewWorkspace, RECORDING_SCOPE, TOGGLE_ACTION } from "./client/mic";
import { SettingsScreen } from "./client/settings";
import { SHORTCUT } from "./shared/contracts.ts";
import { linkStatusRpc } from "./shared/paseo-dictation.ts";

export default function contribute(client: PluginClientContext) {
  // A phone mic for plugins, if this Paseo has one (feature-detected by name; never required).
  detectHostRecorder(client);
  // Gives the server a Paseo connection soon after start, to re-check "Use for Paseo's dictation" (and restore
  // Paseo's own provider if this engine can't run).
  void client.rpc(linkStatusRpc, {}).catch(() => undefined);
  const removers = [
    // Offer this host's engine to the other copies in the app (transcribing on this Mac; client/devices.ts).
    joinRendezvous(client.rpc.bind(client)),
    client.addComposerItem({ id: "mic", Component: MicItem }),
    // The live bar lives beside the composer, never in the composer item (see client/placement.ts).
    client.addChatFooterItem({ id: "live", Component: MicFooter }),
    client.addNewWorkspaceItem({ id: "live", Component: MicNewWorkspace }),
    client.addAction({ id: TOGGLE_ACTION, title: "Start/stop local dictation", icon: "Mic", context: "global" }),
    client.addKeybinding({ action: TOGGLE_ACTION, combo: SHORTCUT }),
    client.addAction({ id: CANCEL_ACTION, title: "Cancel local dictation", icon: "X", context: "global" }),
    client.addKeybinding({ action: CANCEL_ACTION, combo: "Escape", when: { scope: RECORDING_SCOPE } }),
    client.addSettingsScreen({ id: "settings", title: "Dictation", icon: "Mic", Component: SettingsScreen }),
  ];
  return () => {
    for (const remove of removers) void remove();
  };
}
