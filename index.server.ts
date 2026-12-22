import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { querySystemctl } from "./server/people/service-diagnostics.js";
import { readPeopleSummary } from "./server/people/summary.js";
import { readAddPersonPreview } from "./server/people/add-preview.js";
import { readHostnamesPreview } from "./server/people/hostnames-preview.js";
import { runConfirm } from "./server/people/confirm-rpc.js";
import { readPasswordPreview, runPasswordConfirm } from "./server/people/password-preview.js";
import { addPersonConfirmRpc, addPersonPreviewRpc, hostnamesConfirmRpc, hostnamesPreviewRpc, passwordConfirmRpc, passwordPreviewRpc, peopleSummaryRpc, historyRpc, personNoticeRpc, servicePreviewRpc, serviceConfirmRpc } from "./shared/people.js";
import { readServicePreview } from "./server/people/service-preview.js";
import { runServiceConfirm } from "./server/people/service-confirm.js";
import { readPersonNotice } from "./server/people/notice-preview.js";
import { readHistory } from "./server/people/history.js";
import { readStatus } from "./server/status.js";
import { statusRpc } from "./shared/status.js";

/**
 * Pre-release entry. Plugin RPC handlers receive no caller identity (PluginHandlerContext is `{ paseo }`), and any
 * session holding daemon.manage can invoke them. Service preview can initialize replay state. Confirmation RPCs apply a
 * change or queue a service request solely with a valid signature from the operator's key, which is
 * kept off this host and stored here only as a public key. With no key configured they refuse everything. The identity
 * kernel in server/kernel is wired in once the daemon can tell the plugin who is calling.
 */
export default function contribute(server: PluginServerContext) {
  server.handle(statusRpc, () => readStatus());
  let pending: ReturnType<typeof readPeopleSummary> | undefined;
  server.handle(peopleSummaryRpc, () => pending ??= readPeopleSummary({
    home: process.env.HOME ?? homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
  }, process.platform === "linux" ? querySystemctl : undefined).finally(() => { pending = undefined; }));
  server.handle(hostnamesPreviewRpc, (input) => readHostnamesPreview({
    home: process.env.HOME ?? homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
  }, input));
  server.handle(addPersonPreviewRpc, (input) => readAddPersonPreview({
    home: process.env.HOME ?? homedir(),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
  }, input));
  const env = () => ({ home: process.env.HOME ?? homedir(), xdgConfigHome: process.env.XDG_CONFIG_HOME });
  server.handle(hostnamesConfirmRpc, (input) => runConfirm(env(), {
    revision: input.revision, expires: input.expires, nonce: input.nonce,
    change: { action: "hostnames", person: input.person, hostnames: input.hostnames },
  }, input.signature));
  server.handle(addPersonConfirmRpc, (input) => runConfirm(env(), {
    revision: input.revision, expires: input.expires, nonce: input.nonce,
    change: { action: "add-shared", name: input.name, hostnames: input.hostnames, acknowledge: input.acknowledgeSharedHistory },
  }, input.signature));
  server.handle(personNoticeRpc, (input) => readPersonNotice(env(), input));
  server.handle(passwordPreviewRpc, (input) => readPasswordPreview(env(), input));
  server.handle(passwordConfirmRpc, (input) => runPasswordConfirm(env(), {
    revision: input.revision, expires: input.expires, nonce: input.nonce,
    change: { action: input.action, person: input.person, state: input.state },
  }, input.signature));
  const serviceRequestsAvailable = () => process.platform === "linux" && (process.getuid?.() ?? 0) > 0;
  server.handle(servicePreviewRpc, (input) => serviceRequestsAvailable()
    ? readServicePreview(env(), input, { query: querySystemctl })
    : { state: "unavailable" } as const);
  server.handle(serviceConfirmRpc, ({ signature, ...request }) => serviceRequestsAvailable()
    ? runServiceConfirm(env(), request, signature, { query: querySystemctl })
    : { state: "refused", reason: "unavailable" } as const);
  server.handle(historyRpc, async () => {
    const read = await readHistory(env());
    return read.state === "ready" ? { state: "ready" as const, entries: read.entries, enforcement: "none" as const } : read;
  });
  return () => {};
}
