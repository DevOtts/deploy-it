# deploy-it

Claude Code plugin by [DevOtts](https://github.com/DevOtts). A deploy is an ordered list of legs declared in `.deploy-it/adapter.json`; the core knows no engine, adapters do.

## Install

    /plugin marketplace add DevOtts/deploy-it
    /plugin install deploy-it@devotts-deploy-it

## Use

    node plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs validate --adapter .deploy-it/adapter.json
    node plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs run --adapter .deploy-it/adapter.json --result
    node plugins/deploy-it/skills/deploy-it/scripts/deploy-it.mjs run --after-rollback   # after a fix, re-verify every leg

## Adapter (`deploy-it-adapter/1`)

Required: `schema`, `legs[]` with `name`, `command`, `verify` (string or null), `rollback` (string or null), `risk` (low|medium|high). Optional: top-level `lock` (router lock path), per-leg `lock`, `needs` (env vars; missing means NEEDS_HUMAN), `target`. The lowest-risk leg must be first (canary). See `plugins/deploy-it/skills/deploy-it/examples/engine-adapter.example.json`.

A command may print a final JSON line `{target, sha256}` as its claim. `verify` then runs in a fresh process, prints the observed digest, and a mismatch is FAILED (`expected A found B`).

## States and exit codes

DEPLOYED_VERIFIED 0, DEPLOYED_UNVERIFIED 0, HELD 3, FAILED 1, NEEDS_HUMAN 2; run ESCALATED 2.

## Cascade

DEPLOYING -> PARTIAL_FAILURE -> ROLLED_BACK -> DEPLOYING (re-verify) or ESCALATED (a rollback failed). Passed legs are rolled back in reverse order.

## it-result/1

Written atomically to `{DO_IT_HOME}/results/deploy-<run_id>.json` with `--result` or when `DO_IT_HOME` is set (fallback: `{main checkout}/.do-it`).

## Tests

    npm test

Fake legs only; no real deploys, no secrets.

License: MIT.
