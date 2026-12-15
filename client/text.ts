// Pure text helpers for the mic, testable without React Native.

export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

/** The newest words of the live text, so the line ends where you are. */
export function tail(value: string, max = 64): string {
  if (value.length <= max) return value;
  return `…${value.slice(-(max - 1)).replace(/^\S*\s/, "")}`;
}

/** `value` after `before`, a space apart (or nothing between when `before` is empty or already ends in whitespace). */
export function joinText(before: string, value: string): string {
  if (!before) return value;
  return /\s$/.test(before) ? `${before}${value}` : `${before} ${value}`;
}
