import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const serviceStatusSchema = z.enum(["unknown", "active", "inactive", "failed", "activating", "deactivating", "reloading", "not-found"]);
const serviceWarningSchema = z.enum(["reload-needed", "drop-ins", "unexpected-unit", "unit-drift", "unit-unverified"]);
export type ServiceStatus = z.infer<typeof serviceStatusSchema>;
export type ServiceWarning = z.infer<typeof serviceWarningSchema>;

const personSummarySchema = z.object({
  name: z.string(),
  mode: z.enum(["shared", "unix-account", "separate", "sandboxed"]),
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

const MAX_HOSTNAMES = 16;

/**
 * Present only when an operator key is configured. `command` is what the operator runs on their own machine to sign this
 * exact change; the signature it prints is what the confirm RPC takes.
 */
const signRequestSchema = z.object({
  expires: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  command: z.string(),
});
export type SignChallenge = z.infer<typeof signRequestSchema>;
const hostnamesPreviewSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    /** Opaque configuration revision this preview was built from. */
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    person: z.string(),
    before: z.array(z.string()),
    after: z.array(z.string()),
    /** The terminal command that applies this change only while the configuration is still at `revision`. */
    command: z.string(),
    sign: signRequestSchema.optional(),
    /** Always "none": this RPC cannot apply a change. */
    enforcement: z.literal("none"),
  }),
  z.object({ state: z.literal("unconfigured") }),
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("unknown-person") }),
  z.object({ state: z.literal("invalid"), issues: z.array(z.string()) }),
]);

export type HostnamesPreview = z.infer<typeof hostnamesPreviewSchema>;
/** Read-only: describes what setting a person's hostnames would do. It writes nothing and cannot be confirmed here. */
export const hostnamesPreviewRpc = defineRpc({
  name: "users.people.hostnames.preview",
  input: z.strictObject({
    person: z.string().min(1).max(64),
    hostnames: z.array(z.string().max(253)).max(MAX_HOSTNAMES),
  }),
  output: hostnamesPreviewSchema,
});

const addPersonPreviewSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    name: z.string(),
    /** The port the new person would get. */
    port: z.number().int().min(1024).max(65535),
    hostnames: z.array(z.string()),
    acknowledge: z.boolean(),
    /** Existing shared people who would also gain the shared-history acknowledgement. */
    widened: z.array(z.string()),
    /** The terminal command that applies this change only while the configuration is still at `revision`. */
    command: z.string(),
    sign: signRequestSchema.optional(),
    /** Always "none": this RPC cannot apply a change. */
    enforcement: z.literal("none"),
  }),
  z.object({ state: z.literal("unconfigured") }),
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("invalid"), issues: z.array(z.string()) }),
]);

export type AddPersonPreview = z.infer<typeof addPersonPreviewSchema>;
/** Read-only: describes what adding a shared person would do, including the port. It writes nothing and cannot be confirmed here. */
export const addPersonPreviewRpc = defineRpc({
  name: "users.people.add.preview",
  input: z.strictObject({
    name: z.string().min(1).max(64),
    hostnames: z.array(z.string().max(253)).max(MAX_HOSTNAMES),
    acknowledgeSharedHistory: z.boolean(),
  }),
  output: addPersonPreviewSchema,
});

const refusalReason = z.enum(["no-key", "expired", "bad-signature", "malformed", "stale", "invalid", "unconfigured", "unavailable"]);
const confirmOutputSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("applied"),
    /** The configuration revision after the write. */
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    /** This RPC writes only with a valid operator signature, checked against the key stored in the configuration. */
    enforcement: z.literal("operator-signature"),
  }),
  z.object({ state: z.literal("refused"), reason: refusalReason, issues: z.array(z.string()).optional() }),
]);
export type ConfirmResult = z.infer<typeof confirmOutputSchema>;

const signedFields = {
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  signature: z.string().regex(/^[0-9a-f]{128}$/),
};

/** Applies a hostnames change the operator signed. Refuses without a valid signature; writes nothing on any refusal. */
export const hostnamesConfirmRpc = defineRpc({
  name: "users.people.hostnames.confirm",
  input: z.strictObject({
    person: z.string().min(1).max(64),
    hostnames: z.array(z.string().max(253)).max(MAX_HOSTNAMES),
    ...signedFields,
  }),
  output: confirmOutputSchema,
});

/** Applies adding a shared person that the operator signed. Refuses without a valid signature; writes nothing on any refusal. */
export const addPersonConfirmRpc = defineRpc({
  name: "users.people.add.confirm",
  input: z.strictObject({
    name: z.string().min(1).max(64),
    hostnames: z.array(z.string().max(253)).max(MAX_HOSTNAMES),
    acknowledgeSharedHistory: z.boolean(),
    ...signedFields,
  }),
  output: confirmOutputSchema,
});

const passwordPreviewSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    revision: z.string().regex(/^[0-9a-f]{64}$/),
    person: z.string(),
    /** True while a rotation waits to be kept or rolled back. Then only `keep` and `rollback` apply. */
    hasBackup: z.boolean(),
    /** Present only when an operator key is configured. Only the actions that apply now are offered. */
    sign: z.object({ rotate: signRequestSchema.optional(), rollback: signRequestSchema.optional(), keep: signRequestSchema.optional() }).optional(),
    /** Always "none": this RPC cannot change anything. */
    enforcement: z.literal("none"),
  }),
  z.object({ state: z.literal("unconfigured") }),
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("unknown-person") }),
  /** The person is not a plain shared person, or their password file is missing or not as expected. */
  z.object({ state: z.literal("unsupported") }),
]);
export type PasswordPreview = z.infer<typeof passwordPreviewSchema>;

