import type { PluginClientContext } from "@getpaseo/plugin/client";
import { detectHostRecorder } from "./client/capture";
import { CANCEL_ACTION, MicFooter, MicItem, RECORDING_SCOPE, SEND_ACTION, TOGGLE_ACTION } from "./client/mic";
import { SettingsScreen } from "./client/settings";
import { SHORTCUT } from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  // A phone mic for plugins, if this Paseo has one (feature-detected by name; never required).
  detectHostRecorder(client);
  const removers = [
    client.addComposerItem({ id: "mic", Component: MicItem }),
    // The live bar sits right above the message box: Paseo's pill slot is anchored to the composer on every size,
    // while the chat footer slot ends the timeline (in a short chat that's far above the box). Older Paseo: footer.
    typeof client.addComposerPillItem === "function"
      ? client.addComposerPillItem({ id: "live", title: "Dictation", Component: MicFooter })
      : client.addChatFooterItem({ id: "live", Component: MicFooter }),
    client.addAction({ id: TOGGLE_ACTION, title: "Start/stop local dictation", icon: "Mic", context: "global" }),
    client.addKeybinding({ action: TOGGLE_ACTION, combo: SHORTCUT }),
    client.addAction({ id: CANCEL_ACTION, title: "Cancel local dictation", icon: "X", context: "global" }),
    client.addKeybinding({ action: CANCEL_ACTION, combo: "Escape", when: { scope: RECORDING_SCOPE } }),
    client.addAction({ id: SEND_ACTION, title: "Send local dictation", icon: "ArrowUp", context: "global" }),
    client.addKeybinding({ action: SEND_ACTION, combo: "Enter", when: { scope: RECORDING_SCOPE } }),
    client.addSettingsScreen({ id: "settings", title: "Dictation", icon: "Mic", Component: SettingsScreen }),
  ];
  return () => {
    for (const remove of removers) void remove();
  };
}
