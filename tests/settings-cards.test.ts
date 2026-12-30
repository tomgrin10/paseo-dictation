// settings-rows-sit-in-a-card (AGENTS.md): Paseo 0.23 draws the settings inside a card when there is more than one host,
// where loose rows and Paseo's SettingsSection change their distances. Rows in a SettingsCard under the kit's heading
// look right in both places.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { describe, test } from "node:test";

const client = new URL("../client/", import.meta.url);
const read = (file: string) => readFile(new URL(file, client), "utf8");

describe("settings rows sit in Paseo's card", () => {
  test("no Paseo SettingsSection anywhere in the client", async () => {
    for (const file of (await readdir(client)).filter((name) => name.endsWith(".tsx"))) {
      assert.doesNotMatch(await read(file), /<Settings(Section|Group) title="[^"]*">/, `${file}: use kit.tsx's SettingsGroup with theme and compact`);
      assert.doesNotMatch(await read(file), /\bSettingsSection\b/, file);
    }
  });

  test("each group with rows holds one SettingsCard around all of them", async () => {
    for (const [file, title] of [["settings.tsx", "Engine"], ["usage.tsx", "Cloud cost"]] as const) {
      const source = await read(file);
      const from = source.indexOf(`<SettingsGroup title="${title}"`);
      const group = source.slice(from, source.indexOf("</SettingsGroup>", from));
      assert.ok(from > 0, title);
      assert.match(group, /^<SettingsGroup [^\n]*><SettingsCard>\n/, title);
      assert.match(group, /<\/SettingsCard>$/, title);
    }
  });

  test("a field under a row goes through RowInset, so it starts where the rows' text starts", async () => {
    for (const file of ["cloud-key.tsx", "models.tsx", "usage.tsx"]) {
      const source = await read(file);
      for (let at = source.indexOf("<TextInput"); at >= 0; at = source.indexOf("<TextInput", at + 1)) {
        assert.ok(source.lastIndexOf("<RowInset", at) > source.lastIndexOf("</RowInset>", at), `${file}: the field at ${at} is outside RowInset`);
      }
    }
  });
});
