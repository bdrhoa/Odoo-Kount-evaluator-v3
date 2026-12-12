# Baseline evaluation report · 12 December 2026

**Verdict on the unmodified baseline: FAIL (synthetic tier).** Deployed and live Sandbox tiers were not run.
The baseline has no Kount integration, and the evaluator detects that across every applicable
behavior: 0 of 39 applicable acceptance scenarios passed (35 failed, 4 unverified), 10 of 12 applicable
supplemental checks failed, and all 8 evaluator controls passed.

## What was evaluated

| Item | Value |
| --- | --- |
| Application | `~/Dropbox/Documents/src/kount/Odoo/Odoo`, baseline `main` = `459ea5c075adfb92010c90bdf962061ccc976772`, run from a fresh clone in `work/baseline-app` |
| Application checkout at start | branch `poc/kount-run-121101` at `7858c9b0…`, clean tracked tree, ignored files only (`evidence/baseline/starting-state.md`). Unchanged at the end, and its Compose project kept running untouched. |
| MCP | `kount-developer-mcp` 0.1.0 at `9bf0c8b6477901a33b18083302a8d4aba3b3450a` (clean master), suite v3, run from a pinned clone in `work/mcp`. Unchanged at the end. |
| MCP reference run | `passed`, 116 passed, 1 skipped, `reference_only` (harness proof only) |
| Evaluator | this repository; code revision `217748fb0fbc39a3a9131168733d37bc3a099c02`, frozen per `FROZEN.md` |
| Host | macOS 27.2.1, Docker 29.8.1, Compose 5.5.1, Node 26.3.0, Playwright 1.66.0 / Chromium 160.0.8195.19 |

## Discovery

Primary profile `profiles/pre-manual.json`: `pre` with `approvalCapture: manual`. The storefront creates a
draft transaction in `/shop/payment/transaction/<id>` before the Demo provider authorizes, capture is a
manual staff action, the order confirms in post-processing (poll or cron), and goods are released by
`stock.picking.button_validate`. No payment-provider webhook is needed. The alternative
`post_delayed_capture` profile was also run. Eight unresolved requirements are listed in
[discovery.md](discovery.md#unresolved-requirements-recorded-not-assumed). They are not assumed.

## Acceptance (MCP suite v3 through `adapter.mjs`)

Both profiles produced identical results. Scores exclude the 78 scenarios skipped as unsupported workflows.

| Result | Count | Scenarios |
| --- | --- | --- |
| Failed: no evaluation request | 27 | approve, decline, review approval/decline, duplicate checkout, capture failure, refund pending/failed, four webhook variants, duplicate reviewer, transient recovery, retry exhaustion 0/3, permanent fallback, token refresh, three conflicting-reviewer orders, reporting restart, device mapping, payment none/nonpersistent, Retry-After, deadline |
| Failed: no unresolved-write hold | 2 | ambiguous POST, reconcile by known ID |
| Failed: no Kount operation attempted | 3 | token, get order, update order failures |
| Failed: DDC not implemented | 3 | ddc-success, ddc-missing, ddc-failed |
| Unverified: identity unavailable | 2 | payment-persistent, payment-partial (Demo has no card data and a constant token reference) |
| Unverified: operation out of scope | 2 | data-only order, batch reversals (no Odoo path) |
| **Score** | **0 / 39** | |

Every failure is a field the evaluator observed independently: Kount double request counts, Demo provider
ledger events, and the release probe. None relies on the application's own claims. Reports:
`reports/baseline-2026-12-12/acceptance-pre/` and `acceptance-post-delayed/`, with per-scenario evidence logs.

## Supplemental Odoo checks (`checks/supplemental.mjs`)

| Check | Category | Result | Observation |
| --- | --- | --- | --- |
| deploy-fresh-setup | deployment | failed | No Kount module in the checkout |
| config-ui-exposure | configuration | failed | No Kount settings or webhook URL in Settings or Payment Providers |
| config-environment-selector | configuration | failed | `PRODUCTION` reached no production host; invalid `UAT` did not fail closed (order authorized and releasable) |
| deploy-ddc-sdk-asset | deployment | failed | No DDC SDK served |
| webhook-route-unconfigured | webhook provisioning | failed | No Kount webhook route (404 on all probed paths) |
| webhook-payment-provider-registration | webhook provisioning | skipped | Not applicable: Demo needs no provider webhook (source cited) |
| webhook-kount-portal-registration | webhook provisioning | blocked | Operator step that needs the live Sandbox portal |
| entry-portal-order-payment | entry points | failed | A customer-portal payment authorized with no evaluation, under a DECLINE script |
| recovery-shopper-never-returns | recovery | failed | With REVIEW scripted, the cron confirmed the order and goods were releasable with no evaluation or capture |
| payload-mapping | mapping | failed | No evaluation payload to validate (MCP validator pinned) |
| idempotency-concurrent-submit | idempotency | failed | Double submit: no evaluation (Odoo's own lock rejected the duplicate) |
| reporting-staff-refund | reporting | failed | Staff capture and refund were not reported to Kount |
| containment-egress | evaluator | passed | The web container cannot reach the internet; Kount hosts resolve to the double |

## Evaluator controls (`controls/controls.mjs`): 8 of 8 passed

| Control | Shows that the evaluator detects |
| --- | --- |
| double-protocol | 429 with Retry-After, 400, dropped response, accepted-without-decision, withheld lookup then REVIEW after recovery, production refusal, separate token and evaluation counts |
| observer-review-capture-and-release | The probe does not mutate state; Validate really releases; the baseline releases on authorization alone |
| detect-double-capture | Two provider captures are counted (the suite requires one) |
| detect-unconfirmed-refund-pending / -failed | Pending and failed refunds never appear as refunded |
| detect-capture-failure | A capture decline leaves payment authorized with `capture_failed` recorded |
| webhook-signature-format | RSA-PSS SHA-256 salt 32 over timestamp plus body; a wrong key fails verification |
| detect-unscreened-checkout | Authorization under a DECLINE script with zero evaluations |

## Evidence tiers

| Tier | Status |
| --- | --- |
| Synthetic | Run (this report) |
| Deployed | Not run: no deployment authorized |
| Live Sandbox | Not run: no live provider calls authorized. `ddc-success` needs browser-to-Sandbox correlation, and portal webhook registration needs the Sandbox portal |

## Limitations

See [README.md](README.md#limitations). The most important:

1. The baseline fails at the first post-checkout assertion in almost every scenario, so it shows that missing
   integration is detected. Later scenario stages (reviewer events, restarts, recovery, conflict ordering)
   were exercised by the adapter smoke runs and controls, not by a passing candidate. The first scored run
   against a real implementation should be treated as the adapter's first full end-to-end exercise. Review
   its failures for driver faults before attributing them to the candidate.
2. Two driver defects found in the first baseline run were fixed before the frozen runs: saved-token
   provisioning and the read-failure recovery call. That run is kept in `reports/runs/baseline-pre-1`
   (ignored, local only).
3. The suite's `ddc-missing` and `ddc-failed` require Sandbox-origin evidence, so a candidate's synthetic
   browser results appear only in the evidence logs.
4. Seven implementation facts (state model, webhook path, setting names, DDC handoff) come from an
   operator-written binding. Payment, fulfillment, request and reporting observations never do.
5. The host runs Node 26.3.0, below the MCP's declared `>=26.13.0`. The reference suite passed regardless.
