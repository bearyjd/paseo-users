import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const personSummarySchema = z.object({
  name: z.string(),
  mode: z.enum(["shared", "unix-account", "separate"]),
  port: z.number().int().min(1024).max(65535),
  serviceStatus: z.literal("unknown"),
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
