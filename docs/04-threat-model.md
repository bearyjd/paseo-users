# 04 — Threat model

## Assets

1. Operator authority over the host (daemon uid, `PASEO_HOME`, `local-credential`, daemon password hash).
2. Each user's source code, session history, terminals and credentials.
3. The account store (`users.json`: password hashes, token hashes) and audit log.
4. Availability of the daemon and of each user's access.

## Actors

| Actor | Capability assumed |
| --- | --- |
| Remote attacker on the tailnet / LAN | Can reach the daemon port; no credentials. |
| Stolen device or session token | Holds one user's valid login token. |
| Malicious or curious **developer** (a household member) | Valid developer login; may craft RPCs directly, edit profiles, run agents. |
| Prompt-injected / compromised **agent** | Code running as whatever uid the agent runs under, with that workspace's env. |
| Malicious **plugin** | Runs as the daemon uid with owner admission. Out of scope: installing plugins is an operator trust decision. |
| Operator (administrator) | Trusted; mistakes are in scope. |

## Trust boundaries today vs. required

```text
 client ──▶ [daemon admission] ──▶ [per-message permission gate] ──▶ [resource handlers] ──▶ host (daemon uid)
              one shared secret       daemon-wide, 9 permissions      NO ownership checks      NO uid separation
```

paseo-users adds identity and authorization **above** these; it cannot move the boundaries marked NO. Those
need core work (`05`) and OS isolation (`03` §5). Until then the honest statement is: *accounts exist, nothing is enforced.*

## Threats and mitigations (STRIDE-style)