/** Read-only. Describes which password actions apply to a shared person now. Returns no password, hash or path. */
export const passwordPreviewRpc = defineRpc({
  name: "users.people.password.preview",
  input: z.strictObject({ person: z.string().min(1).max(64) }),
  output: passwordPreviewSchema,
});

const passwordConfirmOutput = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("applied"),
    action: z.enum(["password-rotate", "password-rollback", "password-keep"]),
    hasBackup: z.boolean(),
    /** The new password is in the file on the host. It is never returned. Restart the daemon to load it. */
    enforcement: z.literal("operator-signature"),
  }),
  z.object({ state: z.literal("refused"), reason: refusalReason, issues: z.array(z.string()).optional() }),
]);
export type PasswordConfirmResult = z.infer<typeof passwordConfirmOutput>;

/** Rotate, roll back or keep a shared person's password. Refuses without a valid signature; changes nothing on any refusal. */
export const passwordConfirmRpc = defineRpc({
  name: "users.people.password.confirm",
  input: z.strictObject({
    person: z.string().min(1).max(64),
    action: z.enum(["password-rotate", "password-rollback", "password-keep"]),
    state: z.string().regex(/^[0-9a-f]{64}$/),
    ...signedFields,
  }),
  output: passwordConfirmOutput,
});

const serviceAction = z.enum(["restart", "revoke"]);
const serviceIntent = {
  person: z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/),
  action: serviceAction,
};
const serviceRequest = z.strictObject({
  ...serviceIntent,
  installationId: z.string().regex(/^[0-9a-f]{32}$/),
  generation: z.number().int().nonnegative(),
  revision: signedFields.revision,
  state: z.string().regex(/^[0-9a-f]{64}$/),
  expires: signedFields.expires,
  nonce: signedFields.nonce,
});

export const servicePreviewRpc = defineRpc({
  name: "users.people.service.preview",
  input: z.strictObject(serviceIntent),
  output: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("ready"),
      ...serviceIntent,
      revision: signedFields.revision,
      generation: serviceRequest.shape.generation,
      activeState: z.enum(["active", "inactive", "failed", "activating", "deactivating"]),
      sign: z.object({
        ...signRequestSchema.shape,
        request: serviceRequest,
      }).optional(),
      enforcement: z.literal("none"),
    }),
    z.object({ state: z.literal(["unavailable", "unconfigured", "unknown-person", "busy"]) }),
    z.object({
      state: z.literal("unsupported"),
      reason: z.enum(["not-plain-shared", "unit-unavailable", "unit-unexpected", "unit-changed", "files-unexpected", "not-active"]),
    }),
  ]),
});

export type ServiceRequestPreview = z.infer<typeof servicePreviewRpc.output>;

const serviceConfirmOutput = z.discriminatedUnion("state", [
  z.object({ state: z.literal("queued"), action: serviceAction, enforcement: z.literal("operator-signature") }),
  z.object({ state: z.literal("refused"), reason: refusalReason }),
]);
export type ServiceConfirmResult = z.infer<typeof serviceConfirmOutput>;

export const serviceConfirmRpc = defineRpc({
  name: "users.people.service.confirm",
  input: serviceRequest.extend({ signature: signedFields.signature }),
  output: serviceConfirmOutput,
});

const historyEntrySchema = z.object({
  at: z.string(),
  action: z.enum(["hostnames", "add-shared", "password-rotate", "password-rollback", "password-keep", "restart", "revoke"]),
  person: z.string(),
  outcome: z.enum(["applied", "refused", "queued"]),
  reason: z.enum(["no-key", "expired", "bad-signature", "malformed", "stale", "invalid"]).optional(),
  count: z.number().int().optional(),
});
const historyOutputSchema = z.discriminatedUnion("state", [
  /** `enforcement: "none"`: a log kept by this plugin, which a process running as the same Linux user can edit. */
  z.object({ state: z.literal("ready"), entries: z.array(historyEntrySchema).max(20), enforcement: z.literal("none") }),
  z.object({ state: z.literal("unavailable") }),
]);
export type HistoryList = z.infer<typeof historyOutputSchema>;
export type HistoryItem = z.infer<typeof historyEntrySchema>;

/** Read-only: the most recent signed changes the People screen was asked to make, newest first. Holds no secret. */
export const historyRpc = defineRpc({
  name: "users.people.history.get",
  input: z.strictObject({}),
  output: historyOutputSchema,
});

const personNoticeSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    person: z.string(),
    /** Markdown source, to be shown as plain text. */
    notice: z.string(),
    /** Always "none": the notice describes the configured setup and enforces nothing. */
    enforcement: z.literal("none"),
  }),
  z.object({ state: z.literal("unconfigured") }),
  z.object({ state: z.literal("unavailable") }),
  z.object({ state: z.literal("unknown-person") }),
]);
export type PersonNotice = z.infer<typeof personNoticeSchema>;

/** Read-only: the notice page for one configured person. Takes a person name only, never a path. */
export const personNoticeRpc = defineRpc({
  name: "users.people.notice.get",
  input: z.strictObject({ person: serviceIntent.person }),
  output: personNoticeSchema,
});
