# deploy-it

Deploy as ordered, verified, reversible legs declared in `.do-it/deploy/adapter.json` (written by a first-run setup interview that deploys nothing): router lock first, canary first, adversarial re-read verify, reverse-order rollback cascade, and an `it-result/1` file for do-it.

## Install

```bash
/plugin marketplace add DevOtts/do-it
/plugin install deploy-it@devotts
```

See the repository root README for install, the adapter reference and the family. The skill lives in `skills/deploy-it/SKILL.md`.
