import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { parseConfig } from "../../server/people/config.js";
import { renderSharedUnit } from "../../server/people/isolation/same-user.js";
import { sharedUnitDir, unitName } from "../../server/people/isolation/shared.js";
import { generateOperatorKey } from "../../server/people/operator-signature.js";
import { passwordFilesFor } from "../../server/people/password-rotate.js";
import { readRequestState, requestStatePath, type RequestState } from "../../server/people/request-state.js";
import { readServicePreview } from "../../server/people/service-preview.js";
import { queueServiceRequest } from "../../server/people/service-queue.js";
import { signServiceRequest, type ServiceAction, type ServiceRequest } from "../../server/people/service-request.js";
import { targetReader } from "../../server/people/service-target.js";
import { sandbox } from "./cli-helpers.js";
import { cfg, FakeRunner } from "./helpers.js";
import { effectsOf, HostRunner, hostQuery, initHost, showUnit, type HostFiles } from "./request-host.js";

export const CONSENT = ["--yes", "--i-understand-this-changes-the-host"];
const operator = generateOperatorKey();
export interface Signed { request: ServiceRequest; signature: string }

/** One plain shared person, `ann`, with an installed unit on a synthetic host. Everything is under a temp directory. */
export async function requestFixture() {
  const s = await sandbox();
  const raw = cfg({ userHome: s.env.home, people: [{ name: "ann" }], operatorKey: operator.publicKeyHex });
  await mkdir(dirname(s.configFile), { recursive: true });
  await writeFile(s.configFile, JSON.stringify(raw), { mode: 0o600 });
  const config = parseConfig(raw);
  const person = config.people[0]!;
  const unit = unitName(person.name);
  const fragment = join(sharedUnitDir(config.userHome), unit);
  const passwordFile = passwordFilesFor(person, config)!.env;
  await mkdir(dirname(fragment), { recursive: true });
  await writeFile(fragment, renderSharedUnit(person, config), { mode: 0o600 });
  await mkdir(dirname(passwordFile), { recursive: true });
  await writeFile(passwordFile, "PASEO_PASSWORD=synthetic-old-password\n", { mode: 0o600 });
  const host: HostFiles = { live: join(s.root, "live.json"), effects: join(s.root, "effects.log"), unit, fragment, passwordFile };
  initHost(host);
  const query = async () => showUnit(host);
  const stateFile = requestStatePath(s.configFile);

  const sign = async (action: ServiceAction = "restart"): Promise<Signed> => {
    const preview = await readServicePreview(s.env, { person: "ann", action }, { query });
    if (preview.state !== "ready" || !preview.sign) throw new Error(`expected a challenge, got ${preview.state}`);
    const { request } = preview.sign;
    return { request, signature: signServiceRequest(operator.privateKeyPem, request) };
  };
  /** Submit a signed request the way the confirm RPC does. Resolves to "queued" or the refusal code. */
  const submit = ({ request, signature }: Signed, now = Math.floor(Date.now() / 1000)): Promise<string> =>
    queueServiceRequest(s.configFile, request, signature, now, (name, generation, current) =>
      targetReader(current, request.action, query)(name, generation))
      .then(() => "queued", (error) => (error as { code?: string }).code ?? String(error));
  const cli = (...argv: string[]) => s.run(argv, { query: hostQuery(host), runner: new HostRunner(host) });
  const execute = (action: ServiceAction = "restart") => cli("service-request", action, "ann", ...CONSENT);
  /** The command fails, so the claim stays in progress with an unknown outcome. */
  const executeUnknown = async () => {
    await s.run(["service-request", "restart", "ann", ...CONSENT], { query: hostQuery(host), runner: new FakeRunner(() => true) });
    expect((await state()).pending.ann?.status).toBe("in-progress");
  };
  const state = async (): Promise<RequestState> => {
    const read = await readRequestState(s.configFile);
    if (read.state !== "ready") throw new Error(`expected a ready state, got ${read.state}`);
    return read.value;
  };
  const staleTemporaries = async () => (await readdir(dirname(stateFile))).filter((name) => name.endsWith(".tmp"));
  return { s, host, stateFile, sign, submit, cli, execute, executeUnknown, state, staleTemporaries, effects: () => effectsOf(host), stateText: () => readFile(stateFile, "utf8") };
}
export type RequestFixture = Awaited<ReturnType<typeof requestFixture>>;
