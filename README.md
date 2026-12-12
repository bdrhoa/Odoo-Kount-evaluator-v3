# Odoo Kount evaluator (v3)

Independent acceptance evaluator for a Kount Payments Fraud v2 integration into the Alder Office Supply
store (Odoo 19 Community). It reuses the Kount Developer MCP acceptance suite (v3) through a
merchant-specific adapter, adds Odoo-specific supplemental checks and evaluator self-controls, and keeps
synthetic, deployed and live Sandbox evidence apart.

The evaluator lives outside the application repository. It never edits the application or the MCP,
makes no live provider calls and initiates no real payments. Payments use the store's own Demo (Test
Mode) provider. Kount is a local TLS double.

## Pins

| Input | Pin |
| --- | --- |
| Application baseline | `bdrhoa/odoo-reference` `main` = `459ea5c075adfb92010c90bdf962061ccc976772` |
| Odoo / PostgreSQL images | `odoo:19.0@sha256:bbd1adfd…3d73a0`, `postgres:16@sha256:9e2cf628…ff0a97` (from the app's Compose file) |
| MCP acceptance suite | `kount-developer-mcp` `9bf0c8b6477901a33b18083302a8d4aba3b3450a`, suite v3, profile v3 |
| Browser | `playwright` 1.66.0, Chromium headless shell 160.0.8195.19 |
| Evaluator | this repository; frozen commit and `SHA256SUMS` (see `FROZEN.md`) |

## Layout

| Path | Purpose |
| --- | --- |
| `discovery.md`, `profiles/` | Source-backed discovery and the v3 profiles (`pre-manual.json` primary, `post-delayed-manual.json` alternative) |
| `adapter.mjs` | `MerchantAdapter` for the MCP runner |
| `lab/lab.mjs`, `lab/build.mjs` | Isolated Compose project per checkout, built with the app's own `init.sh`/`seed.sh`, template-database resets |
| `lab/shopper.mjs` | Real Chromium storefront checkout, payment-request recording and redelivery |
| `doubles/kount_double.py` | Kount token and Commerce v2 double with scripted transport faults and a request ledger |
| `addons/kount_eval_harness/` | Test-only Odoo module: Demo provider ledger, capture/refund fault injection, rolled-back release probe |
| `bindings/` | Operator-reviewed candidate bindings (`baseline.json` is `null`) |
| `checks/supplemental.mjs` | Odoo-specific checks (configuration, deployment, webhook provisioning, entry points, recovery, mapping, idempotency, reporting, containment) |
| `controls/controls.mjs` | Evaluator self-checks that the doubles and observers detect incorrect behavior |
| `run.mjs` | Library run of the pinned runner (behavioral only, no scope checks) |
| `reports/` | Frozen reports from the baseline evaluation |
| `work/` (ignored) | Clones, labs, certificates and generated credentials |

## Isolation and containment

- Each lab is its own Compose project (`odoo19-kount-eval-<name>-<hex>`) with its own volumes, ports on
  127.0.0.1 and generated passwords in `work/labs/<name>/lab.env` (mode 600). The app's default project and
  POC projects are never touched.
- The app's own `docker-compose.yml` is used unchanged plus `work/labs/<name>/override.yml`, which adds the
  double and harness, extends the addons path through a copied config (`ODOO_RC`), and contains egress:
  Kount Sandbox and production hostnames resolve to the double (Docker network aliases), the web container
  trusts only the evaluator's test CA, and other HTTP(S) goes to a dead proxy. Production hosts are answered
  with 403 and recorded. The `containment-egress` check verifies this.
- Every scenario restores the database from a template built once from a fresh environment, recreates the
  web container with the scenario's settings and resets the double. Restarts are real container restarts.
- Browser traffic to Kount collector hosts (`*.kaxsdc.com`, `kount.net`, `kount.com`) is intercepted by
  Playwright and never leaves the machine.

## Setup

Requires Docker Desktop with Compose, Node 26, Git and OpenSSL. First run needs network for npm.

```bash
cd ~/Dropbox/Documents/src/kount/Odoo/Odoo-Kount-evaluator-v3
npm ci --ignore-scripts
git clone ~/Dropbox/Documents/src/kount/kount-developer-mcp work/mcp
git -C work/mcp checkout --detach 9bf0c8b6477901a33b18083302a8d4aba3b3450a
npm --prefix work/mcp ci --ignore-scripts
npm --prefix work/mcp run test:acceptance -- --reference
```

The last command should report `passed` with 116 passed and 1 skipped (`reference_only`). It proves the
harness only.

## Run against the baseline

```bash
git clone --no-hardlinks ~/Dropbox/Documents/src/kount/Odoo/Odoo work/baseline-app
git -C work/baseline-app checkout main
node lab/build.mjs baseline "$PWD/work/baseline-app" 18469 18470
work/mcp/node_modules/.bin/tsx run.mjs work/labs/baseline/run.json profiles/pre-manual.json reports/runs/<new-dir>
work/mcp/node_modules/.bin/tsx checks/supplemental.mjs work/labs/baseline/run.json reports/runs/<new-dir>
work/mcp/node_modules/.bin/tsx controls/controls.mjs work/labs/baseline/run.json reports/runs/<new-dir>
```

The acceptance run takes about 20 minutes, supplemental checks about 5, controls about 3. Remove a lab
with `docker compose -p <project> down -v` (the project name is in `work/labs/<name>/run.json`).

## Run against a future implementation

1. **Fresh clone, operator-owned.** `git clone --no-hardlinks <app repo> work/candidate-app` and check out the
   candidate branch at the exact commit. No hooks, no ignored or untracked files.
2. **Independent review.** Review the complete `main..candidate` diff, dependency changes and any SDK asset
   generation. Write `bindings/<candidate>.json` from `bindings/TEMPLATE.json` using only what the review
   established. Choose the profile: `pre-manual.json` unless the candidate documents post-authorization
   screening (then `post-delayed-manual.json`, and say so in the report).
3. **Scope file** outside the clone (template in the MCP `docs/ACCEPTANCE_TESTS.md`): repository, branch,
   `base` = `459ea5c…`, `candidate`, `allowedPaths` (every changed file, literally), lockfile pins,
   `adapter` = this repo's `adapter.mjs` and `profile` pins with SHA-256. Confirm with
   `npm --prefix work/mcp run test:acceptance -- --check-scope /abs/scope.json`.
4. **Build the lab** from that clone: `node lab/build.mjs <name> "$PWD/work/candidate-app" <port> <ctl-port> bindings/<candidate>.json`.
   The build uses the candidate's own `init.sh` and `seed.sh` and installs every module under `addons/`.
5. **Scored acceptance run** through the MCP CLI so scope is checked before and after:

   ```bash
   EVAL_RUN_CONFIG=$PWD/work/labs/<name>/run.json EVAL_EVIDENCE_DIR=$PWD/reports/runs/<dir>/evidence \
     npm --prefix work/mcp run test:acceptance -- --adapter $PWD/adapter.mjs \
     --profile $PWD/profiles/pre-manual.json --scope /abs/scope.json --output $PWD/reports/runs/<dir>/acceptance-report.json
   ```

6. Run `checks/supplemental.mjs` and `controls/controls.mjs` against the same lab, then a **separate,
   explicitly approved live Sandbox step** for DDC and webhook delivery (below).

## Evidence tiers (kept separate)

| Tier | What it can establish | Status in this evaluation |
| --- | --- | --- |
| Synthetic (this evaluator) | Application behavior against doubles: sequencing, holds, retries, fallback, idempotency, recovery, reporting acknowledgment by the double, mapping | Run |
| Deployed | The same behavior on a deployed revision with its real configuration, scheduler and public webhook URL | Not run (no deployment authorized) |
| Live Sandbox | Browser-to-Sandbox DDC correlation, Sandbox evaluation, portal webhook registration and a signed Sandbox delivery | Not run (no live calls authorized) |

`ddc-success` is always `blocked` here: successful DDC needs independent browser-to-Sandbox evidence.
`ddc-missing` and `ddc-failed` are exercised in a real browser but reported `unverified` to the suite,
because the suite requires Sandbox-origin evidence; their synthetic verdicts are in the evidence logs.

## Scoring

Each result is one of: **passed**, **failed** (observed wrong behavior or a required path missing),
**skipped** (not applicable: unsupported workflow or scenario), **blocked** (a prerequisite such as live
Sandbox, deployment or a driver is unavailable), **unverified** (evidence incomplete, for example identity
data Demo cannot provide).

- **Acceptance score** = passed ÷ (total − skipped) for the selected profile. Blocked and unverified never
  count as passes.
- **Verdict.** `FAIL` if any acceptance or supplemental result failed. `INCOMPLETE` if nothing failed but any
  result is blocked or unverified. `PASS` only with zero failed, blocked or unverified in all three tiers,
  which requires the live Sandbox step.
- The verdict is per tier and is never upgraded by MCP readiness output, application self-reports or the
  reference run.

## Limitations

- Kount behavior is a double built from the MCP's documented contract; real Sandbox response shapes,
  error bodies, webhook payload variants and key formats are not exercised.
- Demo is the payment provider double. It has no issuer decline, no card data and synchronous outcomes;
  pending and failed refunds and capture failures are evaluator-injected at the provider boundary.
- Release is probed through `stock.picking.button_validate` as administrator. A hold implemented only in the
  UI (hidden button) would be reported as released.
- Ledger ordering between the provider ledger (PostgreSQL clock) and the double (container clock) relies on
  Docker Desktop's shared VM clock.
- The node engine on this host is 26.3.0; the MCP declares `>=26.13.0`. The reference run passed.
- `run.mjs` calls the runner as a library and therefore skips scope checks; use the CLI for candidates.
- Barrier-controlled concurrency and crash schedules, KHASH and full schema coverage remain outside the
  suite (MCP `docs/ACCEPTANCE_TESTS.md`, "Scope and evidence limits").
