import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readAddPersonPreview } from "../../server/people/add-preview.js";
import { readHostnamesPreview } from "../../server/people/hostnames-preview.js";
import { defaultConfigPath, writeRawConfig } from "../../server/people/store.js";
import { BASE, tmp } from "./helpers.js";

// The preview RPCs return a command the operator pastes into a terminal. Whatever a caller sends, a command that comes back
// must contain only characters a shell treats as plain words: no quoting, expansion, separators or whitespace beyond single spaces.
const SAFE_COMMAND = /^paseo-users (?:hostnames|add) [a-z][a-z0-9_-]{1,31} (?:--[a-z-]+ ?[a-z0-9.,_-]*)(?: --[a-z-]+(?: [a-z0-9.,_-]+)?)* --expect-revision [0-9a-f]{64}$/;
const HOSTILE = [
  "a.example.test;id", "a.example.test && id", "a.example.test|id", "$(id).example.test", "`id`.example.test", "a.example.test\nid",
  "a.example.test\\", "'a.example.test'", "\"a.example.test\"", "a.example.test #", "a b.example.test", "a.example.test,b.example.test",
  "*.example.test", "-rf.example.test", "--set", ">out", "<in", "a.example.test%0a", "‮a.example.test", "ａ.example.test", "",
];
const NAMES = ["ann; id", "ann && id", "$(id)", "`id`", "ann\nid", "../ann", "ANN", "ann bob", "--clear", "a", "x".repeat(33), "ann'", "ｃｙ"];

describe("preview commands are safe to paste", () => {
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
      for (const command of commands) expect(command).toMatch(SAFE_COMMAND);
      // Everything hostile is refused outright (invalid or unknown person) rather than quoted.
      expect(results.filter((r) => r.state === "invalid" || r.state === "unknown-person").length).toBeGreaterThanOrEqual(HOSTILE.length);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
