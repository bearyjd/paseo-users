# 07 — Project roadmap

The current priority is one daemon per person on a Linux host. Shared and separate modes use the same CLI.
A separate, experimental track adds individual sign-in to one daemon through changes to Paseo core.
The [capability matrix](02-sdk-capability-matrix.md) and [threat model](04-threat-model.md) define the
security boundaries for each approach.

## Available now

- **Stock Paseo plugin.** The registry publishes v0.3.0. Settings → Plugins → Paseo Users shows the people
  in the default CLI configuration, their mode and configured port. Refresh reads that configuration again.
  Service status is unknown and `users.status.get` reports `enforcement: "none"`.
- **One daemon per person.** The CLI plans and applies shared or separate daemons and supports migration
  from shared to separate. People in shared mode use the same Linux account and provider logins. Separate
  mode uses a different Linux account, installs and provider logins. The default plan keeps host changes
  behind explicit flags. The [runbook](11-daemon-per-person-runbook.md) and
  [separate-install verification](12-separate-installs-plan.md#6-verification) distinguish prior host
  trials from current code verified in tests.
- **Experimental single-daemon sign-in.** The kernel implements accounts, sessions, roles and authorization
  decisions. The local `feat/users-admission` core branch demonstrated administrator sign-in and revocation
  on a disposable daemon. Developer admission needs R3 and R7, and the app connection flow still needs
  sign-in and temporary-password setup. This is independent of the People settings screen.

## Next for the CLI and People screen

1. **Finish security hardening.** Provisioning and migration safeguards, credential and session transitions,
   and password-work bounds are on `main` and unreleased. Audit retention is implemented in
   [PR #35](https://github.com/bearyjd/paseo-users/pull/35). Provider install pinning and integrity
   verification are planned. Separate installs currently pin Paseo itself and resolve provider CLIs at install time.
2. **Verify provisioning on a disposable Linux host.** Exercise the current CLI end to end with systemd,
   including reboot, Codex and OpenCode login and an agent turn, native app connections, revocation, and
   migration with representative existing data. Prior trials used throwaway accounts and Claude.
3. **Add read-only diagnostics.** Show verified service status and drift for shared people without exposing
   environment values or file contents. Report unknown when the daemon cannot verify a service. See the
   [People screen plan](16-admin-ui-plan.md).
4. **Prepare the first configuration write.** Give the CLI and plugin one cross-process configuration lock.
   Bind each preview to the configuration revision and reject stale confirmations. Enable writes only once
   the backend can establish that the caller is the authenticated operator and distinguish that operator from
   same-UID agents. Keep service restarts separately confirmed and privileged work in the terminal.

## Later for one daemon with individual accounts

1. **Sign-in and account administration.** Add the app connection flow, temporary-password setup and account
   screens. Keep the provider in the daemon as the sole account-store writer. Profiles RPCs need a verified caller.
2. **Resource scoping.** Implement [R3–R7](05-core-extension-requirements.md) for projects, agents, terminals,
   files, notifications and per-agent MCP credentials. Verify admission, per-device revocation and direct
   access across supported transports before admitting developers.
3. **Execution isolation.** Run workspaces under separate Unix accounts or containers. Bind credential references
   to those workspaces. An agent running as the daemon UID can still reach daemon-owned data and credentials.
4. **Identity providers.** Explore OIDC, passkeys and device pairing tied to an individual account.

The [acceptance criteria](10-testing-and-acceptance.md) define what must be verified before calling the shared-daemon
mode secure multi-tenancy. This roadmap records intent. Core or production changes need separate approval.
