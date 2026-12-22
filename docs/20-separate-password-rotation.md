# 20. Password rotation for people with their own Linux account

You rotate the daemon password of a separate person from the terminal, keep the old one as a backup, then keep the new
password or roll back. There is no RPC and no People screen action for this: the files belong to another account, so every
step needs root, and root steps stay in the terminal.

It applies to everyone with `isolation: "unix-account"`, with or without `install: "separate"`. Both use the same password
file. Shared and sandboxed people are unchanged ([17](17-signed-changes-guide.md), [13](13-cli.md#passwords)).

Checked on a real host with a real daemon and a throwaway account on 2026-12-22 ([result](#real-host-2026-12-22)). It has not
been used on an account in real use.

## Use it

```bash
paseo-users password cy                  # as you: stage a random password (or --stdin); read the steps it prints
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
- **Before the first `apply`** there is nothing to rotate. Run only the first command: `apply cy` installs that password.

## Where things are

| File | What | Who owns it |
| --- | --- | --- |
| `<account home>/.paseo-daemon.env` | The password the daemon reads at start | the account, 0600 |
| `<account home>/.paseo-daemon.env.bak` | The old password, only while a rotation waits | the account, 0600 |
| `<state dir>/render/secrets/<name>.password` and `<name>.env` | Your staged copy: the last password you staged | you, 0600 |

## Which password a command uses

There is one staged copy, in `render/secrets/` (or in `secrets/` under the `--out` you gave). `password <name>`,
`password <name> --stdin` and `render --rotate <name>` replace it. It says what you staged last, not what is installed.

| Command | Password it uses |
| --- | --- |
| `password <name> --apply` | the staged copy |
| `apply <name>` (first setup, or an account you deleted and set up again) | the staged copy. It refuses while the account home exists |
| `render` | keeps the staged copy; makes a new password only if there is none |
| `init --from-render <dir>` | copies the staged copy from `<dir>/secrets/`. It does not look at the host |

After you keep a rotation, the staged copy is the password in use. **After a rollback it is not:** it still holds the
password you rolled back, and `render`, `init --from-render` and a new first setup would carry that one on. The old password is
then only in the account's file. Stage and rotate again to make them match, or stage the old password with `--stdin` if you know
it (no `--apply` needed). The same mismatch exists between staging and `--apply`, and after an interrupted rotation.

The steps of a rotation are not in `apply.sh`, which describes the host plan. `password <name>` prints them, and `--apply`
refuses if the config changed since that render. The install step is the same one as in the host plan. Do not run that
`secret-env` step by hand: it makes no backup.

`remove <name>` deletes the staged copy for the default config. So does `init --force` for anyone who is gone or is a different
person in the new config.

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
following a link, that holds a password: at least one line, and every line is `PASEO_PASSWORD=` with a value that is not
empty, not only spaces, and has no quotes or backslashes. The account's own `grep` tests this and prints nothing.

The content matters because Paseo treats an empty password as "no password" and lets anyone who can reach the daemon in as
owner ([01](01-current-paseo-auth-architecture.md#2-connection-admission)). An empty or damaged file is never accepted, backed up or put back.

Why a hard link: creating one is atomic and fails if the name exists, so the backup is never half written and never
replaces one you have not confirmed. It keeps the owner and mode, and the password is not copied. It also marks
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

**Unusable** needs you to look. `password <name> --apply` does not repair a missing, loose or damaged file: it refuses. Log in as the account (`sudo -iu <acct>`), never as root, and check `.paseo-daemon.env` and
`.paseo-daemon.env.bak`.

**Never create an empty password file.** With a missing file the unit does not start. With an empty one it starts without a
password.

- The mode is loose: `chmod 600` the file.
- The password file is good but the backup is not: delete the backup.
- The password file is missing, empty or damaged, and the backup is good: `--rollback` puts the backup back.
- The password file is missing, empty or damaged, and there is no good backup: delete a bad backup, then run this as the
  account. It writes a random password that nobody sees, and never leaves a file without one in place:

```bash
(
  set -eu
  p=$(od -An -N24 -tx1 /dev/urandom | tr -d ' \n')
  [ "${#p}" -eq 48 ]
  f=$(mktemp ~/.paseo-daemon.env.XXXXXX)
  printf 'PASEO_PASSWORD=%s\n' "$p" > "$f"
  mv -fT -- "$f" ~/.paseo-daemon.env
)
```

Then rotate and `--keep`. A rollback at that point puts the random password back: nobody can sign in until you rotate again,
but the daemon still has a password.

## Limits

- The account can read, change or delete its own password file and backup. This protects the host and you from mistakes and
  planted links. It does not protect the password from that account ([04](04-threat-model.md), T31).
- The old password sits in the account home in plaintext until you keep or roll back, and it stays valid until you restart
  the daemon.
- Extra lines in the password file (other variables, comments, blank lines) are refused, as in the shared rotation. Move them
  to `.paseo-provider.env` first.
- `revoke` ends by deleting a waiting backup, so a rollback cannot undo it.
- The configuration lock stops two runs that use the same config. Runs with different config files rely on the hard link
  refusing an existing name.

## Verification

- **Unit tests** (`test/ctl/separate-password-rotation.test.ts`): the plan steps, every state transition, a run killed at each
  command of rotate, keep and rollback, planted links and directories, files without a usable password, the repair command
  above, which password `apply`, `render` and `init --from-render` use, no password in output, plans or arguments, and shared people unchanged. The commands really run, as the test user and without `runuser`.
- **Disposable container** (2026-12-22, rootless Podman, Debian 12, Node.js 22, no network, synthetic account): the built CLI
  ran as root with real `runuser`. Rotate, a refused second rotate, rollback, rotate and keep worked, with the backup 0600 and
  owned by the account. After `SIGKILL` during the install, `--status` reported the interruption, and rollback removed the
  partial file and left the old password. Links from both file names to a root-only file were refused and that file was
  unchanged.
  A second run, with the content check: an empty password file was refused, the repair above worked in a login shell, an
  emptied backup was not put back, and an emptied password file stopped keep and not rollback.
  A third run (same day, Node.js 22 image), after staging moved back into `render/`: a passphrase chosen before the first
  `apply` was the one `apply cy` installed. That `apply` stopped later, at the npm install, because there was no network. Then
  rotate, a refused second rotate, rollback, rotate, keep and `render` left the passwords where the table above says, and a
  planted backup link and a backup owned by root were refused. The first two runs were not repeated in full.
  The container had no systemd and no Paseo.
- **Real host**: see below.
- **Not verified:** an account in real use, a person with `isolation: "unix-account"` but without `install: "separate"`, and a
  rotation killed partway on a real host (the check recreated the files that leaves).
  That Paseo treats an empty value as "no password" was read from its source, not run.

### Real host, 2026-12-22

The 0.9.0 CLI ran on a real host (systemd 259, Paseo 0.22.3) with one throwaway separate person, a loopback port and a
synthetic password. Each sign-in was an authenticated HTTP request to the daemon. All checks passed:

- `apply` installed the account and its Paseo. The password chosen before that first `apply` signed in, and a request without
  a password got 401.
- After a rotation the backup was 0600, owned by the account, with one link. The old password still worked until the restart.
  A second rotation was refused, and `--status` reported the waiting one.
- The printed restart command restarted the daemon. The new password signed in and the old one got 401.
- After `--rollback` and a restart, the old password signed in and the rolled-back one got 401.
- After another rotation, `--keep` deleted the backup. After a restart the new password signed in, the old one got 401, and a
  late rollback was refused.
- With the files of an interrupted run recreated by hand, `--status` reported the interruption, `--rollback` cleared it and the
  password in use still signed in.
- `revoke --apply` while a rotation waited stopped the daemon and left no backup. The account and its home were then deleted.
