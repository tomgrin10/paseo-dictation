// The browser's mic errors in plain words: never a raw DOMException name or message.
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { micErrorText, plainError } from "../client/errors.ts";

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

test("a plugin RPC's error reads as the plugin's own words: no transport wrapper, one line", async () => {
  // Paseo 0.21 wraps a handler's error for the client (seen in the 12-18 renders of Your languages).
  const wrapped = 'Request failed: "Portugese" isn\'t a language it knows. Use a name like Portuguese or a code like pt. requestType=plugin.rpc.invoke.request code=handler_error';
  assert.equal(plainError(wrapped), '"Portugese" isn\'t a language it knows. Use a name like Portuguese or a code like pt.');
  assert.equal(plainError(new Error(wrapped)), plainError(wrapped));
  assert.equal(plainError("The list holds at most 20 languages.\n    at Service.set (service.ts:1:1)"), "The list holds at most 20 languages.");
  assert.equal(plainError("Request failed"), "Request failed", "nothing but the wrapper: keep it");
  const { saveLanguages } = await import("../client/choices.ts");
  assert.equal(await saveLanguages("Portugese", () => Promise.reject(new Error(wrapped))), plainError(wrapped), "the inline error uses it");
  const kit = await import("node:fs/promises").then((fs) => fs.readFile(new URL("../client/kit.tsx", import.meta.url), "utf8"));
  assert.match(kit, /export function errorText[^}]*plainError\(error\)/, "every settings error goes through it");
});
