---
name: deploy-it
description: "Deploy as an ordered list of legs declared in data, not in prose. First run in a project (no adapter yet, or --reconfigure): a setup interview reads the repo (package.json, Dockerfile/compose, vercel/netlify/fly/railway configs, k8s/helm/terraform, Makefile, CI workflows, deploy scripts, existing .claude/skills/*deploy*), asks only the gaps in one batch, writes .do-it/deploy/adapter.json (deploy-it-adapter/1) and an OKF profile.md, then dry-runs only the verify commands; nothing deploys during setup. Later runs reuse the profile: router lock first, lowest-risk canary leg first, then every leg; each leg returns one LEG line {leg, state, evidence, sha256} and is verified by an adversarial re-read in a fresh process. If some legs pass and one fails, passed legs roll back in reverse order (DEPLOYING, PARTIAL_FAILURE, ROLLED_BACK, or ESCALATED). Target-specific steps live only in the adapter, never in the core. Use when the user says \"/deploy-it\", \"deploy it\", \"ship to prod\", \"set up deploys for this project\", \"reconfigure the deploy\", \"run the deploy legs\", \"roll back the deploy\", or when do-it reaches its deploy stage."
version: 1.3.0
license: MIT
author: DevOtts
author_url: https://github.com/DevOtts
homepage: https://github.com/DevOtts/deploy-it
repository: https://github.com/DevOtts/deploy-it
---

# deploy-it

A deploy is data: an ordered list of legs in the project's adapter. This skill never contains target-specific steps; swap the adapter to deploy something else. The runner is `scripts/deploy-it.mjs` (Node, no dependencies). Below, `RUN` means `node <this skill dir>/scripts/deploy-it.mjs`.

## Where things live

