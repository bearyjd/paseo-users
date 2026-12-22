# 20. Password rotation for people with their own Linux account

You rotate the daemon password of a separate person from the terminal, keep the old one as a backup, then keep the new
password or roll back. There is no RPC and no People screen action for this: the files belong to another account, so every
step needs root, and root steps stay in the terminal.

It applies to everyone with `isolation: "unix-account"`, with or without `install: "separate"`. Both use the same password
file. Shared and sandboxed people are unchanged ([17](17-signed-changes-guide.md), [13](13-cli.md#passwords)).

**Not yet run on a real host with a real daemon. That check is required before this is released** (see
[Verification](#verification)).

## Use it

```bash
paseo-users password cy                  # as you: stage a random password (or --stdin); read apply.sh in the directory it prints
# as root: the install command it prints (password cy --apply ... --config ... --out ...)
# as root: the restart it prints (systemctl --machine=<acct>@.host --user restart paseo-cy.service)
# check that the new password works, then as root one of:
paseo-users password cy --keep     --apply --yes --i-understand-this-changes-the-host --config <file>
paseo-users password cy --rollback --apply --yes --i-understand-this-changes-the-host --config <file>
```

- `--keep` and `--rollback` without `--apply` only show the plan.
- `--status` (as root, read-only) says whether a rotation is waiting or was interrupted.
- The tool never restarts the daemon. After a rollback, restart it again if you had restarted it since the rotation.
- Restarting interrupts the agents that run in that daemon.
- Stage a new password only after you keep or roll back. Staging again replaces your readable copy of the one that is waiting.

## Where things are

| File | What | Who owns it |
| --- | --- | --- |
| `<account home>/.paseo-daemon.env` | The password the daemon reads at start | the account, 0600 |
| `<account home>/.paseo-daemon.env.bak` | The old password, only while a rotation waits | the account, 0600 |
| `<state dir>/password-<name>/` | The rendered plan, `apply.sh` and the staged password in `secrets/` | you, 0700 |

The staging directory is separate from `render/`, because the plan in it is the rotation and not the host plan. After a
rotation the current password is in `password-<name>/secrets/`, and `render/secrets/` still holds the one from the first
setup. `remove <name>` deletes both copies for the default config.

## Steps

Each command runs as the account through the same `runuser ... env -i` wrapper as the other account steps. The plan and its
order are in `tools/ctl/password-rotation.ts`.

| Action | Steps |
| --- | --- |
| rotate | check the password file; hard-link it to the backup name; install the staged file (the normal `secret-env` step: bytes on stdin, private temporary file, rename); restart note |
| keep | check both files; delete partly written files; delete the backup |
| roll back | check the backup; delete partly written files; rename the backup over the password file; restart note |
| roll back after an interruption | check that both names are still one file; delete partly written files; delete the backup |

"Check" means a regular file, mode 0600, owned by the account, with the expected number of hard links, looked at without
following a link.

Why a hard link: creating one is atomic and fails if the name exists, so the backup is never half written and never
replaces one you have not confirmed. It keeps the owner and mode, and no process has to read the password. It also marks
an interruption: until the new file is renamed into place, both names are the same file.

## States

The state is read from the account's files, as the account, each time. Nothing else records it.

| State | How it is recognised | Rotate | Keep | Roll back |
| --- | --- | --- | --- | --- |
| idle | no backup, password file passes the check | yes | refused | refused |
| waiting | backup is a file of its own | refused | yes | yes |
| interrupted | backup and password file are the same file | refused | refused, the new password was never installed | clears the backup; the old password was never replaced |
| unusable | anything else | refused | refused | refused |

A run that is killed leaves idle, waiting or interrupted. A killed keep or rollback either finished or can be run again.
A killed install can leave a `.paseo-users-<uuid>` file with the new password in the account home. Keep and roll back
delete files with that exact name shape.

**Unusable** needs you to look. Log in as the account (`sudo -iu <acct>`), never as root, and check `.paseo-daemon.env` and
`.paseo-daemon.env.bak`. If the password file is missing, create an empty one with
`install -m 0600 /dev/null ~/.paseo-daemon.env`. If the mode is loose, `chmod 600` it. Then rotate.

## Limits

- The account can read, change or delete its own password file and backup. This protects the host and you from mistakes and
  planted links. It does not protect the password from that account ([04](04-threat-model.md), T31).
- The old password sits in the account home in plaintext until you keep or roll back, and it stays valid until you restart
  the daemon.
- A rotation replaces the whole file. Extra lines that someone added to it are only in the backup.
- `revoke` ends by deleting a waiting backup, so a rollback cannot undo it.
- The configuration lock stops two runs that use the same config. Runs with different config files rely on the hard link
  refusing an existing name.

## Verification

- **Unit tests** (`test/ctl/separate-password-rotation.test.ts`): the plan steps, every state transition, a run killed at each
  command of rotate, keep and rollback, planted links and directories, no password in output, plans or arguments, and shared
  people unchanged. The commands really run, as the test user and without `runuser`.
- **Disposable container** (2026-12-22, rootless Podman, Debian 12, Node.js 22, no network, synthetic account): the built CLI
  ran as root with real `runuser`. Rotate, a refused second rotate, rollback, rotate and keep worked, with the backup 0600 and
  owned by the account. After `SIGKILL` during the install, `--status` reported the interruption, and rollback removed the
  partial file and left the old password. Links from both file names to a root-only file were refused and that file was
  unchanged.
- **Not verified:** a real host, a real daemon, the printed restart command after a rotation, and signing in with the new
  password and, after a rollback, the old one. The container had no systemd and no Paseo.
