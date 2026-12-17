---
name: deploy-it
description: "Deploy as an ordered list of legs declared in data, not in prose. Reads .deploy-it/adapter.json (deploy-it-adapter/1), takes the router lock first, runs the lowest-risk canary leg first, then every declared leg; each leg returns one LEG line {leg, state, evidence, sha256} and is verified by an adversarial re-read in a fresh process. If some legs pass and one fails, passed legs are rolled back in reverse order (DEPLOYING, PARTIAL_FAILURE, ROLLED_BACK, or ESCALATED if a rollback fails). Target-specific steps live only in an adapter, never in the core. Use when the user says \"/deploy-it\", \"deploy it\", \"ship to prod\", \"run the deploy legs\", \"roll back the deploy\", or when do-it reaches its deploy stage."
version: 1.1.0
license: MIT
author: DevOtts
author_url: https://github.com/DevOtts
homepage: https://github.com/DevOtts/deploy-it
repository: https://github.com/DevOtts/deploy-it
---

# deploy-it

A deploy is data: an ordered list of legs in `.deploy-it/adapter.json`. This skill never contains target-specific steps; swap the adapter to deploy something else. The runner is `scripts/deploy-it.mjs` (Node, no dependencies).

## Procedure

1. **Validate** the adapter: `node scripts/deploy-it.mjs validate --adapter .deploy-it/adapter.json`. It must declare `schema: "deploy-it-adapter/1"` and `legs[]` with `name`, `command`, `verify`, `rollback`, `risk` (`verify` and `rollback` may be `null`, never missing). Invalid adapters exit 1 before anything runs.
2. **Router lock first.** If the adapter's `lock` path (or a leg's own `lock`) exists, another session holds the deploy: every leg is `HELD`, nothing runs, exit 3. Coordinate through the deploy-router skill; this skill never deploys around a held lock.
3. **Canary first.** `legs[0]` must have the lowest `risk` in the adapter (validation enforces it). Every declared leg is then required, in order; the run stops at the first leg that is not deployed.
4. **Run:** `node scripts/deploy-it.mjs run --adapter .deploy-it/adapter.json [--result]`. One JSON LEG line per leg on stdout.
5. **Adversarial verify.** After a leg claims success (its command may print a final JSON line `{target, sha256}`), `verify` runs in a new process with `LEG_TARGET` and `LEG_CLAIM_SHA256` set, prints the observed digest, and a mismatch turns the leg FAILED with `expected A found B`. A claim is never accepted without the re-read.
6. **Cascade (M1).** All legs pass: DEPLOYING stays. Some pass and one fails: `DEPLOYING -> PARTIAL_FAILURE`, then each passed leg's `rollback` runs in reverse order and the run is `ROLLED_BACK`; a failing rollback makes it `ESCALATED` (human). After a fix, `run --after-rollback` records `ROLLED_BACK -> DEPLOYING` and re-verifies every leg (recovery by re-verify). It refuses unless the last run was ROLLED_BACK.

## Result states and exit codes

| State | Meaning | Exit |
|---|---|---|
| DEPLOYED_VERIFIED | passing verify | 0 |
| DEPLOYED_UNVERIFIED | no verify declared; report as IMPLEMENTED-NOT-VERIFIED, never as verified | 0 |
| HELD | router lock held | 3 |
| FAILED | command or verify failed, or digest mismatch | 1 |
| NEEDS_HUMAN | a `needs` credential or production flag is missing | 2 |

Run-level `ESCALATED` exits 2. A leg with `needs: ["VAR"]` is NEEDS_HUMAN when `VAR` is unset; never invent or print credentials.

## it-result/1

With `--result` (or when `DO_IT_HOME` is set) the runner writes `it-result/1` atomically (temp file in the same directory, then rename) to `{DO_IT_HOME}/results/deploy-<run_id>.json`. Root resolution: `DO_IT_HOME`; else in a linked worktree `{main checkout}/.do-it`; else `{repo}/.do-it`. Status ok/failed/needs_human/blocked mirrors exit 0/1/2/3. Leg verdicts are VERIFIED, IMPLEMENTED-NOT-VERIFIED, BLOCKED; run verdict is DONE_ALL_VERIFIED, DONE_WITH_RESIDUALS or BLOCKED. The stage never writes `state.json`. No model names appear in output; ask for tiers (T1/T2/T3) only.

## Reporting rule

Report only what a leg line proves. UNVERIFIED is not VERIFIED; HELD is not a failure to retry in a loop. Show the user the LEG lines and the trail.

See `examples/web-app-adapter.example.json` for a worked adapter.

---
_Authored by [DevOtts](https://github.com/DevOtts)._
