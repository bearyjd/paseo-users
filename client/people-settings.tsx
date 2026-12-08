import { useEffect, useState } from "react";
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { peopleSummaryRpc, type PeopleSummary, type ServiceStatus, type ServiceWarning } from "../shared/people.js";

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
