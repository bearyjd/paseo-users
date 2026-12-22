import { useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, copyText } from "@getpaseo/plugin/client/ui";
import { addPersonConfirmRpc, addPersonPreviewRpc, hostnamesConfirmRpc, hostnamesPreviewRpc, passwordConfirmRpc, passwordPreviewRpc, peopleSummaryRpc, historyRpc, personNoticeRpc, serviceConfirmRpc, servicePreviewRpc, type ServiceRequestPreview, type HistoryList, type AddPersonPreview, type ConfirmResult, type PasswordPreview, type SignChallenge, type HostnamesPreview, type PeopleSummary, type PersonNotice, type ServiceStatus, type ServiceWarning } from "../shared/people.js";

const modeLabels = {
  shared: "Shared mode",
  "unix-account": "Unix account",
  separate: "Separate install",
  sandboxed: "Sandboxed",
};

const statusLabels: Record<ServiceStatus, string> = {
  unknown: "Service status unknown",
  active: "Service active",
  inactive: "Service inactive",
  failed: "Service failed",
  activating: "Service starting",
  deactivating: "Service stopping",
  reloading: "Service reloading",
  "not-found": "Service unit not found",
};

const warningLabels: Record<ServiceWarning, string> = {
  "reload-needed": "Systemd reload needed",
  "drop-ins": "Unit overrides present",
  "unexpected-unit": "Unit loaded from a different location",
  "unit-drift": "Installed unit differs from the CLI plan",
  "unit-unverified": "Installed unit could not be compared",
};

type LoadState = PeopleSummary | { state: "loading" | "error" };

