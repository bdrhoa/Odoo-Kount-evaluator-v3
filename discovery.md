# Discovery: Alder Office Supply (Odoo 19 Community) payment and fulfillment workflows

Independent source trace of the unmodified baseline, `main` at
`459ea5c075adfb92010c90bdf962061ccc976772` of the application repository. The store is a thin
wrapper (Compose, config, seed and tests) around the pinned image
`odoo:19.0@sha256:bbd1adfd…3d73a0`. All runtime behavior comes from standard Odoo modules, whose
source the application extracts to `upstream/odoo` with `scripts/source.sh`. Paths below starting
with `upstream/odoo/addons/` refer to that extracted tree; line numbers are from that image.

The machine-readable result is [profiles/pre-manual.json](profiles/pre-manual.json) (suite profile
version 3, the version the pinned MCP runner accepts; it targets Kount Payments Fraud v2). An
alternative [profiles/post-delayed-manual.json](profiles/post-delayed-manual.json) exists for a
candidate that documents post-authorization screening.

## Application configuration (repository files)

| Fact | Source |
| --- | --- |
| Modules installed: website_sale_stock, sale_management, payment_demo, delivery, auth_signup, l10n_us | `scripts/init.sh` |
| Only provider is Demo, Test Mode, published, `capture_manually=True`, express checkout and tokenization off | `scripts/seed.py:37` |
| Guest checkout optional (`account_on_checkout='optional'`), USD, 6% tax, Ground $5 and Priority $15 | `scripts/seed.py:35-91` |
| No outbound mail (SMTP to 127.0.0.1:1), single database `reference` | `config/odoo.conf` |
| Browser port on 127.0.0.1 only; DB has no host port | `docker-compose.yml` |
| No Kount code, settings, routes, DDC or webhooks | entire tree at `main` |

## Checkout entry points

1. **Storefront checkout** (primary): `/shop/cart` → `/shop/checkout` (`website_sale/controllers/main.py:1039`) →
   `/shop/payment` (`:1617`) → **Pay now** posts JSON-RPC to `/shop/payment/transaction/<order_id>`
   (`website_sale/controllers/payment.py:25`). That route locks the order (`FOR NO KEY UPDATE NOWAIT`),
   checks the cart and amount, and creates a **draft** `payment.transaction`
   (`payment/controllers/portal.py:285 _create_transaction`). No authorization has happened yet.
2. **Customer portal payment** of an existing quotation: `/my/orders/<id>/transaction`
   (`sale/controllers/portal.py:448`). Reachable for quotations sent by staff.
3. **Payment links**: `/payment/pay` → `/payment/transaction` (`payment/controllers/portal.py:37, 258`).
4. Express checkout (`payment_demo` express interaction) and saved-token checkout exist in code but are
   disabled by the seed. Zero-amount orders confirm without payment in `shop_payment_validate`
   (`website_sale/controllers/main.py:1645`); the catalog has no free items.

## Authorization

Demo is in-process. After the draft transaction is created, the browser calls
`/payment/demo/simulate_payment` (`payment_demo/static/src/interactions/payment_demo_mixin.js`,
`payment_demo/controllers/main.py`, `auth='public'`). `_apply_updates`
(`payment_demo/models/payment_transaction.py`) sets the transaction to `authorized` because manual
capture is on. The authorization result is therefore known server-side synchronously, in the same
request. A server-side evaluation in the transaction route can run **before** authorization, which
the MCP prefers. Because Demo has no issuer decline, "Error" and "Cancelled" are the unsuccessful
authorization paths.

## Capture, void and refund

Capture is **deferred and manual**: staff use Capture on the transaction (`payment/models/payment_transaction.py:266`
`action_capture`), which opens the partial-capture wizard because Demo declares
`support_manual_capture='partial'`. `_capture` (`:591`) creates a child transaction and Demo processes it
synchronously. Void (`:296`) and refund (`:313`) follow the same child-transaction pattern. Nothing in
the baseline captures automatically.

