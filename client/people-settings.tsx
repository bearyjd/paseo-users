import { useEffect, useRef, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, copyText } from "@getpaseo/plugin/client/ui";
import { addPersonPreviewRpc, hostnamesPreviewRpc, peopleSummaryRpc, type AddPersonPreview, type HostnamesPreview, type PeopleSummary, type ServiceStatus, type ServiceWarning } from "../shared/people.js";

const modeLabels = {
  shared: "Shared mode",
  "unix-account": "Unix account",
  separate: "Separate install",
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
        <HostnamesPreviewSection names={result.people.map((person) => person.name)} />
      )}
      {result.state === "ready" && <AddPersonPreviewSection />}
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

const previewIssues: Record<"unconfigured" | "unavailable" | "unknown-person", string> = {
  unconfigured: "No configuration to preview against.",
  unavailable: "Configuration unavailable.",
  "unknown-person": "That person is not in the configuration.",
};

/** Previews a hostnames change and shows the terminal command that applies it. Nothing here changes the configuration. */
function HostnamesPreviewSection({ names }: { names: string[] }) {
  const previewHostnames = useRpc(hostnamesPreviewRpc);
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
          hint="This screen changes nothing. It shows a command to run in a terminal."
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
        </SettingsCard>
      )}
    </SettingsSection>
  );
}

/** Previews adding a shared person and shows the terminal command that does it. Nothing here changes the configuration. */
function AddPersonPreviewSection() {
  const previewAdd = useRpc(addPersonPreviewRpc);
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
          hint="This screen changes nothing. It shows a command to run in a terminal."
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
        </SettingsCard>
      )}
    </SettingsSection>
  );
}
