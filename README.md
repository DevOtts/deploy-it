<div align="center">

<h1>/deploy-it</h1>

<h3>
  <strong>Deploy as ordered, verified, reversible legs</strong>
</h3>

<p>
  plan-it plans. build-it builds. review-it verifies. <strong>deploy-it ships.</strong><br>
  The deploy is data, not prose: you declare the legs, it runs them, proves them and undoes them.
</p>

<img src="assets/deploy-it-flow.svg" alt="deploy-it: ordered legs, each verified by a fresh re-read, with a reverse-order rollback cascade on failure" width="100%">

<p>
  <a href="#installation"><img src="https://img.shields.io/badge/Quick%20Start-Install-blue?style=for-the-badge" alt="Quick Start"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge" alt="License: MIT"></a>
</p>

<p>
  <a href="#installation">Install</a>
  &nbsp;·&nbsp;
  <a href="#why">Why</a>
  &nbsp;·&nbsp;
  <a href="#first-run">First run</a>
  &nbsp;·&nbsp;
  <a href="#how-it-works">How it works</a>
  &nbsp;·&nbsp;
  <a href="#adapter-reference">Adapter reference</a>
  &nbsp;·&nbsp;
  <a href="#whats-bundled">What's bundled</a>
  &nbsp;·&nbsp;
  <a href="CHANGELOG.md">Changelog</a>
</p>

</div>

## Why

Most deploys fail in the gaps between steps, not inside one step:

1. A script **reports success while the target runs something else.** A green exit code is a claim, not a proof.
2. A deploy **half-lands.** Step two fails, step one stays live, and nobody knows which state production is in.
3. Two sessions **deploy at once** and trample each other.
4. A missing credential gets **improvised around** instead of handed to a human.

deploy-it removes each of those by construction. The legs live in a per-project adapter (`.do-it/deploy/adapter.json`), so the core knows nothing about your stack. A router lock stops parallel deploys. The lowest-risk leg (the canary) always runs first. Every claimed digest is **re-read in a fresh process** before it counts. A failure rolls back what already passed, in reverse order. A missing credential becomes `NEEDS_HUMAN`, never a guess. The honest result is written as a file the next stage can read.

## Installation

```bash
# 1. Add the DevOtts marketplace (once, shared with the rest of the family)
/plugin marketplace add DevOtts/do-it

# 2. Install
/plugin install deploy-it@devotts
```

Or install straight from this repo's own marketplace:

```bash
/plugin marketplace add DevOtts/deploy-it
/plugin install deploy-it@devotts-deploy-it
```

