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

deploy-it removes each of those by construction. The legs live in `.deploy-it/adapter.json`, so the core knows nothing about your stack. A router lock stops parallel deploys. The lowest-risk leg (the canary) always runs first. Every claimed digest is **re-read in a fresh process** before it counts. A failure rolls back what already passed, in reverse order. A missing credential becomes `NEEDS_HUMAN`, never a guess. The honest result is written as a file the next stage can read.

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

Then write an adapter and run it:

```bash
node plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs validate --adapter .deploy-it/adapter.json
node plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs run --adapter .deploy-it/adapter.json --result
```

## How it works

```
/deploy-it
   │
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

`deploy-it-adapter/1` is plain JSON. Required: `schema`, `legs[]` with `name`, `command`, `verify` (string or null), `rollback` (string or null), `risk` (low, medium, high). Optional: top-level `lock` (router lock path), per-leg `lock`, `needs` (env vars; missing means NEEDS_HUMAN), `target`. A worked example is in [`web-app-adapter.example.json`](plugins/deploy-it/skills/deploy-it/examples/web-app-adapter.example.json):

```json
{
  "schema": "deploy-it-adapter/1",
  "lock": ".deploy-it/router.lock",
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
| NEEDS_HUMAN | a `needs` credential is missing | 2 |

A run that cannot roll back is `ESCALATED` (exit 2).

### it-result/1

With `--result`, or whenever `DO_IT_HOME` is set, the runner writes `it-result/1` atomically to `{DO_IT_HOME}/results/deploy-<run_id>.json` (fallback: `{main checkout}/.do-it`). This is how do-it reads the stage outcome.

## What's bundled

| Piece | Path | Job |
|---|---|---|
| Skill | `plugins/deploy-it/skills/deploy-it/SKILL.md` | the procedure and reporting rules |
| Runner | `plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs` | Node, zero dependencies |
| Example adapter | `plugins/deploy-it/skills/deploy-it/examples/` | a worked three-leg adapter |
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

deploy-it executes the commands you declare in the adapter, so treat an adapter like a script: review it before running. It never stores, invents or prints credentials; a missing one stops the leg as `NEEDS_HUMAN`. It does not deploy around a held lock. The tests use fake legs only and perform no real deploys.

## License

MIT, see [LICENSE](LICENSE).

---
_Authored by [DevOtts](https://github.com/DevOtts)._