| ID | Threat | Mitigation in the kernel | Residual / depends on |
| --- | --- | --- | --- |
| T1 | **Bypass the login by connecting straight to the daemon** | None possible in a plugin. | **Blocker** → R1. Interim: daemon bound to loopback/unix socket behind an authenticating gateway, or topology B. |
| T2 | Developer calls admin RPCs directly (account mgmt, plugin install, config) | Kernel checks `Principal` permissions on every mutating method; plugin mgmt requires `daemon.manage`, mapped to administrators only. | Kernel API is not network-exposed yet (by design). |
| T3 | Developer reads/drives another user's sessions, terminals, files | Kernel decisions (`authorizeAgentSession`, project levels) are tested. | **Blocker** → R3/R4: daemon handlers don't call them yet. Same-uid agents can bypass regardless (T9). |
| T4 | Privilege escalation via roles, invitations, resets, delegation | No self role change; actor can't assign/administer beyond own permissions; last-admin guard; reset can't target a more privileged account. The experimental provider restricts temporary credentials to password setup and sign-out, and revokes all setup sessions on completion. | Custom roles added later must be reviewed against the delegation rule. |
| T5 | Profile or preference edit grants more authority | `evaluateProfileRequest` intersection; profiles hold no authority. | Profiles plugin must call it server-side. |
| T6 | Credential stuffing / brute force | Equal-work failures, per-account + per-address throttle, 12-char minimum, scrypt 2^17. | In-memory locks reset on restart; an attacker with network reach can delay a victim up to the lock cap (≤15 min). Prefer tailnet-only exposure. |
| T7 | Username enumeration | One error; dummy hash verification; timing equalized by work. | Invitation redemption reports "username unavailable" (conflict) to an invitee only. |
| T8 | Token theft | 256-bit tokens, only hashes stored, idle+absolute expiry, per-device revoke, revoke-all on password change. | Bearer tokens are bearer tokens: rely on TLS/tailnet; no token binding yet. |
| T9 | **Agent running as the daemon uid reads operator secrets, `users.json`, other users' workspaces; or forges ownership** | None in app code. | **Not achievable in-process** → Unix accounts / rootless containers / VMs per workspace (`03` §5). The CLI's sandboxed people (T27) hide the operator's home from that person's agents, one way only. |
| T10 | Cross-agent control through `/mcp/agents` | None. | **Blocker** → R6. |
| T11 | Store tampering/corruption | Zod validation on load, atomic writes, 0600/0700, corrupt or future-versioned file refuses to start (never silently reset), pre-migration backup + rollback. | A same-uid attacker can edit the file (T9). |
| T12 | Replay of bootstrap token / first-run takeover | Single-use token in a 0600 file; consumed on success; refuses after initialization; constant-time compare. | Anyone who can read the daemon home can already own the daemon. |
| T13 | DoS via concurrent hashing | The hasher defaults to 2 active scrypt jobs and 16 waiting jobs. The experimental HTTP adapter returns `503 auth_busy` at capacity. Covered by `test/password.test.ts` and `test/admission.test.ts`. | Requests can still consume resources before hashing. Raise `maxConcurrent` only with memory headroom (≈128 MiB per job at default scrypt settings). |
| T14 | Information disclosure via errors/audit | Audit holds ids and reasons only; tests assert no password/token/hash content. | Review any new audit field. |
| T15 | Revocation lag | Login rechecks the credential before committing. Password changes, resets, role changes, disable and deletion invalidate sessions in the same transaction and notify live-session subscribers after commit. | Daemon must close live sockets (R1); cached `Principal` objects are the caller's responsibility. |
| T16 | Downgrade/rollback abuse | Newer-schema stores refused; migrations transactional with backup restore. | Operator running an old build must restore the backup deliberately. |
| T17 | Malicious plugin | Out of scope (operator trust). | Plugins are unsandboxed; document. |
| T19 | **Shared LLM provider tokens readable by any agent** (owner decision to share accounts) | Provider access is an explicit allowance; usage attributed via session ownership and audit. | Tokens are not per-user secrets. Contain with rootless containers mounting only provider token dirs read-only; a hostile developer can still exfiltrate them. Household trust only. |
| T18 | Relay/pairing links as credentials | n/a here. | A pairing link is the shared daemon password; in topology A it must stop granting owner (R1). |
| T20 | **Privileged provisioning follows account-controlled paths** | The CLI installs account-owned staged files under the destination UID during apply, revoke and password rotation. Both account modes create subdirectories as that account. Initial account creation requires an absent home under an existing, root-controlled directory chain. `test/ctl/separate-review-fixes.test.ts` covers the execution and stdin boundary. [Disposable Ubuntu with systemd](12-separate-installs-plan.md#current-cli-with-systemd-in-disposable-ubuntu) verified provisioning, migration and revoke. | Migration opens the source directory by handle and copies data under the operator and target UIDs. It retains the stopped source for verification. An agent running as the operator can still modify files the operator owns during the copy. Migration of real-use data remains unverified. |
| T21 | Disk and memory growth from audit history | File audit caps history at 4 MiB on writes and reads only the bounded tail. Compaction keeps the newest records and replaces the file atomically (`test/store.test.ts`). | Sustained event volume shortens the history available on disk. The kernel data directory requires a single writer process. |
| T22 | A direct provider package changes between plan review and separate-account apply | Provisioning and migration record the exact npm tarball and SHA-512 digest in the reviewed plan. The destination account downloads, verifies and installs the same local file in a scrubbed environment. Apply refuses stale plans and digest mismatches (`test/ctl/separate-cli.test.ts`, `test/ctl/provider-install.test.ts`). | This check covers direct provider tarballs. npm resolves dependencies at install time and packages can run lifecycle scripts as the account. A process already running as the destination UID shares its file access. |
| T23 | People diagnostics disclose service data or run unbounded commands | The list RPC takes no inputs. It queries only selected properties of configured shared units in the daemon's user manager, with a timeout and output limit. Concurrent refreshes share one query. Unit comparison reads only a bounded, singly linked regular file at the expected location without following symlinks. The response contains status and warning labels. | Daemon managers can view the configured names, ports, modes and status. Other Linux accounts remain unknown. |
| T24 | Concurrent configuration edits lose an update | CLI writers hold an advisory lock on the containing directory from read through atomic replacement and staged-password cleanup. Overlap and recovery after writer exit are covered in `test/ctl/users-cli.test.ts`. | Direct edits and older CLI builds do not participate. People writes still need revision checks and authenticated operator access. |
| T25 | A preview RPC hands the operator a command to paste, or a stale or forged preview is committed | Inputs are strict and bounded (`users.people.hostnames.preview`, `users.people.add.preview`; no paths, ports or free text). A returned command is built only from a person name that matches `PERSON_NAME`, hostnames that passed config validation (lower-case labels, dots and hyphens) and a hex revision, so no shell syntax can appear; `test/ctl/preview-command-safety.test.ts` feeds hostile input. The RPCs write nothing and say `enforcement: "none"`. When the stored config does not validate on its own they return only `unavailable`, never its issues, which can carry paths and other people's details (`test/ctl/review-findings.test.ts`). The CLI refuses `--expect-revision` under the configuration lock when the file changed (`test/ctl/hostnames-commit.test.ts`, `test/ctl/add-person-preview.test.ts`). | Any holder of `daemon.manage` (daemon password, pairing link, same-UID agent) can call a preview and read names, ports, hostnames and the revision. A same-UID agent can edit the config directly anyway (`docs/16`, section 4). The operator has to read the command before running it. The revision is the file hash, so it cannot tell who changed the file. |
| T26 | **A caller with only a daemon credential changes the configuration through the People screen** | Writes need an Ed25519 signature from an operator key held off the host. The config stores only the public key; `operator-key` sets it and no RPC can. The signed message is rebuilt from validated values and bound to the config revision, an expiry (300 s) and a nonce; it is verified inside the configuration lock against the key from the same read, so a replay, a stale preview or a changed change is refused. Without a key the confirm RPCs refuse (`no-key`). Success reports `enforcement: "operator-signature"`. Covered by `test/ctl/signed-confirm.test.ts` and `test/ctl/operator-key-cli.test.ts`. | A same-UID agent can edit the 0600 config, including `operatorKey`, so this does not contain it. A private key kept on the host is readable by that agent and can be forged. The operator has to read what `sign` shows before typing yes. Not verified on a real host or phone. |
| T27 | **A same-user person's agents read the operator's files, or leave their own daemon to do it** | Sandboxed people (`add --sandboxed`) run from a root-installed system unit: home hidden, no supplementary groups, own process list, control sockets hidden, read-only filesystem apart from their folders, password file owned by root. Config refuses the usual key and login paths as read-only mounts (`test/ctl/sandbox.test.ts`). Probed once on one host ([15](15-workspaces.md#what-was-checked)). | Shared network: unauthenticated local services are reachable. Files outside `/home` stay readable. Unsandboxed same-user daemons can still read the sandboxed person's files. Same uid and kernel: not a boundary against kernel bugs. Listed read-only paths are readable. |

The CLI applies validated staged inputs from memory or a private snapshot (`tools/ctl/apply.ts`). The generated script lists privileged steps for review and runs only
the user phase, which still reads the staging directory directly. Migration reads the old password through held directory handles, validates the file, and sends the bytes to the target account. A disposable Debian container verified credential-only transfer and refusal of an overly permissive source. GNU tar streams account data without recursively changing ownership as root. The operator must keep the old daemon disabled while verifying the destination.

## Non-goals (stated so nobody assumes them)

- Not a defence against a local root user or a compromised operator.
- Not a sandbox, container manager, or VM manager.
- Not multi-tenant isolation for hostile tenants. Household / small-team trust only, until `05` and `03` §5 are met and tested.
- No end-to-end encryption beyond what Paseo's relay and Tailscale already provide.
