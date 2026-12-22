Paseo Users is a pre-release project for people who want to share one machine running Paseo without sharing everything in it. The plugin reports status, lists the people configured through the command line tool, applies signed configuration and password changes, and queues signed restart and revoke requests. It enforces no access between people.

## The problem

Paseo has one owner. Everyone who holds the daemon password is that owner, with every permission. There are no accounts, so one person can see another's projects and sessions, open files in any directory the daemon can read, and change the daemon's settings.

## How this project approaches it

**One daemon per person (usable now, outside the plugin).** A separate command line tool, `paseo-users`, in the same repository plans one Paseo daemon for each person on one Linux host. Each daemon has its own data folder, port and password, and each person adds their own daemon as a host in the Paseo app. No changes to Paseo are needed.

**One daemon with accounts (not usable yet).** The repository holds code for accounts, login sessions, roles, project sharing and an audit log. Paseo gives plugins no caller identity and checks no resource ownership, so this needs changes to Paseo itself.

## What the installed plugin does

Open People from Settings → Plugins → Paseo Users to see the people configured through the CLI. The status call reports the plugin version and missing Paseo capabilities. On Linux it can show shared user-service state and warnings, including differences between the installed unit and the CLI plan.

Set an operator public key to apply signed hostname, add-person and password changes. Sign on your own machine and paste the signature into People. Rotating a shared person's password writes a new credential into their owner-only password file and keeps a backup until you keep the new password or roll back. Restart separately to load the new credential.

For plain shared people, you can also preview and queue signed restart and revoke requests. **Requested** in history means your approval is in the queue. Run the matching command in your terminal as your normal Linux user to execute and verify it. A process running as your Linux user can edit the CLI configuration and local records.

Not in a release yet: People can also show one person's notice as plain text. It only reads the CLI configuration, and it has not been rendered in a Paseo app.

See the [People guide](docs/17-signed-changes-guide.md) and [terminal workflow](docs/19-signed-restart-revoke.md#terminal-workflow). The command line tool is built separately from the repository.

Also not in a release yet, in the command line tool: `doctor` checks your Paseo version, `check-url` tests a person's public hostname, `init --from-render` keeps passwords when you adopt an older setup, and `acknowledge-shared-history` repairs an older configuration. See [docs/13](docs/13-cli.md). For a person with their own Linux account, `password` now keeps the old password until you keep the new one or roll back. You run it as root in your terminal, and it has not been checked on a real host or with a real daemon. See [docs/20](docs/20-separate-password-rotation.md).

## Shared mode or separate mode

With the command line tool you choose a mode for each person.

| | Shared mode | Separate mode |
| --- | --- | --- |
| Runs as | Your Linux user | Their own Linux user |
| Projects, sessions and password in Paseo | Own | Own |
| Their agents can read your files | Yes | No, if your file permissions deny it |
| Past conversations saved by provider tools | Visible to each other | Private |
| LLM logins | Yours, shared | Their own for each provider |
| Setup | Mostly without root | Needs root, creates an account and installs software |
| Tried on a real host | Limited | With test accounts only |

Shared mode also has a sandboxed option: the person runs as your Linux user, but the rest of your home is hidden from their agents. It needs root, shares the network, shares no provider login, and was tried once on one host. See [docs/15](docs/15-workspaces.md#level-3-the-sandbox).

## What is protected and what is not

Tested on throwaway daemons: one person's daemon password does not open another person's daemon, and each daemon keeps its own project list.

Shared mode keeps people out of each other's way. It is not a security boundary. Every daemon and agent runs as your Linux user, so an agent can read another daemon's password file, your keys and your provider logins. Use it only for people you would trust with your Linux account.

Separate mode relies on Linux file permissions between accounts. The plan lists checks for you to run. They are not run for you. It does not protect against root, kernel bugs or network access between daemons on the same host.

In both modes, daemon passwords are stored in plain text in files only their daemon's user can read, and encrypting the network connection is up to you. Removing a person cannot undo what they or their agents already read.

The account code is covered by unit tests. On an unpublished patched Paseo, administrators sign in as separate users. Developer accounts are refused because Paseo cannot yet limit what each one sees.

## Roadmap

Planned, with no dates (the full roadmap is in the repository README):

1. Verify what is left on a real host: OpenCode login, a proxy sign-in after a reboot, migration of data in real use, signed restart and revoke from the screen on a real person's service, password rotation for a person with their own Linux account, and the other unreleased work above.
2. Configuration changes from the screen need a signed, preview-bound request (built); stronger operator identity needs support in Paseo. Steps that need root stay in a terminal.
3. One daemon with accounts: sign-in and account screens, then per-user limits on projects, sessions, terminals and files in Paseo itself. Developer accounts depend on this.
4. Later: running each workspace in its own account or container, and single sign-on or passkeys.

## Setup

- Paseo 0.17.4 up to, but not including, 0.23. Plugin loading was checked on 0.17.4, 0.18.2, 0.19.1, 0.20.2, 0.20.3, 0.21.1, 0.22.0, 0.22.1 and 0.22.3 (the last with the pinned SDK 0.19.1).
- Node.js 22 or later. Paseo 0.19 itself needs 22.16 or later.
- Status and People listing need no plugin settings. Signed changes need an operator public key and the host's `flock` tool. Signed service requests also use Linux systemd and the CLI.
- Tested on Linux only. The command line tool needs systemd and is built from a clone of the repository (see `docs/13-cli.md`).

## Data and permissions

- The plugin reads the default CLI configuration. For shared services it runs a bounded user-systemd query for selected properties and can compare the installed unit with the CLI plan. Service requests also check unit and credential-file metadata. They do not read service logs, environment values or credential contents. The plugin makes no network calls and sends no data to agents or providers. In the unreleased command line tool, `check-url` sends one request without credentials to the hostname you check, and `doctor` runs your Paseo binary with `--version`.
- Signed confirmations can update the CLI configuration, change a shared person's password file and backup, or queue a service request. A service preview may initialize a random installation ID. The owner-only `request-state.json` beside the configuration holds replay counters and the signed fields of queued requests. A claim advances the counter and removes the signature before the terminal acts.
- The plugin keeps up to 200 entries in owner-only `history.jsonl` beside the configuration. Each entry records the action, person, time and outcome. History holds no signature or password. A process with your Linux user permissions can edit it.
- Plugin calls need the daemon's management permission. Confirmation also needs a valid operator signature.
- Like every Paseo plugin, it runs as trusted code without a sandbox.
- The command line tool's setup and planning commands do not change the host. Applying a provisioning, migration, revocation or password plan, or executing a queued restart or revoke, requires two explicit confirmation flags. Provisioning and migration can create accounts and system services. For separate mode they download exact versions of the Paseo CLI and selected provider CLIs from npm. You choose the Paseo version. The tool verifies the provider packages against the recorded digests before installing them.
- The account code, if loaded into a patched Paseo, stores accounts and an audit log in the daemon's plugin data folder. Passwords are stored as scrypt hashes and session tokens as hashes.