export function PeopleSettings() {
  const listPeople = useRpc(peopleSummaryRpc);
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<LoadState>({ state: "loading" });
  const [historyRefresh, setHistoryRefresh] = useState(0);
  const sharedNames = result.state === "ready"
    ? result.people.filter((person) => person.mode === "shared").map((person) => person.name)
    : [];

  useEffect(() => {
    let active = true;
    setResult({ state: "loading" });
    void listPeople({}).then(
      (summary) => { if (active) setResult(summary); },
      () => { if (active) setResult({ state: "error" }); },
    );
    return () => { active = false; };
  }, [listPeople, request]);

  return (
    <SettingsSection title="People" testID="paseo-users-people">
      <SettingsCard>
        {result.state === "loading" && <SettingsRow label="Loading people…" />}
        {result.state === "error" && (
          <SettingsRow label="Couldn’t load people" hint="Check your connection and daemon management permission, then refresh." />
        )}
        {result.state === "unconfigured" && (
          <SettingsRow label="No people configured" hint="Run paseo-users init to create the default configuration, then add a person using the CLI." />
        )}
        {result.state === "unavailable" && (
          <SettingsRow label="Configuration unavailable" hint="Check that the default paseo-users configuration is valid and readable by this daemon." />
        )}
        {result.state === "ready" && result.people.map((person) => (
          <SettingsRow
            key={person.name}
            label={person.name}
            hint={[
              modeLabels[person.mode], `Port ${person.port}`, statusLabels[person.serviceStatus],
              ...(person.serviceWarnings ?? []).map((warning) => warningLabels[warning]),
            ].join(" · ")}
          />
        ))}
      </SettingsCard>
      {result.state === "ready" && result.people.length > 0 && (
        <NoticeSection names={result.people.map((person) => person.name)} />
      )}
      {result.state === "ready" && result.people.length > 0 && (
        <HostnamesPreviewSection names={result.people.map((person) => person.name)} />
      )}
      {result.state === "ready" && <AddPersonPreviewSection />}
      {sharedNames.length > 0 && (
        <>
          <PasswordSection names={sharedNames} />
          <ServiceRequestSection names={sharedNames} onConfirmAttempt={() => setHistoryRefresh((previous) => previous + 1)} />
        </>
      )}
      {result.state === "ready" && result.people.length > sharedNames.length && (
        <SettingsCard>
          <SettingsRow label="Other service modes" hint="Use the terminal to restart or revoke sandboxed people, Unix accounts, and separate installs." />
        </SettingsCard>
      )}
      {result.state === "ready" && <HistorySection reload={request + historyRefresh} />}
      <SettingsCard>
        <SettingsAction
          label="CLI configuration"
          hint="Reload the CLI configuration and check shared services."
          actionLabel="Refresh"
          disabled={result.state === "loading"}
          onPress={() => setRequest((previous) => previous + 1)}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

const actionLabels: Record<string, string> = {
  hostnames: "Hostnames", "add-shared": "Add a shared person", "password-rotate": "Rotate the password",
  "password-rollback": "Roll back the password", "password-keep": "Keep the new password",
  restart: "Restart request", revoke: "Revoke request",
};
const reasonLabels: Record<string, string> = {
  "no-key": "no operator key", expired: "expired", "bad-signature": "bad signature", malformed: "malformed",
  stale: "stale", invalid: "not valid",
};

/** Read-only list of recent signed changes. The log is kept by this plugin; it does not stop a process running as your Linux user from editing it. */
function HistorySection({ reload }: { reload: number }) {
  const getHistory = useRpc(historyRpc);
  const [history, setHistory] = useState<HistoryList | { state: "loading" | "error" }>({ state: "loading" });
  useEffect(() => {
    let active = true;
    void getHistory({}).then(
      (value) => { if (active) setHistory(value); },
      () => { if (active) setHistory({ state: "error" }); },
    );
    return () => { active = false; };
  }, [getHistory, reload]);
  return (
    <SettingsSection title="Recent signed changes" testID="paseo-users-history">
      <SettingsCard>
        {history.state === "loading" && <SettingsRow label="Loading…" />}
        {history.state === "error" && <SettingsRow label="Couldn’t load the history" hint="Check your connection and daemon management permission, then refresh." />}
        {history.state === "unavailable" && <SettingsRow label="History unavailable" hint="The history file in the paseo-users folder is not a plain file the daemon can read." />}
        {history.state === "ready" && history.entries.length === 0 && (
          <SettingsRow label="No signed changes yet" hint="Changes made here with a signature, and refused attempts, appear here. Changes made in a terminal do not." />
        )}
        {history.state === "ready" && history.entries.map((entry, position) => (
          <SettingsRow
            key={`${entry.at}-${entry.action}-${entry.person}-${position}`}
            label={`${actionLabels[entry.action] ?? entry.action} · ${entry.person}`}
            hint={[
              entry.outcome === "applied" ? "Applied" : entry.outcome === "queued" ? "Requested" : `Refused (${reasonLabels[entry.reason ?? ""] ?? "unknown"})${entry.count ? ` ×${entry.count}` : ""}`,
              entry.at.replace("T", " ").replace(/\.\d+Z$/, " UTC"),
            ].join(" · ")}
          />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

const previewIssues: Record<"unconfigured" | "unavailable" | "unknown-person" | "unsupported", string> = {
  unsupported: "Only a shared person with a password file in the usual place can be changed here.",
  unconfigured: "No configuration to preview against.",
  unavailable: "Configuration unavailable.",
  "unknown-person": "That person is not in the configuration.",
};

const refusalText: Record<string, string> = {
  "no-key": "No operator key is set on the host.",
  expired: "The signature request expired. Preview again and sign the new command.",
  "bad-signature": "That signature does not match this change and the operator key.",
  malformed: "That is not a signature. It is 128 lower-case hex characters.",
  stale: "The configuration or target changed since the preview. Preview again.",
  invalid: "The change is not valid.",
  unconfigured: "There is no configuration yet.",
  unavailable: "The configuration could not be read.",
};

/**
 * Shown when an operator key is set: the command to sign the previewed change on the operator's own machine, and a field for
 * the signature it prints. The host applies the change only if the signature verifies against the stored public key.
 */
type ApplyResult = { state: "applied" } | { state: "queued" } | { state: "refused"; reason: string; issues?: string[] };
interface ApplyWording {
  signLabel?: string;
  applyLabel?: string;
  applyHint?: string;
  actionLabel?: string;
  applied?: string;
  queued?: string;
}

function SignedApply({ sign, apply, wording = {} }: { sign: SignChallenge; apply: (signature: string) => Promise<ApplyResult>; wording?: ApplyWording }) {
  const [signature, setSignature] = useState("");
  const [state, setState] = useState<ApplyResult | "loading" | "error" | undefined>();
  const pending = useRef(false);
  const value = signature.trim().toLowerCase();
  const valid = /^[0-9a-f]{128}$/.test(value);
  const submit = () => {
    if (!valid || pending.current) return;
    pending.current = true;
    setState("loading");
    void apply(value)
      .then(setState, () => setState("error"))
      .finally(() => { pending.current = false; });
  };
  if (typeof state === "object" && state.state === "queued") {
    return <SettingsRow label="Requested" hint={wording.queued} />;
  }
  return (
    <>
      <SettingsAction
        label={wording.signLabel ?? "Sign on your own machine"}
        hint={`${sign.command}. Run it where your private key is, never on the Paseo host. It expires in a few minutes.`}
        actionLabel="Copy"
        onPress={() => { void copyText(sign.command); }}
      />
      <SettingsInput
        label="Signature"
        hint="Paste what the command printed."
        placeholder="128 hex characters"
        initialValue={signature}
        disabled={state === "loading"}
        onChangeText={(next) => { if (!pending.current) { setSignature(next); setState(undefined); } }}
      />
      <SettingsAction
        label={wording.applyLabel ?? "Apply signed change"}
        hint={wording.applyHint ?? "Changes the configuration only if the signature is valid. Restart the person's daemon afterwards."}
        actionLabel={wording.actionLabel ?? "Apply"}
        disabled={state === "loading" || !valid}
        onPress={submit}
      />
      {state === "error" && (wording.queued
        ? <SettingsRow label="Couldn’t confirm the request" hint="Check recent signed changes or preview again to see if a request is pending." />
        : <SettingsRow label="Couldn’t apply" hint="Check your connection and daemon management permission, then try again." />)}
      {typeof state === "object" && state.state === "applied" && <SettingsRow label="Applied" hint={wording.applied ?? "The configuration was changed. Nothing else was touched."} />}
      {typeof state === "object" && state.state === "refused" && (
        <SettingsRow label={wording.queued ? "Request refused" : "Not applied"} hint={[refusalText[state.reason] ?? "Refused.", ...(state.issues ?? [])].join(" ")} />
      )}
    </>
  );
}

/** Shows the notice page for one person as plain text. Read-only: it changes nothing and sends nothing to them. */
function NoticeSection({ names }: { names: string[] }) {
  const getNotice = useRpc(personNoticeRpc);
  const [person, setPerson] = useState(names[0] ?? "");
  const [notice, setNotice] = useState<PersonNotice | "loading" | "error" | undefined>();
  const selected = names.includes(person) ? person : names[0] ?? "";
  const latest = useRef(0);
  const run = () => {
    const mine = ++latest.current;
    setNotice("loading");
    void getNotice({ person: selected }).then(
      (result) => { if (mine === latest.current) setNotice(result); },
      () => { if (mine === latest.current) setNotice("error"); },
    );
  };
  return (
    <SettingsSection title="A person's notice" testID="paseo-users-notice">
      <SettingsCard>
        <SettingsSelect label="Person" value={selected} options={names.map((name) => ({ label: name, value: name }))} onValueChange={(value) => { latest.current += 1; setPerson(value); setNotice(undefined); }} />
        <SettingsAction
          label="Show notice"
          hint="The plain-language page about what is theirs and what is shared, built from the current configuration. Showing it changes nothing."
          actionLabel="Show"
          disabled={notice === "loading"}
          onPress={run}
        />
      </SettingsCard>
      {notice === "error" && <SettingsCard><SettingsRow label="Couldn’t load the notice" hint="Check your connection and daemon management permission, then try again." /></SettingsCard>}
      {typeof notice === "object" && notice.state !== "ready" && <SettingsCard><SettingsRow label="No notice" hint={previewIssues[notice.state]} /></SettingsCard>}
      {typeof notice === "object" && notice.state === "ready" && (
        <SettingsCard><SettingsRow label={`Notice for ${notice.person}`} hint={notice.notice} /></SettingsCard>
      )}
    </SettingsSection>
  );
}

/** Previews a hostnames change and shows the terminal command that applies it. Nothing here changes the configuration. */
function HostnamesPreviewSection({ names }: { names: string[] }) {
  const previewHostnames = useRpc(hostnamesPreviewRpc);
  const confirmHostnames = useRpc(hostnamesConfirmRpc);
  const [person, setPerson] = useState(names[0] ?? "");
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<HostnamesPreview | "loading" | "error" | undefined>();
  const selected = names.includes(person) ? person : names[0] ?? "";
  // Each request gets a number and any edit invalidates it, so a late response never replaces a newer screen.
  const latest = useRef(0);
  const clear = () => { latest.current += 1; setPreview(undefined); };

  const run = () => {
    const mine = ++latest.current;
    setPreview("loading");
    const hostnames = text.split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== "");
    previewHostnames({ person: selected, hostnames }).then(
      (result) => { if (mine === latest.current) setPreview(result); },
      () => { if (mine === latest.current) setPreview("error"); },
    );
  };

  return (
    <SettingsSection title="Preview a hostnames change" testID="paseo-users-hostnames-preview">
      <SettingsCard>
        <SettingsSelect
          label="Person"
          value={selected}
          options={names.map((name) => ({ label: name, value: name }))}
          onValueChange={(value) => { setPerson(value); clear(); }}
        />
        <SettingsInput
          label="Hostnames"
          hint="Comma-separated. Leave empty to clear them."
          placeholder="ann.example.test,.proxy.example.test"
          initialValue={text}
          onChangeText={(value) => { setText(value); clear(); }}
        />
        <SettingsAction
          label="Preview"
          hint="Preview changes nothing. Applying needs your signature, or a command run in a terminal."
          actionLabel="Preview"
          disabled={preview === "loading"}
          onPress={run}
        />
      </SettingsCard>
      {preview === "error" && (
        <SettingsCard><SettingsRow label="Couldn’t preview" hint="Check your connection and daemon management permission, then try again." /></SettingsCard>
      )}
      {typeof preview === "object" && preview.state === "invalid" && (
        <SettingsCard>
          {preview.issues.map((issue) => <SettingsRow key={issue} label="Not valid" hint={issue} />)}
        </SettingsCard>
      )}
      {typeof preview === "object" && preview.state in previewIssues && (
        <SettingsCard><SettingsRow label="No preview" hint={previewIssues[preview.state as keyof typeof previewIssues]} /></SettingsCard>
      )}
      {typeof preview === "object" && preview.state === "ready" && (
        <SettingsCard>
          <SettingsRow label="Now" hint={preview.before.length > 0 ? preview.before.join(", ") : "None"} />
          <SettingsRow label="After" hint={preview.after.length > 0 ? preview.after.join(", ") : "None"} />
          <SettingsAction
            label="Run in a terminal"
            hint={`${preview.command}. It is refused if the configuration changes first. Restart the person's daemon afterwards.`}
            actionLabel="Copy"
            onPress={() => { void copyText(preview.command); }}
          />
          {preview.sign && (
            <SignedApply
              key={preview.sign.nonce}
              sign={preview.sign}
              apply={(signature) => confirmHostnames({ person: preview.person, hostnames: preview.after, revision: preview.revision, expires: preview.sign!.expires, nonce: preview.sign!.nonce, signature })}
            />
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

/** Previews adding a shared person and shows the terminal command that does it. Nothing here changes the configuration. */
function AddPersonPreviewSection() {
  const previewAdd = useRpc(addPersonPreviewRpc);
  const confirmAdd = useRpc(addPersonConfirmRpc);
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [acknowledge, setAcknowledge] = useState(false);
  const [preview, setPreview] = useState<AddPersonPreview | "loading" | "error" | undefined>();
  const latest = useRef(0);
  const clear = () => { latest.current += 1; setPreview(undefined); };

  const run = () => {
    const mine = ++latest.current;
    setPreview("loading");
    const hostnames = text.split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => entry !== "");
    previewAdd({ name: name.trim().toLowerCase(), hostnames, acknowledgeSharedHistory: acknowledge }).then(
      (result) => { if (mine === latest.current) setPreview(result); },
      () => { if (mine === latest.current) setPreview("error"); },
    );
  };

  return (
    <SettingsSection title="Preview adding a shared person" testID="paseo-users-add-preview">
      <SettingsCard>
        <SettingsInput
          label="Name"
          hint="Lower-case letters, digits, - and _, starting with a letter."
          placeholder="cy"
          initialValue={name}
          onChangeText={(value) => { setName(value); clear(); }}
        />
        <SettingsInput
          label="Hostnames"
          hint="Optional, comma-separated."
          placeholder="cy.example.test"
          initialValue={text}
          onChangeText={(value) => { setText(value); clear(); }}
        />
        <SettingsSwitch
          label="Accept shared provider history"
          hint="Shared people run as your Linux user and share its provider history and project folders. Turning this on adds the acknowledgement for every shared person."
          value={acknowledge}
          onValueChange={(value) => { setAcknowledge(value); clear(); }}
        />
        <SettingsAction
          label="Preview"
          hint="Preview changes nothing. Applying needs your signature, or a command run in a terminal."
          actionLabel="Preview"
          disabled={preview === "loading" || name.trim() === ""}
          onPress={run}
        />
      </SettingsCard>
      {preview === "error" && (
        <SettingsCard><SettingsRow label="Couldn’t preview" hint="Check your connection and daemon management permission, then try again." /></SettingsCard>
      )}
      {typeof preview === "object" && preview.state === "invalid" && (
        <SettingsCard>
          {preview.issues.map((issue) => <SettingsRow key={issue} label="Not valid" hint={issue} />)}
        </SettingsCard>
      )}
      {typeof preview === "object" && (preview.state === "unconfigured" || preview.state === "unavailable") && (
        <SettingsCard><SettingsRow label="No preview" hint={previewIssues[preview.state]} /></SettingsCard>
      )}
      {typeof preview === "object" && preview.state === "ready" && (
        <SettingsCard>
          <SettingsRow label={`${preview.name} would get port ${preview.port}`} hint={preview.hostnames.length > 0 ? `Hostnames: ${preview.hostnames.join(", ")}` : "No hostnames"} />
          {preview.widened.length > 0 && (
            <SettingsRow label="Also acknowledged" hint={`The shared-history acknowledgement would be added for: ${preview.widened.join(", ")}`} />
          )}
          <SettingsAction
            label="Run in a terminal"
            hint={`${preview.command}. It is refused if the configuration changes first. It changes the configuration only; plan, render and apply are separate steps.`}
            actionLabel="Copy"
            onPress={() => { void copyText(preview.command); }}
          />
          {preview.sign && (
            <SignedApply
              key={preview.sign.nonce}
              sign={preview.sign}
              apply={(signature) => confirmAdd({ name: preview.name, hostnames: preview.hostnames, acknowledgeSharedHistory: preview.acknowledge, revision: preview.revision, expires: preview.sign!.expires, nonce: preview.sign!.nonce, signature })}
            />
          )}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

const passwordWording: Record<"rotate" | "rollback" | "keep", ApplyWording> = {
  rotate: {
    signLabel: "Sign the rotation on your own machine",
    applyLabel: "Rotate the password",
    applyHint: "Writes a new random password to their password file on the host and keeps the old file as a backup. The screen never shows it: read it from the file. The running daemon keeps the old one until you restart it.",
    applied: "A new password is in their password file on the host (the .env file named after them in your people folder). Restart their daemon to load it. Until then the old password still works. Then keep or roll back.",
  },
  rollback: {
    signLabel: "Sign the roll back on your own machine",
    applyLabel: "Roll back",
    applyHint: "Puts the old password file back and removes the new one. Restart their daemon afterwards if it already loaded the new password.",
    applied: "The old password file is back. Restart their daemon if it had loaded the new one.",
  },
  keep: {
    signLabel: "Sign keeping the new password on your own machine",
    applyLabel: "Keep the new password",
    applyHint: "Deletes the backup of the old password. After this you cannot roll back.",
    applied: "The backup was deleted. The new password is the only one.",
  },
};

/** Rotate, keep or roll back a shared person's daemon password. Always signed: without an operator key the screen only previews. */
function PasswordSection({ names }: { names: string[] }) {
  const previewPassword = useRpc(passwordPreviewRpc);
  const confirmPassword = useRpc(passwordConfirmRpc);
  const [person, setPerson] = useState(names[0] ?? "");
  const [preview, setPreview] = useState<PasswordPreview | "loading" | "error" | undefined>();
  const [done, setDone] = useState<string | undefined>();
  const selected = names.includes(person) ? person : names[0] ?? "";
  const latest = useRef(0);
  const clear = () => { latest.current += 1; setPreview(undefined); setDone(undefined); };
  const run = () => {
    const mine = ++latest.current;
    setDone(undefined);
    setPreview("loading");
    previewPassword({ person: selected }).then(
      (result) => { if (mine === latest.current) setPreview(result); },
      () => { if (mine === latest.current) setPreview("error"); },
    );
  };
  const actions = [["rotate", "password-rotate"], ["rollback", "password-rollback"], ["keep", "password-keep"]] as const;

  return (
    <SettingsSection title="Rotate a shared person's password" testID="paseo-users-password">
      <SettingsCard>
        <SettingsSelect label="Person" value={selected} options={names.map((name) => ({ label: name, value: name }))} onValueChange={(value) => { setPerson(value); clear(); }} />
        <SettingsAction
          label="Check"
          hint="Checking changes nothing. Changing the password needs your signature."
          actionLabel="Check"
          disabled={preview === "loading"}
          onPress={run}
        />
      </SettingsCard>
      {done && <SettingsCard><SettingsRow label="Applied" hint={`${done} Press Check to see what you can do next.`} /></SettingsCard>}
      {preview === "error" && <SettingsCard><SettingsRow label="Couldn’t check" hint="Check your connection and daemon management permission, then try again." /></SettingsCard>}
      {typeof preview === "object" && preview.state !== "ready" && (
        <SettingsCard><SettingsRow label="Nothing to change" hint={previewIssues[preview.state]} /></SettingsCard>
      )}
      {typeof preview === "object" && preview.state === "ready" && (
        <SettingsCard>
          <SettingsRow
            label={preview.hasBackup ? "A rotation is waiting" : "No rotation in progress"}
            hint={preview.hasBackup ? "Restart their daemon to load the new password, check it works, then keep it. If it does not work, roll back." : "Rotating keeps a backup of the old password until you keep or roll back."}
          />
          {!preview.sign && <SettingsRow label="No operator key" hint="Set one on the host with `paseo-users operator-key` to change passwords from this screen, or use `paseo-users password` in a terminal." />}
          {actions.map(([key, action]) => {
            const challenge = preview.sign?.[key];
            return challenge ? (
              <SignedApply
                key={challenge.nonce}
                sign={challenge}
                wording={passwordWording[key]}
                apply={(signature) => confirmPassword({ person: preview.person, action, state: stateOf(challenge.command), revision: preview.revision, expires: challenge.expires, nonce: challenge.nonce, signature }).then((result) => {
                  // The signatures on screen are used up. Drop them so a stale form is never offered again.
                  if (result.state === "applied") { latest.current += 1; setPreview(undefined); setDone(passwordWording[key].applied); }
                  return result;
                })}
              />
            ) : null;
          })}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

/** The `--state` word of a sign command the host built. The host validated it as 64 hex characters before issuing it. */
function stateOf(command: string): string {
  const words = command.split(" ");
  return words[words.indexOf("--state") + 1] ?? "";
}


type ServiceRequestAction = Extract<ServiceRequestPreview, { state: "ready" }>["action"];
const serviceActions = [
  { value: "restart", label: "Restart" },
  { value: "revoke", label: "Revoke" },
] as const;

const serviceEffects: Record<ServiceRequestAction, string> = {
  restart: "A restart interrupts the running service and loads its installed settings.",
  revoke: "A revoke stops and disables the service and rotates its password. It keeps the configuration and data.",
};

const serviceTargetIssues: Record<Extract<ServiceRequestPreview, { state: "unsupported" }>["reason"], string> = {
  "not-plain-shared": "Use the terminal for this person’s service mode.",
  "unit-unavailable": "The shared service unit could not be read.",
  "unit-unexpected": "Check the installed unit, overrides, and reload status in the terminal.",
  "unit-changed": "The installed unit file could not be verified.",
  "files-unexpected": "Check the credential files and finish any pending password recovery in the terminal.",
  "not-active": "A restart request is available only while the service is active.",
};

function ServiceRequestSection({ names, onConfirmAttempt }: { names: string[]; onConfirmAttempt: () => void }) {
  const previewService = useRpc(servicePreviewRpc);
  const confirmService = useRpc(serviceConfirmRpc);
  const [person, setPerson] = useState(names[0] ?? "");
  const [action, setAction] = useState<ServiceRequestAction>("restart");
  const [preview, setPreview] = useState<ServiceRequestPreview | "loading" | "error">();
  const latest = useRef(0);
  const selected = names.includes(person) ? person : names[0] ?? "";
  const clear = () => { latest.current += 1; setPreview(undefined); };
  const runPreview = () => {
    const request = ++latest.current;
    setPreview("loading");
    void previewService({ person: selected, action }).then(
      (result) => { if (request === latest.current) setPreview(result); },
      () => { if (request === latest.current) setPreview("error"); },
    );
  };
  const ready = typeof preview === "object" && preview.state === "ready" && preview.person === selected && preview.action === action
    ? preview : undefined;
  const sign = ready?.sign;
  return (
    <SettingsSection title="Request a restart or revoke" testID="paseo-users-service-request">
      <SettingsCard>
        <SettingsSelect label="Shared person" value={selected} options={names.map((name) => ({ label: name, value: name }))} onValueChange={(name) => { setPerson(name); clear(); }} />
        <SettingsSelect label="Action" value={action} options={serviceActions} onValueChange={(value) => { setAction(value); clear(); }} />
        <SettingsAction
          label="Review service request"
          hint="A signed request goes into the queue. Service changes require terminal action."
          actionLabel="Preview"
          disabled={preview === "loading"}
          onPress={runPreview}
        />
        {preview === "error" && <SettingsRow label="Couldn’t preview" hint="Check your connection and daemon management permission, then try again." />}
        {typeof preview === "object" && preview.state !== "ready" && (
          <SettingsRow label="Preview unavailable" hint={preview.state === "unsupported" ? serviceTargetIssues[preview.reason]
            : preview.state === "busy" ? "A request is already pending for this person."
            : previewIssues[preview.state]} />
        )}
      </SettingsCard>
      {ready && (
        <SettingsCard>
          <SettingsRow label={`${actionLabels[ready.action]} · ${ready.person}`} hint={`${statusLabels[ready.activeState]}. ${serviceEffects[ready.action]}`} />
          {ready.action === "revoke" && <SettingsRow label="Pending restart" hint="Queuing a revoke replaces any queued restart for this person." />}
          {sign ? (
            <SignedApply
              key={sign.nonce}
              sign={sign}
              wording={{
                applyLabel: "Queue the signed request",
                applyHint: "Records your approval. Review and carry out any service change in the terminal.",
                actionLabel: "Queue request",
                queued: `In your terminal on the host, review the request with paseo-users service-request list. See paseo-users help for the execution command.`,
              }}
              apply={(signature) => confirmService({ ...sign.request, signature }).finally(onConfirmAttempt)}
            />
          ) : <SettingsRow label="No operator key" hint="Set the public key on the host with `paseo-users operator-key` to queue signed requests." />}
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
