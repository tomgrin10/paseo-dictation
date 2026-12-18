// Plain words for mic errors. No React Native or DOM imports, so node tests cover it.

/** Plain words for the browser's mic errors. */
export function micErrorText(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Paseo isn't allowed to use the microphone. Allow it in your system or browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  if (name === "NotReadableError") return "The microphone is busy in another app.";
  // A page that isn't https (or a browser without the API): phones refuse the mic there.
  if (name === "NotSupportedError" || name === "TypeError") return "This browser can't use the microphone here. Open Paseo over https, then try again.";
  return "The microphone didn't start. Try again, or check that no other app is using it.";
}

/**
 * A plugin RPC's error in the plugin's own words, one line. Paseo wraps a handler's error for the client as
 * `Request failed: <words> requestType=… code=…` (0.21, seen in the 12-18 renders); the wrapper means nothing to a person.
 */
export function plainError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split("\n")[0]!.trim();
  const words = line.replace(/^Request failed:\s*/, "").replace(/\s+requestType=\S+(?:\s+code=\S+)?\s*$/, "").trim();
  return words || line;
}