> **Slash menu.** When the [do-it](https://github.com/DevOtts/do-it) conductor is installed and enabled, deploy-it runs as the deploy stage (`/do-it:deploy`) and hides its own `/deploy-it` menu entry; Claude can still call the skill. Standalone installs are unaffected and keep the command. A SessionStart hook does this on the installed copy only; set `IT_COMPANION_MENU=show` or `hide` to override.

Then run `/deploy-it` in your project. The first time, it sets itself up (below); after that it deploys.

## First run

Every project deploys differently, so deploy-it does not ship a template. The first time it runs in a project, it **interviews** you and saves a deploy profile. Later runs reuse that profile and ask nothing.

1. **It reads your repo first.** It looks at package scripts, Dockerfile and compose, Vercel, Netlify, Fly, Railway and similar configs, k8s, helm and terraform folders, Makefile targets, CI workflows, `ops/` and `scripts/` deploy scripts, and any deploy skill your project already has. Each finding comes with the `file:line` it came from.
2. **It asks only what the code can't tell it, in one batch.** It proposes an answer for each item, so you confirm or correct them in a single reply:
   - which target is the canary (the lowest risk),
   - how to prove each leg is live (a URL with the expected content, a health endpoint, or a CLI status),
   - the rollback for each leg,
   - the credentials each leg needs, **by name only**,
   - production approval rules,
   - a lock path, if you coordinate parallel deploys.
3. **It saves two files in `.do-it/deploy/`.**
   - `adapter.json` holds the legs.
   - `profile.md` explains each leg and why, cites the repo files it came from, and is written as an [OKF](https://okf.md) concept.

   **Commit `adapter.json` and `profile.md`.** They are project config. `router.lock` and `last-run.json` in the same folder stay untracked.
4. **It dry-runs only the checks.** Each leg's verify command runs, so you see what "live" will mean. Then it asks you to confirm.

**Nothing is deployed during setup.** No credentials are asked for, printed or stored. When the deploy inputs it read change later (a new Dockerfile, an edited CI workflow), it tells you and suggests `/deploy-it --reconfigure`. Projects with an older `.deploy-it/adapter.json` keep working: it is read, never written, and you get a one-line hint to move it.

Profile sources are written as `/path`, which OKF resolves from the bundle root (here, the repo root). If `DO_IT_HOME` points outside the repo, those paths are not followable.

Prefer to drive the runner yourself?

```bash
S=plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs
node $S status                 # setup | run | reconfigure-suggested
node $S discover               # what the repo says about deploying, with file:line evidence
node $S init --from setup.json # write adapter.json + profile.md (add --verified-by human:<handle> once you confirm)
node $S run --verify-only      # run only the verify commands; deploys nothing
node $S run --result           # deploy
```

## Where files go

Everything deploy-it keeps for a project lives in one folder: `.do-it/deploy/` (`adapter.json`, `profile.md`, `last-run.json`, `router.lock`), or `$DO_IT_HOME/deploy` when `DO_IT_HOME` is set. In a linked worktree it is the main checkout's folder. Projects not yet migrated keep their old `.deploy-it/` until `do-it migrate`: while `.do-it/deploy/` holds nothing, deploy-it reads and writes `.deploy-it/` and prints a one-line notice. A lock in either folder holds the deploy. `--adapter <path>` overrides the adapter and keeps `last-run.json` next to it.

## How it works

```
/deploy-it
   │
   ├─ SETUP      first run only: discover, one batched interview, profile, verify-only dry run
   ├─ VALIDATE   adapter schema, canary is the lowest-risk leg
   ├─ LOCK       router lock held? every leg is HELD, nothing runs (exit 3)
   ├─ RUN legs   canary first, then each declared leg, in order
   │    └─ VERIFY   fresh process re-reads the target; claimed sha256 must match
   ├─ CASCADE    a later leg fails: roll back passed legs in reverse order
   ▼
  RESULT — one LEG line per leg, plus an it-result/1 file for do-it
```

- **Router lock first.** If another session holds the lock, nothing runs.
- **Canary first.** Validation enforces that the lowest-risk leg is leg one.
- **Adversarial verify.** A leg may print `{target, sha256}` as its claim. `verify` then runs in a new process, prints what it observed, and a mismatch is `FAILED` with `expected A found B`.
- **Reverse-order rollback.** `DEPLOYING` to `PARTIAL_FAILURE` to `ROLLED_BACK`. If a rollback itself fails the run is `ESCALATED` and a human takes over. After a fix, `run --after-rollback` re-verifies every leg.
- **NEEDS_HUMAN.** A leg that declares `needs: ["VAR"]` stops when `VAR` is unset. It never invents or prints credentials.
- **Honest reporting.** A leg with no `verify` is `DEPLOYED_UNVERIFIED`, never reported as verified.

## Adapter reference

`deploy-it-adapter/1` is plain JSON. Required: `schema`, `legs[]` with `name`, `command`, `verify` (string or null), `rollback` (string or null), `risk` (low, medium, high). The adapter lives at `$DO_IT_HOME/deploy/adapter.json`, else `.do-it/deploy/adapter.json` (`--adapter` overrides; a legacy `.deploy-it/adapter.json` is read-only). Optional: top-level `lock` (router lock path), per-leg `lock`, `needs` (env vars; missing means NEEDS_HUMAN), `target`. A worked example is in [`web-app-adapter.example.json`](plugins/deploy-it/skills/deploy-it/examples/web-app-adapter.example.json):

```json
{
  "schema": "deploy-it-adapter/1",
  "lock": ".do-it/deploy/router.lock",
  "legs": [
    { "name": "canary", "command": "./ops/deploy.sh canary", "verify": "./ops/verify.sh canary", "rollback": "./ops/rollback.sh canary", "risk": "low", "target": "staging/canary" },
    { "name": "image", "command": "./ops/deploy.sh image", "verify": "./ops/verify.sh image", "rollback": "./ops/rollback.sh image", "risk": "medium", "needs": ["REGISTRY_TOKEN"] },
    { "name": "rollout", "command": "./ops/deploy.sh rollout", "verify": "./ops/verify.sh rollout", "rollback": "./ops/rollback.sh rollout", "risk": "high" }
  ]
}
```

### States and exit codes

| State | Meaning | Exit |
|---|---|---|
| DEPLOYED_VERIFIED | leg passed its verify | 0 |
| DEPLOYED_UNVERIFIED | no verify declared | 0 |
| HELD | router lock held | 3 |
| FAILED | command or verify failed, or digest mismatch | 1 |
| NEEDS_HUMAN | a `needs` credential is missing, or no adapter yet (run setup; as the do-it stage it writes a needs_human it-result) | 2 |

A run that cannot roll back is `ESCALATED` (exit 2).

### it-result/1

With `--result`, or whenever `DO_IT_HOME` is set, the runner writes `it-result/1` atomically to `{DO_IT_HOME}/results/deploy-<run_id>.json` (fallback: `{main checkout}/.do-it`). This is how do-it reads the stage outcome.

## What's bundled

| Piece | Path | Job |
|---|---|---|
| Skill | `plugins/deploy-it/skills/deploy-it/SKILL.md` | the procedure and reporting rules |
| Runner | `plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs` | Node, zero dependencies |
| Example adapter | `plugins/deploy-it/skills/deploy-it/examples/` | a worked three-leg adapter |
| Setup | `deploy-it.mjs status`, `discover`, `init`, `run --verify-only` | first-run interview support; no deploys |
| Menu hook | `plugins/deploy-it/hooks/menu-visibility.mjs` | hides the menu entry when do-it is present |
| Tests | `tests/` | fake legs only; run with `npm test` |

## The family

| Plugin | Job |
|---|---|
| [`prompt-it`](https://github.com/DevOtts/prompt-it) | compile a rough ask into a grounded prompt |
| [`plan-it`](https://github.com/DevOtts/plan-it) | idea to spec set and test contract |
| [`build-it`](https://github.com/DevOtts/build-it) | goal and DoD to delivery |
| [`review-it`](https://github.com/DevOtts/review-it) | contract to verified verdicts |
| `deploy-it` | verified, reversible deploy legs |
| [`conclude-it`](https://github.com/DevOtts/conclude-it) | close the session, prove it shipped |
| [`reconcile-it`](https://github.com/DevOtts/reconcile-it) | take stock of branches and worktrees |
| [`do-it`](https://github.com/DevOtts/do-it) | the conductor that runs them as stages |

## Security

deploy-it executes the commands you declare in the adapter, so treat an adapter like a script: review it before running. It never stores, invents or prints credentials, and setup never opens `.env` files (only names from `.env.example`-style files and `secrets.X` references); a missing one stops the leg as `NEEDS_HUMAN`. It does not deploy around a held lock. The tests use fake legs only and perform no real deploys.

## License

MIT, see [LICENSE](LICENSE).

---
_Authored by [DevOtts](https://github.com/DevOtts)._
