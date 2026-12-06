import type { PluginClientContext } from "@getpaseo/plugin/client";
import { PeopleSettings } from "./client/people-settings.js";

export default function contribute(client: PluginClientContext) {
  return client.addSettingsScreen({
    id: "people",
    title: "People",
    icon: "Settings",
    Component: PeopleSettings,
  });
}
