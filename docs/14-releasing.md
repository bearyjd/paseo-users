# 14 — Releasing and listing

How to cut a release and list the plugin in the Paseo plugin registry. The first submission was approved in
[registry review #4591](https://github.com/getpaseo/plugins/pull/4591), and the
[public listing](https://paseo.sh/plugins/bearyjd/users) first published `v0.2.1`. It
pinned [`v0.9.0`](https://github.com/getpaseo/plugins/blob/main/plugins/bearyjd/users.json) after
[review #6850](https://github.com/getpaseo/plugins/pull/6850) (2026-12-23). Earlier reviews: #4591, #4696, #5463 (which
approved v0.4.0 before a 0.21 daemon refused it), #5536 and #5583 (v0.5.2). Check the pin in that file for the current version. Update the listing by submitting a new `ref:` after every
release: a Git listing does not move by itself.
See the [publishing guide](https://paseo.sh/docs/plugins/publishing.md) and
[registry review policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md) for the current process.

## Pre-release status

On stock Paseo the plugin enforces nothing and `users.status.get` reports `enforcement: "none"`. Do not
describe it as secure multi-tenancy. `OVERVIEW.md` says the same, and the registry shows that file to users.

## What the reviewer checks

- The pinned commit has a valid manifest and the entry files. Reviewers read the code and do not run it.
- The security review covers the whole source, including `tools/ctl`: subprocesses, file writes and software downloads.
  The overview has to explain downloads, and they need explicit user confirmation (`apply` needs two flags).
- The People RPC runs a bounded `systemctl --user show` for configured shared services. It requests selected
  unit properties and returns status and warning labels. It also reads the expected shared service unit file
  for comparison, with link and size checks. The service preview can initialize replay state, and signed confirmation can update the queue and history. Terminal consumption runs user-systemd restart or the shared revoke plan after explicit consent. Include these subprocesses and files in the registry review.
- No lockfile concern: the plugin has no `dependencies` and no manifest `build`. Paseo provides `zod`.
- The People screen needs a current English screenshot with sample accounts for its registry listing. The listing images were refreshed on 2026-12-18 from the Paseo 0.20.2 web app with synthetic people: `assets/people-settings.png` (the first image is the card thumbnail), `password-rotation.png` and `people-phone.png`. The v0.8.0 candidate adds `assets/service-request.png` from the English Paseo 0.22.1 web app. `assets/icon.png` is the listing icon. `banner.png` is for the README, and `social-preview.png` is for GitHub's social preview, which you upload by hand in the repository settings. The app still shows a plain letter for a directory-installed plugin; the icon is used by the registry and plugin store (not verified in the app).
- No written rule rejects a plugin that enforces nothing. The stated expectation is approval for "useful, legitimate
  plugins", so a reviewer may still question it.

## Cut a release

1. **Reconcile the docs with the release.** Do this for every release, before the version bump. Compare the
   candidate with the previous tag and, for each user-visible change, make sure each of these says the same thing:
   `CHANGELOG.md`; `OVERVIEW.md` (the registry shows it: data, permissions, writes, roadmap); the `README.md`
   (features, quick start, screenshots, badge range, roadmap); the guides ([17](17-signed-changes-guide.md),
   [18](18-troubleshooting.md), [13](13-cli.md) for commands, [11](11-daemon-per-person-runbook.md)); the
   [capability matrix](02-sdk-capability-matrix.md) and [threat model](04-threat-model.md) when a blocker closes or a
   capability changes; the [roadmap](07-roadmap.md); and [16](16-admin-ui-plan.md). Search for stale words
   (`planned`, `not yet`, `prepared`, `unreleased`, old version numbers) and fix every hit. Refresh screenshots if a
   screen changed. State what is verified and where; mark the rest unverified.
2. Compare the release candidate with the previous tag. Move the entries for changes included in the
   candidate from `[Unreleased]` in `CHANGELOG.md` under a dated `## [x.y.z]` heading. Keep pending PRs and
   roadmap items out of released sections.
3. Set the version in **both** `package.json` and `PLUGIN_VERSION` in `server/status.ts`. They are not linked.
4. Update `requirements.paseo` in `paseo-plugin.json` if the supported Paseo range changed. A new Paseo minor is
   excluded by the upper bound until you probe it and raise the bound.
5. Run `npm run check` and the disposable-daemon verification in [the test plan](10-testing-and-acceptance.md).
   Run `npm pack --dry-run --ignore-scripts` and confirm the package includes `OVERVIEW.md`, `paseo-plugin.json`
   and every screenshot named in the manifest.
6. Merge to `main` through a pull request.
7. Tag the merge commit on `main`: `git tag -a vX.Y.Z -m "paseo-users X.Y.Z"` then `git push origin vX.Y.Z`.
   Tag after the merge. A tag on a branch commit can point at a commit a squash merge removes.
8. Create a GitHub release from the tag. Use the complete changelog section as the release notes, including
   the pre-release warning.

## List in the registry

1. The GitHub repository must be public.
2. `OVERVIEW.md` sits beside `paseo-plugin.json` at the tagged commit. No install commands (`paseo plugin add`,
   `npm install`, `npm i`; the validator rejects them), no em dashes, no marketing.
3. `paseo-plugin.json` has a one-sentence `description`.
4. Open <https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml>. The form has two fields: **Source**
   (`https://github.com/bearyjd/paseo-users` followed by `ref: vX.Y.Z` on a new line) and **Categories**
   (`Daemon management`). Use `Paseo Users` as the issue title.
5. Answer review comments. Git listings do not update by themselves: resubmit for a later version.

`package.json` keeps `"private": true`. The Git route does not need it removed. Publishing to npm would also need
`npm pkg delete private`, a name you own on npm, and an `npm-shrinkwrap.json` if runtime dependencies are added.
