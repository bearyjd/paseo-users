import { resolve } from "node:path";
import type { ServiceConfirmResult } from "../../shared/people.js";
import { recordHistory } from "./history.js";
import { readSafeConfig, storedConfigValidates } from "./safe-config.js";
import type { ServicePreviewOptions } from "./service-preview.js";
import { queueServiceRequest } from "./service-queue.js";
import type { ServiceRequest } from "./service-request.js";
import { targetReader } from "./service-target.js";
import { ConfirmRefused } from "./signed-confirm.js";
import { defaultConfigPath, type HostEnv } from "./store.js";

/** Verify and queue a request. Only the terminal can act on it. */
export async function runServiceConfirm(
  env: HostEnv,
  request: ServiceRequest,
  signature: string,
  { query, statUnit, now = () => Math.floor(Date.now() / 1000) }: Omit<ServicePreviewOptions, "nonce">,
): Promise<ServiceConfirmResult> {
  const read = await readSafeConfig(env);
  if (read.state !== "ready") return { state: "refused", reason: read.state };
  if (!storedConfigValidates(read.snapshot)) return { state: "refused", reason: "unavailable" };
  const path = resolve(defaultConfigPath(env));
  const { action, person } = request;
  try {
    await queueServiceRequest(path, request, signature, now, (name, generation, config) =>
      targetReader(config, action, query, statUnit)(name, generation));
  } catch (error) {
    if (!(error instanceof ConfirmRefused)) return { state: "refused", reason: "unavailable" };
    await recordHistory(path, { action, person, outcome: "refused", reason: error.code }, now() * 1000);
    return { state: "refused", reason: error.code };
  }
  await recordHistory(path, { action, person, outcome: "queued" }, now() * 1000);
  return { state: "queued", action, enforcement: "operator-signature" };
}
