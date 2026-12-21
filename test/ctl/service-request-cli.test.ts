import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { renderSharedUnit } from "../../server/people/isolation/same-user.js";
import { sharedUnitDir, unitName } from "../../server/people/isolation/shared.js";
import { generateOperatorKey } from "../../server/people/operator-signature.js";
import { passwordFilesFor } from "../../server/people/password-rotate.js";
import { readServicePreview } from "../../server/people/service-preview.js";
import { listServiceRequests, queueServiceRequest } from "../../server/people/service-queue.js";
import { signServiceRequest, type ServiceAction } from "../../server/people/service-request.js";
import { targetReader } from "../../server/people/service-target.js";
import { FakeQuery, sandbox, writeJson } from "./cli-helpers.js";
import { cfg } from "./helpers.js";

const consent = ["--yes", "--i-understand-this-changes-the-host"];

async function fixture(action: ServiceAction) {
  const s = await sandbox();
  const key = generateOperatorKey();
  const raw = cfg({ userHome: s.env.home, people: [{ name: "ann" }], operatorKey: key.publicKeyHex });
  await writeJson(s.configFile, raw);
  const config = parseConfig(raw);
  const person = config.people[0]!;
  const unit = unitName(person.name);
  const fragment = join(sharedUnitDir(config.userHome), unit);
  const files = passwordFilesFor(person, config)!;
  await mkdir(dirname(fragment), { recursive: true });
  await writeFile(fragment, renderSharedUnit(person, config), { mode: 0o600 });
  await mkdir(dirname(files.env), { recursive: true });
  await writeFile(files.env, "", { mode: 0o600 });
  const live = { ActiveState: "active", InvocationID: "1".repeat(32), UnitFileState: "enabled" };
  const output = () => Object.entries({
    Id: unit, LoadState: "loaded", NeedDaemonReload: "no", DropInPaths: "", FragmentPath: fragment, ...live,
  }).map(([name, value]) => `${name}=${value}`).join("\n");
  const query = async () => output();
  const manager = new FakeQuery((args) => {
    expect(args.slice(0, 4)).toEqual(["systemctl", "--user", "--no-pager", "show"]);
    expect(args.at(-1)).toBe(unit);
    return { code: 0, stdout: output() };
  });
  const preview = await readServicePreview(s.env, { person: person.name, action }, { query });
  if (preview.state !== "ready" || !preview.sign) throw new Error(`expected a signing challenge: ${preview.state === "unsupported" ? preview.reason : preview.state}`);
  const { request } = preview.sign;
  const signature = signServiceRequest(key.privateKeyPem, request);
  const queue = () => queueServiceRequest(s.configFile, request, signature, Math.floor(Date.now() / 1000), targetReader(config, action, query));
  await queue();
  return { s, live, manager, unit, files, fragment, queue };
}

it("requires consent and a matching action, then verifies a new active invocation", async () => {
  const { s, live, manager, unit, queue } = await fixture("restart");
  const execute = ["service-request", "restart", "ann", ...consent];
  expect((await s.run(["service-request", "list"])).out).toContain("queued  restart  ann");
  expect((await s.run(execute.slice(0, -1), { query: manager })).code).toBe(2);
  expect((await s.run(execute, { query: manager, isRoot: () => true })).code).toBe(2);
  expect((await s.run(["service-request", "revoke", "ann", ...consent], { query: manager })).code).toBe(2);
  expect(s.runner.calls).toEqual([]);

  const run = s.runner.run.bind(s.runner);
  s.runner.run = async (argv, opts) => {
    expect((await listServiceRequests(s.configFile))[0]?.status).toBe("in-progress");
    const result = await run(argv, opts);
    live.InvocationID = "2".repeat(32);
    return result;
  };
  const results = await Promise.all([s.run(execute, { query: manager }), s.run(execute, { query: manager })]);
  expect(results.map((result) => result.code).sort()).toEqual([0, 2]);
  expect(results.find((result) => result.code === 0)?.out).toBe("Verified restart for ann.\n");
  expect(s.runner.calls).toEqual([["systemctl", "--user", "restart", "--", unit]]);
  expect(await listServiceRequests(s.configFile)).toEqual([]);
  await expect(queue()).rejects.toMatchObject({ code: "stale" });
});

