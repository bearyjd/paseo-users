import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, startDisposableDaemon, type Harness } from "./daemon-harness.js";

/**
 * Installs THIS plugin into a disposable daemon and checks it loads under Paseo's real plugin
 * compiler, serves its RPCs and publishes its client bundle. Opt in with PASEO_PROBE=1 (same safety rules as blockers.probe.ts).
 */
const enabled = process.env.PASEO_PROBE === "1";
const cli = () =>
  process.env.PASEO_PROBE_CLI ?? execFileSync("realpath", [execFileSync("which", ["paseo"], { encoding: "utf8" }).trim()], { encoding: "utf8" }).trim();

describe.skipIf(!enabled)("plugin loads in a real daemon", () => {
  let harness: Harness;
  beforeAll(async () => {
    harness = await startDisposableDaemon(cli(), {
      config: { pluginsEnabled: true, plugins: { "paseo-users": { source: "directory", path: process.env.PASEO_PROBE_PLUGIN_DIR ?? process.cwd(), enabled: true } } },
    });
  });
  afterAll(async () => { await harness?.stop(); });

  it("is listed and serves users.status.get, reporting that nothing is enforced", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "operator" });
    const listed = await operator.request({ type: "plugin.list.request" });
    expect(JSON.stringify(listed)).toContain("paseo-users");
    const status = await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.status.get", input: {} });
    expect(status).toMatchObject({
      type: "plugin.rpc.invoke.response",
      payload: { output: { plugin: "paseo-users", enforcement: "none", contractVersion: 1 } },
    });
    operator.close();
  });

  it("publishes the People settings client bundle", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "people-catalog" });
    try {
      const response = await operator.request({ type: "plugin.catalog.get.request" });
      expect(response).toMatchObject({
        type: "plugin.catalog.get.response",
        payload: { plugins: expect.arrayContaining([
          expect.objectContaining({ id: "paseo-users", clientBundle: expect.stringContaining("addSettingsScreen") }),
        ]) },
      });
    } finally {
      operator.close();
    }
  });

  it("reports an unconfigured People list in a fresh daemon", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "people-operator" });
    try {
      const response = await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.list", input: {} });
      expect(response).toMatchObject({
        type: "plugin.rpc.invoke.response",
        payload: { output: { state: "unconfigured" } },
      });
    } finally {
      operator.close();
    }
  });

  it("serves an empty signed-change history in a fresh daemon and rejects extra input", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "history-operator" });
    try {
      const response = await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.history.get", input: {} });
      expect(response).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "ready", entries: [], enforcement: "none" } } });
      expect((await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.history.get", input: { path: "/x" } })).type).not.toBe("plugin.rpc.invoke.response");
    } finally {
      operator.close();
    }
  });

  it("reports a person's notice as unconfigured in a fresh daemon and rejects a path, a bad name or extra input", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "notice-operator" });
    try {
      const call = (input: unknown) => operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.notice.get", input });
      expect(await call({ person: "ann" })).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "unconfigured" } } });
      for (const input of [{ person: "../ann" }, { person: "ann", path: "/x" }, {}]) {
        expect((await call(input)).type).not.toBe("plugin.rpc.invoke.response");
      }
    } finally {
      operator.close();
    }
  });

  it("previews a hostnames change as unconfigured in a fresh daemon and rejects extra input", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "preview-operator" });
    try {
      const response = await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.hostnames.preview", input: { person: "ann", hostnames: ["ann.example.test"] } });
      expect(response).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "unconfigured" } } });
      const extra = await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.hostnames.preview", input: { person: "ann", hostnames: [], path: "/x" } });
      expect(extra.type).not.toBe("plugin.rpc.invoke.response");
    } finally {
      operator.close();
    }
  });

  it("previews adding a shared person as unconfigured in a fresh daemon and rejects a port or extra input", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "add-preview-operator" });
    try {
      const call = (input: unknown) => operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method: "users.people.add.preview", input });
      expect(await call({ name: "cy", hostnames: [], acknowledgeSharedHistory: true })).toMatchObject({
        type: "plugin.rpc.invoke.response", payload: { output: { state: "unconfigured" } },
      });
      expect((await call({ name: "cy", hostnames: [], acknowledgeSharedHistory: true, port: 7000 })).type).not.toBe("plugin.rpc.invoke.response");
    } finally {
      operator.close();
    }
  });

  it("confirm RPCs refuse in a fresh daemon, with a bad signature, and with extra input", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "confirm-operator" });
    try {
      const call = (method: string, input: unknown) => operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method, input });
      const signed = { revision: "a".repeat(64), expires: Math.floor(Date.now() / 1000) + 60, nonce: "b".repeat(32), signature: "c".repeat(128) };
      const hostnames = await call("users.people.hostnames.confirm", { person: "ann", hostnames: ["ann.example.test"], ...signed });
      expect(hostnames).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "refused" } } });
      const add = await call("users.people.add.confirm", { name: "cy", hostnames: [], acknowledgeSharedHistory: true, ...signed });
      expect(add).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "refused" } } });
      const password = await call("users.people.password.confirm", { person: "ann", action: "password-rotate", state: "d".repeat(64), ...signed });
      expect(password).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "refused" } } });
      const service = { ...signed, action: "revoke", person: "ann", installationId: "d".repeat(32), generation: 0, state: "e".repeat(64) };
      const serviceAvailability = process.platform === "linux" && (process.getuid?.() ?? 0) > 0 ? "unconfigured" : "unavailable";
      const servicePreview = await call("users.people.service.preview", { person: service.person, action: service.action });
      expect(servicePreview).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: serviceAvailability } } });
      const serviceConfirm = await call("users.people.service.confirm", service);
      expect(serviceConfirm).toMatchObject({ type: "plugin.rpc.invoke.response", payload: { output: { state: "refused", reason: serviceAvailability } } });
      expect((await call("users.people.service.preview", { person: service.person, action: service.action, unit: "other.service" })).type).not.toBe("plugin.rpc.invoke.response");
      expect((await call("users.people.service.confirm", { ...service, unit: "other.service" })).type).not.toBe("plugin.rpc.invoke.response");
      expect(JSON.stringify(password)).not.toContain("operator-signature");
      expect((await call("users.people.password.confirm", { person: "ann", action: "password-rotate", state: "d".repeat(64), ...signed, path: "/x" })).type).not.toBe("plugin.rpc.invoke.response");
      expect(JSON.stringify(hostnames)).not.toContain("operator-signature");
      expect((await call("users.people.hostnames.confirm", { person: "ann", hostnames: [], ...signed, path: "/x" })).type).not.toBe("plugin.rpc.invoke.response");
    } finally {
      operator.close();
    }
  });

  it("a non-operator session cannot call the plugin's RPCs", async () => {
    const dev = await connect(harness, { password: harness.password, clientId: "dev", sessionPermissions: ["workspace.read", "workspace.write"] });
    for (const method of ["users.status.get", "users.people.list", "users.people.hostnames.preview", "users.people.add.preview", "users.people.hostnames.confirm", "users.people.add.confirm", "users.people.password.preview", "users.people.password.confirm", "users.people.service.preview", "users.people.service.confirm", "users.people.history.get", "users.people.notice.get"]) {
      const r = await dev.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method, input: {} });
      expect(r).toMatchObject({ type: "rpc_error", payload: { code: "access_denied" } });
    }
    dev.close();
  });

  it("the plugin registers no account-mutating RPC", async () => {
    const operator = await connect(harness, { password: harness.password, clientId: "operator-2" });
    for (const method of ["users.create", "users.login", "users.list", "users.revoke"]) {
      const r = await operator.request({ type: "plugin.rpc.invoke.request", pluginId: "paseo-users", method, input: {} }).catch((e: Error) => ({ type: "error", message: e.message }));
      expect(r.type).not.toBe("plugin.rpc.invoke.response");
    }
    operator.close();
  });
});
