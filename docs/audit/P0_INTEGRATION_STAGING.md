# P0 Integration Staging Baseline

This branch is a temporary verification base for the P0 financial-safety work.

## Included work

- P0-05 durable sync outbox from PR #27.
- P0-01 currency-separated totals and mixed-currency safeguards from PR #28.
- P0-02 reversible legacy money representation migration from PR #29, including the post-review validation fix.

## Guardrails

- This branch is not a release branch and must not be merged into `main`.
- The source PRs remain independent and Draft.
- PR #31 may be rebuilt on top of this branch so reversal changes can be tested against the combined base.
- Before any eventual merge, the source PRs must be reviewed and the complete integrated Verify workflow must pass.
- The staging branch should be retired after the independent PRs are integrated into `main`.

## Current validation

- PR #29 head `996214fb9751666a506ebaf25775c0c66a80a6d9`: Verify #655 passed (TypeScript, 471/471 tests, build).
- The combined staging branch requires its own Verify run; individual PR results do not certify this combined tree.