The deploy home is `$DO_IT_HOME/deploy` when `DO_IT_HOME` is set, else `<repo>/.do-it/deploy` (in a linked worktree, the main checkout's `.do-it/`). It holds `adapter.json`, `profile.md`, `last-run.json` and, by convention, `router.lock`. `--adapter <path>` overrides the adapter path.

Projects not yet migrated keep their old folder (`.deploy-it/`) until `do-it migrate`; the runner picks the right one. The rule is per folder: while `.do-it/deploy/` holds nothing and `.deploy-it/` exists, the runner reads AND writes `.deploy-it/` (adapter, profile, `last-run.json`, and a first-run setup too) and prints a one-line notice on stderr. As soon as `.do-it/deploy/` holds an entry, it is the only folder used. A `router.lock` in either folder holds the deploy. Never move files between the two by hand; `do-it migrate` does that.

## Step 0: decide setup or run

`RUN status` prints JSON with `next`:

- `setup`: no adapter. Run **Setup** below. Never deploy.
- `fix-adapter`: the adapter is invalid; show `adapter.errors` and fix it with the user (or re-run setup).
- `reconfigure-suggested`: a deploy input listed in the profile changed, or discovery found a new one (`profile.stale.changed` / `added`). Tell the user which files, and suggest `/deploy-it --reconfigure`. Proceed with the deploy only if they say so.
- `run`: go to **Deploy**.

The user saying `--reconfigure` (or "redo the deploy setup") runs **Setup** even when a profile exists.

**Unattended** (do-it running without a human to ask): if `next` is `setup`, stop with `NEEDS_HUMAN`. `run` does this itself: with no adapter, as the do-it stage (`DO_IT_HOME` set or `--result`), it writes a needs_human it-result whose `pending_human` is "deploy-it setup interview required" and exits 2. Never guess a profile, never deploy without one.

## Setup (first run or --reconfigure). Nothing deploys here.

1. **Discover (read-only).** `RUN discover --json` scans the repo deterministically and lists `platforms`, `candidates` (package scripts, Makefile targets, ops/scripts/bin deploy scripts, Dockerfile and compose services, vercel/netlify/fly/railway/render/app.yaml/serverless/wrangler/firebase configs, k8s/helm/terraform dirs, CI workflow deploy lines), existing project deploy `skills` (`.claude/skills/*deploy*`), credential `env_names` (from `.env.example`-style files and `secrets.X` in workflows) and `inputs` (paths with sha256). Every item carries `evidence` as `path:line`. Candidates marked `inferred: true` are guesses from a platform file, not commands found in the repo. Then refine it yourself: read the files the evidence points to, the existing deploy skill if any (it is the best source of how this team actually deploys), and look for health endpoints in route files. Never open `.env` or any real secrets file.
2. **Interview only the gaps, in ONE batched question set.** Propose an answer for every item from what you found, and ask the user to confirm or correct the batch in one reply:
   - **Legs and canary.** The ordered legs, and which target is the canary (the lowest-risk one, leg 1). Each leg gets a `risk` of low, medium or high.
   - **Verify per leg.** How to prove the leg is live: a URL plus the expected content or digest, a health endpoint, or a CLI status command. It runs in a fresh process. `LEG_TARGET` is the leg's `target`, or the target from the deploy command's claim.
   - **Rollback per leg**, or `null` if the leg cannot be undone. Say plainly that `null` means no compensation.
   - **Credentials by NAME only** (`needs: ["VERCEL_TOKEN"]`). Never ask for, print, store or echo a value. A missing one at deploy time is `NEEDS_HUMAN`.
   - **Production rules:** flags, approval rules, windows. Encode them as `needs` on a flag variable (for example `DEPLOY_PROD_APPROVED`), so the leg stops as `NEEDS_HUMAN` until a human sets it.
   - **Lock path**, if the project coordinates parallel deploys (for example with a deploy-router skill). The default is `.do-it/deploy/router.lock`.

   Skip any question the repo already answers. Do not ask one question at a time.
3. **Write the profile.** Build a setup file (`deploy-it-setup/1`) in a temp location:
   ```json
   { "schema": "deploy-it-setup/1",
     "adapter": { "schema": "deploy-it-adapter/1", "lock": ".do-it/deploy/router.lock", "legs": [ ... ] },
     "profile": { "title": "Deploy profile: <project>", "description": "<one sentence>", "tags": ["deploy"], "body": "<markdown>" },
     "sources": [ { "id": "pkg", "resource": "package.json" }, { "id": "ci", "resource": ".github/workflows/deploy.yml" } ] }
   ```
   `sources` are the repo files discovery and you relied on, as repo-relative paths. The `body` explains each leg and why: what it deploys, why it is at that risk and position, how its verify proves it, and what its rollback undoes. Cite claims with Markdown footnotes keyed to source ids (`...runs on every push to main.[^ci]`); never put a list of citations in the body. Then `RUN init --from <setup.json>`, adding `--force` on reconfigure. The CLI refuses secret-looking values, non-NAME `needs`, sources that do not exist and footnotes with no matching source. It writes `adapter.json`, and `profile.md` as an [OKF](https://okf.md) concept, with frontmatter at line 1: `type: "Deploy Profile"`, `title`, `description`, `tags`, `generated: {by: "deploy-it/<version>", at}`, `sources: [{id, resource: "/<path>"}]` (a leading `/` is the bundle root, here the repo root; with `DO_IT_HOME` outside the repo these paths are not followable), and `x-deploy-it-inputs: [{path, sha256}]` for staleness. `stale_after` is left out. Do not add other keys; extensions use the `x-deploy-it-` prefix.
4. **Validate and dry-run verify.** Run `RUN validate`, then `RUN run --verify-only`. That runs only each leg's `verify`. It never runs `command` or `rollback`, and it writes no `last-run.json` and no `it-result`. Show the user each line (`VERIFY_PASSED`, `VERIFY_FAILED` or `VERIFY_MISSING`). A failing verify before the first deploy can be legitimate, because nothing is live yet. Present it as a finding to judge ("the endpoint is not up yet" versus "the verify is wrong"), not as a setup failure.
5. **Ask the user to confirm the profile.** Show the legs table and the profile path. If the user explicitly confirms and gives a handle, re-run `RUN init --from <setup.json> --force --verified-by human:<handle>` to stamp an OKF `verified: {by, at}` event. Otherwise leave `verified` out; never invent an actor. Tell the user to commit `adapter.json` and `profile.md`; `router.lock` and `last-run.json` stay untracked. Setup ends here. Deploy only if the user then asks for a deploy.

## Deploy

1. **Validate** the adapter with `RUN validate`. It must declare `schema: "deploy-it-adapter/1"` and `legs[]`, where each leg has `name`, `command`, `verify`, `rollback` and `risk` (`verify` and `rollback` may be `null`, never missing). Invalid adapters exit 1 before anything runs. With no adapter at all, every subcommand except `status`, `discover` and `init` exits 2 and tells you to run setup.
2. **Router lock first.** If the adapter's `lock` path (or a leg's own `lock`) exists, another session holds the deploy: every leg is `HELD`, nothing runs, and it exits 3. The deploy home's own `router.lock` is always checked (unless `--adapter` is given), and a relative lock starting with `.do-it/deploy/` resolves into the deploy home. Linked worktrees and `DO_IT_HOME` users therefore share one lock. Coordinate through a deploy-router skill if the project has one; this skill never deploys around a held lock.
3. **Canary first.** `legs[0]` must have the lowest `risk` in the adapter (validation enforces it). Every declared leg is then required, in order, and the run stops at the first leg that is not deployed.
4. **Run** with `RUN run [--result]`. It prints one JSON LEG line per leg on stdout. Notices go to stderr.
5. **Adversarial verify.** After a leg claims success (its command may print a final JSON line `{target, sha256}`), `verify` runs in a new process with `LEG_TARGET` and `LEG_CLAIM_SHA256` set and prints the observed digest. A mismatch turns the leg FAILED with `expected A found B`. A claim is never accepted without the re-read.
6. **Cascade (M1).**
   - All legs pass: the run stays DEPLOYING.
   - Some pass and one fails: `DEPLOYING -> PARTIAL_FAILURE`. Each passed leg's `rollback` runs in reverse order and the run is `ROLLED_BACK`.
   - A rollback fails: the run is `ESCALATED`, and a human takes over.
   - After a fix, `run --after-rollback` records `ROLLED_BACK -> DEPLOYING` and re-verifies every leg (recovery by re-verify). It refuses unless the last run was ROLLED_BACK.

## Result states and exit codes

| State | Meaning | Exit |
|---|---|---|
| DEPLOYED_VERIFIED | passing verify | 0 |
| DEPLOYED_UNVERIFIED | no verify declared; report as IMPLEMENTED-NOT-VERIFIED, never as verified | 0 |
| HELD | router lock held | 3 |
| FAILED | command or verify failed, or digest mismatch | 1 |
| NEEDS_HUMAN | a `needs` credential or production flag is missing, or no adapter exists yet (setup needed) | 2 |

A run-level `ESCALATED` exits 2. A leg with `needs: ["VAR"]` is NEEDS_HUMAN when `VAR` is unset; never invent or print credentials. `--verify-only` exits 0 unless a verify failed (1).

## it-result/1

With `--result` (or when `DO_IT_HOME` is set), a deploy run writes `it-result/1` atomically (a temp file in the same directory, then rename) to `{DO_IT_HOME}/results/deploy-<run_id>.json`.

- **Root resolution:** `DO_IT_HOME`; else, in a linked worktree, `{main checkout}/.do-it`; else `{repo}/.do-it`.
- **Status:** ok, failed, needs_human or blocked, mirroring exit 0, 1, 2 or 3.
- **Verdicts:** each leg is VERIFIED, IMPLEMENTED-NOT-VERIFIED or BLOCKED. The run is DONE_ALL_VERIFIED, DONE_WITH_RESIDUALS or BLOCKED.
- **Not written:** a `--verify-only` run writes no it-result, and the stage never writes `state.json`.
- **No model names** appear in output; ask for tiers (T1/T2/T3) only.

## Reporting rule

Report only what a leg line proves. UNVERIFIED is not VERIFIED; HELD is not a failure to retry in a loop; a verify-only pass is not a deploy. Show the user the LEG lines and the trail.

See `examples/web-app-adapter.example.json` for a worked adapter.

---
_Authored by [DevOtts](https://github.com/DevOtts)._
