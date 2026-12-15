// Plain words for mic errors. No React Native or DOM imports, so node tests cover it.

/** Plain words for the browser's mic errors. */
export function micErrorText(error: unknown): string {
  const name = (error as { name?: string } | null)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Paseo isn't allowed to use the microphone. Allow it in your system or browser settings, then try again.";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone was found.";
  if (name === "NotReadableError") return "The microphone is busy in another app.";
  return `The microphone didn't start: ${(error as Error)?.message ?? String(error)}`;
}
