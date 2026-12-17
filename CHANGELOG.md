# Changelog

## 1.3.0 — 2026-12-17

- **One home.** The deploy folder is now decided by the shared do-it path resolver, vendored byte-identical at `plugins/deploy-it/skills/deploy-it/scripts/lib/do-it-paths.mjs` (resolver 1.3.0; golden vectors and sha256 pins under `tests/`). The rule is per folder: while `.do-it/deploy/` holds nothing and `.deploy-it/` exists, deploy-it reads and writes `.deploy-it/` (adapter, profile, `last-run.json`, first-run setup), with a one-line notice on stderr. Once `.do-it/deploy/` holds an entry it is the only folder used; an empty one does not flip a project. This replaces the 1.2.0 read-only legacy fallback, which split a project across two folders.
- **Locks.** A `router.lock` in `.do-it/deploy/` or `.deploy-it/` holds the deploy.
- **Project anchor.** `DO_IT_PROJECT_DIR` anchors only when the working directory is outside git or in the same repository; a different repository under the working directory keeps its own deploy folder. `--adapter` still overrides.
- Tests: grep gate (no non-legacy write path names `.deploy-it`), legacy-only, new-only, both, empty new folder, locks in either place, non-git parent project directory.

## 1.2.0 — 2026-12-17

- **First-run setup.** With no adapter (or on `--reconfigure`), the skill runs a setup instead of deploying. It discovers deploy evidence in the repo, asks only the gaps in one batched interview, writes the adapter and a profile, and dry-runs the verify commands. Nothing deploys during setup. With no human available (unattended do-it), the run stops as `NEEDS_HUMAN`.
- **New home.** Per-project files move to `.do-it/deploy/`: `adapter.json`, `profile.md`, `last-run.json` and `router.lock`. The folder is `$DO_IT_HOME/deploy` when `DO_IT_HOME` is set. A legacy `.deploy-it/adapter.json` is still read, with a one-line migration notice on stderr; deploy-it never writes to `.deploy-it/`. `--adapter` still overrides.
- **`profile.md` is an OKF v0.3 concept.** It has `type: "Deploy Profile"`, `title`, `description`, `tags`, `generated {by, at}` and `sources [{id, resource}]`, and footnote citations keyed to source ids. It also has `x-deploy-it-inputs [{path, sha256}]` for staleness.
- **New CLI subcommands** (still zero dependencies):
  - `status` returns setup, run, fix-adapter or reconfigure-suggested, plus which inputs changed.
  - `discover [--json]` is a deterministic, read-only scan with `file:line` evidence. It reads credential names only and never opens `.env`.
  - `init --from SETUP.json [--force]` writes the adapter and profile, stamps the frontmatter, and refuses secret-looking values and non-NAME `needs`.
  - `run --verify-only` runs only each leg's `verify`. It never runs `command` or `rollback`, and writes no `last-run.json` and no it-result.
- **Behavior change.** `run` and `validate` with no adapter now exit 2 (needs the setup interview) instead of 1.
- **Do-it stage, no adapter.** When `DO_IT_HOME` is set or `--result` is given, `run` writes a needs_human it-result with `pending_human: ["deploy-it setup interview required"]`.
- **`init --verified-by <actor>`** stamps an OKF `verified: {by, at}` event. The skill passes it only when the user explicitly confirms the profile and gives a handle.
- **Commit `adapter.json` and `profile.md`.** `router.lock` and `last-run.json` stay untracked.
- The example adapter's lock moves to `.do-it/deploy/router.lock`.
- **Shared deploy-home lock.** `<deploy home>/router.lock` is always honored, and a relative `.do-it/deploy/...` lock resolves into the deploy home, so linked worktrees share one lock.
- **Never opens real secret files.** Discovery and the staleness hashes skip real `.env*` files (example env files are still read) and key, tfstate and tfvars files. Secret-looking text echoed from scripts or CI lines is redacted.

## 1.1.0 — 2026-12-17

- Public release.
- Generic example adapter (`web-app-adapter.example.json`: canary, image, rollout legs) replaces the private-project example; target-agnostic wording throughout.
- Marketing README with flow diagram (`assets/deploy-it-flow.svg`), plugin README, DevOtts marketplace install.
- SessionStart menu-visibility hook: with do-it installed, the `/deploy-it` menu entry hides and the skill runs as `/do-it:deploy`. Tests ported.

## 0.1.0

- Initial release: adapter schema `deploy-it-adapter/1`, LEG protocol, result states and exit codes, router lock first, canary-first validation, adversarial re-read verify, M1 failure cascade with reverse-order compensation, `--after-rollback` recovery by re-verify, `it-result/1` output under `DO_IT_HOME` resolution.