it("leaves an unverified action in progress and requires explicit recovery", async () => {
  const { s, manager } = await fixture("restart");
  const execute = ["service-request", "restart", "ann", ...consent];
  expect((await s.run(execute, { query: manager })).code).toBe(1);
  expect((await s.run(execute, { query: manager })).code).toBe(2);
  expect((await s.run(["service-request", "discard", "ann"])).code).toBe(2);
  expect((await s.run(["service-request", "clear", "ann"])).code).toBe(2);
  expect(s.runner.calls).toHaveLength(1);
  expect((await s.run(["service-request", "clear", "ann", "--yes"])).code).toBe(0);
  expect(await listServiceRequests(s.configFile)).toEqual([]);
});

it("verifies revoke after the plan disables the unit and installs a credential file", async () => {
  const { s, live, manager, files } = await fixture("revoke");
  const run = s.runner.run.bind(s.runner);
  s.runner.run = async (argv, opts) => {
    const result = await run(argv, opts);
    if (argv.includes("disable")) {
      live.ActiveState = "inactive";
      live.UnitFileState = "disabled";
    }
    if (argv[0] === "install" && argv.at(-1) === files.env) await copyFile(join(opts!.cwd, argv.at(-2)!), files.env);
    return result;
  };
  const result = await s.run(["service-request", "revoke", "ann", ...consent], { query: manager });
  expect(result).toMatchObject({ code: 0, err: "" });
  expect(result.out).toContain("Verified revoke for ann.");
  expect(await listServiceRequests(s.configFile)).toEqual([]);
});

it("refuses unit drift and invalidates approvals before direct revoke", async () => {
  const { s, fragment, manager, queue } = await fixture("restart");
  await writeFile(fragment, "[Service]\n");
  expect((await s.run(["service-request", "restart", "ann", ...consent], { query: manager })).code).toBe(2);
  expect(s.runner.calls).toEqual([]);
  expect((await s.run(["revoke", "ann", "--apply", ...consent])).code).toBe(0);
  expect(await listServiceRequests(s.configFile)).toEqual([]);
  await expect(queue()).rejects.toMatchObject({ code: "stale" });
});


it("keeps a partial revoke in progress and blocks a new direct revoke", async () => {
  const { s, live, manager } = await fixture("revoke");
  const run = s.runner.run.bind(s.runner);
  s.runner.run = async (argv, opts) => {
    if (argv.includes("disable")) {
      live.ActiveState = "inactive";
      live.UnitFileState = "disabled";
    }
    await run(argv, opts);
    return { code: argv[0] === "install" ? 1 : 0 };
  };
  const result = await s.run(["service-request", "revoke", "ann", ...consent], { query: manager });
  expect(result.code).toBe(1);
  expect(result.err).toContain("FAILED at ann.secret-env");
  expect((await listServiceRequests(s.configFile))[0]?.status).toBe("in-progress");
  expect((await s.run(["revoke", "ann", "--apply", ...consent])).code).toBe(2);
  expect(s.runner.calls).toHaveLength(2);
});


it.each(["whole-plan apply", "direct password install"])("blocks %s while a claim needs recovery", async (command) => {
  const { s, manager } = await fixture("restart");
  const out = join(s.root, "staged");
  const args = command === "whole-plan apply"
    ? ["apply", s.configFile, "--out", out, ...consent]
    : ["password", "ann", "--apply", "--out", out, ...consent];
  expect((await s.run(args)).code).toBe(2);
  expect((await listServiceRequests(s.configFile))[0]?.status).toBe("queued");
  expect((await s.run(["render", s.configFile, "--out", out])).code).toBe(0);
  expect((await s.run(["service-request", "restart", "ann", ...consent], { query: manager })).code).toBe(1);

  const result = await s.run(args);
  expect(result.code).toBe(2);
  expect(result.err).toContain("a service request is in progress for ann");
  expect(s.runner.calls).toHaveLength(1);
  expect((await listServiceRequests(s.configFile))[0]?.status).toBe("in-progress");

  expect((await s.run(["service-request", "clear", "ann", "--yes"])).code).toBe(0);
  expect((await s.run(args)).code).toBe(0);
});
