Paseo Users is a pre-release project for people who want to share one machine running Paseo without sharing everything in it. The plugin reports status, lists the people configured through the command line tool, and can apply two configuration changes you sign. It enforces no access between people.

## The problem

Paseo has one owner. Everyone who holds the daemon password is that owner, with every permission. There are no accounts, so one person can see another's projects and sessions, open files in any directory the daemon can read, and change the daemon's settings.

## How this project approaches it

**One daemon per person (usable now, outside the plugin).** A separate command line tool, `paseo-users`, in the same repository plans one Paseo daemon for each person on one Linux host. Each daemon has its own data folder, port and password, and each person adds their own daemon as a host in the Paseo app. No changes to Paseo are needed.

**One daemon with accounts (not usable yet).** The repository holds code for accounts, login sessions, roles, project sharing and an audit log. Paseo gives plugins no caller identity and checks no resource ownership, so this needs changes to Paseo itself.

## What the installed plugin does

Its status and list calls are read-only and report the plugin version, missing Paseo capabilities and the people configured with the command line tool. Open People from Settings → Plugins → Paseo Users to view your default CLI configuration and refresh it after changes. The same screen can preview a hostnames change or the addition of a shared person and show a command to run in a terminal, and can check a shared person's password file. A preview changes nothing. If you set an operator key, the screen can also apply the change when you paste a signature made with your private key on your own machine. The same goes for rotating a shared person's daemon password, then keeping it or rolling back: the host writes a new random password into that person's 0600 password file, keeps the old file as a backup, shows the password nowhere and does not restart the daemon. Without a key it cannot apply anything. This stops someone who only holds a daemon password. It does not stop an agent running as your Linux user, which can edit the configuration file. On Linux, shared people can show their user service state, systemd warnings and differences between their installed unit file and the CLI plan. Other account modes show unknown. Installing it does not build or run the command line tool.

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

1. Verify separate mode across a reboot, provider logins, native app connections and migration with existing data.
2. Configuration changes from the screen need a signed, preview-bound request (built); stronger operator identity needs support in Paseo. Steps that need root stay in a terminal.
3. One daemon with accounts: sign-in and account screens, then per-user limits on projects, sessions, terminals and files in Paseo itself. Developer accounts depend on this.
4. Later: running each workspace in its own account or container, and single sign-on or passkeys.

## Setup

- Paseo 0.17.4 up to, but not including, 0.23. Plugin loading was checked on 0.17.4, 0.18.2, 0.19.1, 0.20.2, 0.20.3, 0.21.1, 0.22.0 and 0.22.1.
- Node.js 22 or later. Paseo 0.19 itself needs 22.16 or later.
- The plugin needs no settings, accounts, tokens or external tools.
- Tested on Linux only. The command line tool needs systemd and is built from a clone of the repository (see `docs/13-cli.md`).

## Data and permissions

- The People call reads the default command line tool configuration and queries selected systemd properties for shared services in the daemon's own Linux user manager. It compares the installed unit at the CLI's expected location with the unit the CLI would install. The call returns names, modes, configured ports, service states and short warning labels. It requests no service environment or logs. The plugin makes no network calls and sends nothing to agents or providers. Its writes are the default command line tool configuration file and, for password rotation, a shared person's own password file and its backup in the CLI's home folder. Both happen only when a change carries a valid signature from your operator key (stored in the configuration file as a public key). The generated password is never returned or logged. The plugin also keeps a short log of those requests, `history.jsonl` (mode 0600, at most 200 entries) beside the configuration file: what was asked, for whom, and whether it was applied or refused. It holds no signature, password or file content, and the People screen shows it read-only. A process running as your Linux user can edit it, so it is a record for you, not tamper-proof.
- Calling any plugin RPC needs the daemon's management permission. Applying a change also needs the signature.
- Like every Paseo plugin, it runs as trusted code without a sandbox.
- The command line tool's setup and planning commands do not change the host. Applying a provisioning, migration, revocation or password plan requires two explicit confirmation flags. Provisioning and migration can create accounts and system services. For separate mode they download exact versions of the Paseo CLI and selected provider CLIs from npm. You choose the Paseo version. The tool verifies the provider packages against the recorded digests before installing them.
- The account code, if loaded into a patched Paseo, stores accounts and an audit log in the daemon's plugin data folder. Passwords are stored as scrypt hashes and session tokens as hashes.
