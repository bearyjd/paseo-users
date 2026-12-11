import { homedir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { querySystemctl } from "./server/people/service-diagnostics.js";
import { readPeopleSummary } from "./server/people/summary.js";
import { readAddPersonPreview } from "./server/people/add-preview.js";
import { readHostnamesPreview } from "./server/people/hostnames-preview.js";
import { addPersonPreviewRpc, hostnamesPreviewRpc, peopleSummaryRpc } from "./shared/people.js";
import { readStatus } from "./server/status.js";
import { statusRpc } from "./shared/status.js";

/**
 * Pre-release entry. The registered RPCs are read-only because plugin RPC
 * handlers receive no caller identity (PluginHandlerContext is `{ paseo }`), and any session
 * holding daemon.manage can invoke them, so an account-management RPC here would be an
 * operator-only door dressed up as an admin API. The identity kernel in server/kernel is wired in
 * once the daemon can tell the plugin who is calling.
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
  return () => {};
}