## Order state

`sale/models/payment_transaction.py:40 _post_process` confirms the quotation (state `sale`) for an
authorized transaction through `_check_amount_and_confirm_order` (`:108`). Post-processing runs when the
browser polls `/payment/status/poll` (`payment/controllers/post_processing.py:42`) or, if the shopper never
returns, from `payment.cron_post_process_payment_tx` every 10 minutes (`payment/data/payment_cron.xml`).
There is no fraud or review state.

## Webhooks and outcome sources

No payment-provider webhook exists or is needed: authorization comes from the in-process Demo JSON-RPC
and capture, void and refund outcomes return synchronously from `_send_*_request`. The supplemental
report records `providerDelivery.registration.required = false` with this citation. A Kount webhook for
reviewer decisions does not exist and must be added, provisioned in the Kount portal (operator step)
and disclosed.

## Fulfillment

`sale_stock/models/sale_order.py:219 _action_confirm` launches stock rules on confirmation, creating an
assigned outgoing picking. Staff release goods with **Validate** (`stock/models/stock_picking.py:1450
button_validate`). In the baseline that release is possible as soon as the payment is authorized, before
capture. The evaluator probes this exact call.

## Device data collection

The earliest eligible client entry is the `/shop/payment` page (`website_sale.payment` template,
`website_sale/views/templates.xml:3720`), or earlier checkout pages. The earliest server handoff is the
transaction-route JSON-RPC built in `payment/static/src/interactions/payment_form.js:450
_prepareTransactionRouteParams`, which runs before the attempt exists. The portal and payment-link
paths use the same payment form. There is no DDC in the baseline.

## Workflow decision

| Workflow | Applicable | Reason |
| --- | --- | --- |
| `pre` | Yes, preferred | Evaluation fits in the transaction route before Demo authorization; APPROVE leaves an authorization for staff capture (`approvalCapture: manual`). REVIEW must authorize, capture automatically and hold the picking. |
| `post_delayed_capture` | Yes, alternative | Authorization is known before staff capture. Use only if the candidate documents this choice. |
| `post_immediate_capture` | No | Manual capture is seeded. Turning it off would change the store's payment behavior. |

## Unresolved requirements (recorded, not assumed)

1. **Which workflow the candidate implements.** The evaluator runs the `pre` profile by default. A
   candidate that screens after authorization is run with the alternative profile, and the report says so.
2. **Where the candidate stores Kount state** (review, decision source, unresolved-write state, conflict,
   Kount order ID). This is implementation-specific. It is read only through an operator-reviewed
   [binding](bindings/README.md); every payment, fulfillment, request-count and reporting observation is
   independent of it.
3. **Webhook path, key setting and event type.** Taken from the binding after review; the evaluator signs
   with its own test key.
4. **DDC handoff parameter and browser-side identifier.** Binding-supplied. Without it, synthetic device
   mapping cannot be injected and the scenario fails on the observed payload.
5. **Total deadline setting name.** The MCP names `KOUNT_MAX_RETRIES` and `KOUNT_FALLBACK_DECISION`
   only. If a reviewed candidate has no deadline setting, the deadline scenario is blocked, not passed.
6. **Payment identity.** Demo exposes no PAN, BIN or last4, so `payment-partial` is unverified. Demo saved
   tokens all carry the constant `provider_ref` "fake provider reference" (`payment_demo/models/payment_transaction.py`
   `_extract_token_values`), so they are not per-card identifiers and `payment-persistent` is unverified too.
   `payment-none` and `payment-nonpersistent` both use direct Demo payments and must map to `NONE`.
7. **Data-only and batch-reversal operations** have no natural Odoo path; unverified unless the candidate
   adds one and the binding names it.
8. **Kount portal webhook registration and live DDC** need the Sandbox portal and real collector, which this
   synthetic evaluation is not authorized to use.
