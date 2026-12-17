# Changelog

## 1.1.0 — 2026-12-17

- Public release.
- Generic example adapter (`web-app-adapter.example.json`: canary, image, rollout legs) replaces the private-project example; target-agnostic wording throughout.
- Marketing README with flow diagram (`assets/deploy-it-flow.svg`), plugin README, DevOtts marketplace install.
- SessionStart menu-visibility hook: with do-it installed, the `/deploy-it` menu entry hides and the skill runs as `/do-it:deploy`. Tests ported.

## 0.1.0

- Initial release: adapter schema `deploy-it-adapter/1`, LEG protocol, result states and exit codes, router lock first, canary-first validation, adversarial re-read verify, M1 failure cascade with reverse-order compensation, `--after-rollback` recovery by re-verify, `it-result/1` output under `DO_IT_HOME` resolution.
