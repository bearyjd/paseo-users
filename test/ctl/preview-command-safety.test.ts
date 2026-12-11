import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAddPersonPreview } from "../../server/people/add-preview.js";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { BASE, tmp } from "./helpers.js";

// The preview RPCs return a command the operator pastes into a terminal. Whatever a caller sends, a command that comes back
// must contain only plain shell words: single spaces, and tokens of letters, digits and . , _ - (no quoting, expansion or separators).
const WORD = /^[A-Za-z0-9._,-]+$/;
const PERSON = /^[a-z][a-z0-9_-]{1,31}$/;
const REVISION = /^[0-9a-f]{64}$/;
function isSafeCommand(command: string): boolean {
  const tokens = command.split(" ");
  const [program, verb, person] = tokens;
  const revisionAt = tokens.length - 1;
  return tokens.every((token) => WORD.test(token)) &&
    program === "paseo-users" && (verb === "hostnames" || verb === "add") &&
    PERSON.test(person ?? "") &&
    tokens[revisionAt - 1] === "--expect-revision" && REVISION.test(tokens[revisionAt] ?? "");
}
const HOSTILE = [
  "a.example.test;id", "a.example.test && id", "a.example.test|id", "$(id).example.test", "`id`.example.test", "a.example.test\nid",
  "a.example.test\\", "'a.example.test'", "\"a.example.test\"", "a.example.test #", "a b.example.test", "a.example.test,b.example.test",
  "*.example.test", "-rf.example.test", "--set", ">out", "<in", "a.example.test%0a", "‮a.example.test", "ａ.example.test", "",
];
const NAMES = ["ann; id", "ann && id", "$(id)", "`id`", "ann\nid", "../ann", "ANN", "ann bob", "--clear", "a", "x".repeat(33), "ann'", "ｃｙ"];

describe("preview commands are safe to paste", () => {
  it("the checker itself rejects shell syntax", () => {
    const rev = "a".repeat(64);
    expect(isSafeCommand(`paseo-users hostnames ann --clear --expect-revision ${rev}`)).toBe(true);
    for (const bad of [
      `paseo-users hostnames ann; id --clear --expect-revision ${rev}`, `paseo-users hostnames ann --set "a.example.test" --expect-revision ${rev}`,
      `paseo-users hostnames ann --set $(id) --expect-revision ${rev}`, `paseo-users hostnames  ann --clear --expect-revision ${rev}`,
      `paseo-users hostnames ann --clear --expect-revision ${rev}\nid`, `paseo-users hostnames ann --clear --expect-revision abc`,
      `sh hostnames ann --clear --expect-revision ${rev}`,
    ]) expect(isSafeCommand(bad), bad).toBe(false);
  });

  it("never returns a command containing shell syntax, whatever the input", async () => {
    const home = await tmp();
    const env = { home, xdgConfigHome: join(home, "config") };
    try {
      await writeRawConfig(defaultConfigPath(env), { ...BASE, people: [{ name: "ann", acknowledge: ["shared-provider-history"] }] }, true);
      const results = [
        // Positive controls: valid inputs must produce commands, so the pattern below is really exercised.
        await readHostnamesPreview(env, { person: "ann", hostnames: ["ok.example.test", ".proxy.example.test"] }),
        await readHostnamesPreview(env, { person: "ann", hostnames: [] }),
        await readAddPersonPreview(env, { name: "dee", hostnames: ["dee.example.test"], acknowledgeSharedHistory: true }),
        await readAddPersonPreview(env, { name: "eve", hostnames: [], acknowledgeSharedHistory: true }),
        ...(await Promise.all(HOSTILE.flatMap((h) => [
          readHostnamesPreview(env, { person: "ann", hostnames: [h] }),
          readAddPersonPreview(env, { name: "cy", hostnames: [h], acknowledgeSharedHistory: true }),
        ]))),
        ...(await Promise.all(NAMES.flatMap((name) => [
          readHostnamesPreview(env, { person: name, hostnames: ["ok.example.test"] }),
          readAddPersonPreview(env, { name, hostnames: [], acknowledgeSharedHistory: true }),
        ]))),
      ];
      const commands = results.flatMap((r) => (r.state === "ready" ? [r.command] : []));

      expect(commands.length).toBeGreaterThanOrEqual(4);
      for (const command of commands) expect(isSafeCommand(command), command).toBe(true);
      // Everything hostile is refused outright (invalid or unknown person) rather than quoted.
      expect(results.filter((r) => r.state === "invalid" || r.state === "unknown-person").length).toBeGreaterThanOrEqual(HOSTILE.length);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
