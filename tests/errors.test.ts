// The browser's mic errors in plain words: never a raw DOMException name or message.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { micErrorText } from "../client/errors.ts";

test("every browser mic error reads as plain words", () => {
  const cases: [string, string, RegExp][] = [
    ["NotAllowedError", "Permission denied", /isn't allowed/],
    ["NotFoundError", "Requested device not found", /No microphone/],
    ["NotReadableError", "Could not start audio source", /busy in another app/],
    ["NotSupportedError", "Not supported", /can't use the microphone here/],
    ["TypeError", "Cannot read properties of undefined (reading 'getUserMedia')", /can't use the microphone here/],
    ["AbortError", "Starting audio failed", /didn't start/],
    ["SomethingNew", "Weird internal failure 0x80004005", /didn't start/],
  ];
  for (const [name, message, expected] of cases) {
    const text = micErrorText(Object.assign(new Error(message), { name }));
    assert.match(text, expected, name);
    assert.ok(!text.includes(message), `${name}: no raw message ("${text}")`);
  }
});
