// Pure text helpers for the mic, testable without React Native.

export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** The newest words of the live text, so the line ends where you are. */
export function tail(value: string, max = 64): string {
  if (value.length <= max) return value;
  return `…${value.slice(-(max - 1)).replace(/^\S*\s/, "")}`;
}

/** What a message box holds after `text` follows what was typed: one space between, none after a newline. */
export function joinPrompt(before: string, text: string): string {
  if (!before) return text;
  return /\s$/.test(before) ? `${before}${text}` : `${before} ${text}`;
}
