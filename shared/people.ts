import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const serviceStatusSchema = z.enum(["unknown", "active", "inactive", "failed", "activating", "deactivating", "reloading", "not-found"]);
const serviceWarningSchema = z.enum(["reload-needed", "drop-ins", "unexpected-unit", "unit-drift", "unit-unverified"]);
export type ServiceStatus = z.infer<typeof serviceStatusSchema>;
export type ServiceWarning = z.infer<typeof serviceWarningSchema>;

const personSummarySchema = z.object({
  name: z.string(),
  mode: z.enum(["shared", "unix-account", "separate"]),
  port: z.number().int().min(1024).max(65535),
  serviceStatus: serviceStatusSchema,
  serviceWarnings: z.array(serviceWarningSchema).optional(),
});

const peopleSummarySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), people: z.array(personSummarySchema) }),
  z.object({ state: z.literal("unconfigured") }),
  z.object({ state: z.literal("unavailable") }),
]);

export type PeopleSummary = z.infer<typeof peopleSummarySchema>;
export const peopleSummaryRpc = defineRpc({
  name: "users.people.list",
  input: z.strictObject({}),
  output: peopleSummarySchema,
});
