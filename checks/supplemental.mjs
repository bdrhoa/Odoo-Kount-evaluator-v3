// Odoo-specific supplemental checks that the shared MCP scenarios do not cover.
// Usage: work/mcp/node_modules/.bin/tsx checks/supplemental.mjs <run.json> <output-dir>
// Statuses: passed | failed | skipped (not applicable) | blocked (prerequisite unavailable) | unverified.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { Lab, loadRunConfig, DEFAULT_KOUNT_ENV } from '../lab/lab.mjs';
import { Shopper } from '../lab/shopper.mjs';

const [runConfig, outDir] = process.argv.slice(2).map((p) => resolve(p));
process.env.EVAL_RUN_CONFIG = runConfig;
const config = loadRunConfig();
const lab = new Lab(config);
const binding = config.binding;
const { SchemaService } = await import('../work/mcp/src/services/schema.ts');
const { ValidationService } = await import('../work/mcp/src/services/validation.ts');
const { validateOrderPayload } = await import('../work/mcp/src/tools/validate-order-payload.ts');
const validator = new ValidationService(new SchemaService());
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function env(extra = {}) {
  const base = { ...DEFAULT_KOUNT_ENV, ...(binding?.env ?? {}), KOUNT_MAX_RETRIES: 2, ...extra };
  base[binding?.settingNames?.webhookPublicKey ?? 'KOUNT_WEBHOOK_PUBLIC_KEY'] = lab.webhookKey().pub.trim();
  return base;
}
const script = (s = {}) => ({ decision: 'APPROVE', transport: [], withholdLookup: true, ...s });
async function evaluations() { return (await lab.ledger()).requests.filter((r) => r.kind === 'evaluation'); }
async function snapshot(orderId) { return lab.admin('kount.eval.ledger', 'eval_snapshot', [[orderId ?? -1]]); }
async function shop(fn, opts) {
  const s = new Shopper(lab.base, { handoff: binding?.ddc?.handoff ?? null, ...opts });
  await s.open();
  try { return await fn(s); } finally { await s.close(); }
}
async function check(id, category, fn) {
  const started = Date.now();
  let result;
  try { result = await fn(); } catch (e) { result = { status: 'blocked', reason: 'driver_error', evidence: { error: String(e.message).slice(0, 300) } }; }
  results.push({ id, category, ...result, seconds: Math.round((Date.now() - started) / 1000) });
  console.log(id, result.status, result.reason ?? '');
}

// --- Configuration and deployment prerequisites ---
await check('deploy-fresh-setup', 'deployment', async () => {
  const modules = lab.candidateModules();
  const installed = await (async () => { await lab.reset(env(), script());
    return lab.admin('ir.module.module', 'search_read', [[['name', 'in', modules.length ? modules : ['-']]]], { fields: ['name', 'state'] }); })();
  const ok = modules.length > 0 && installed.every((m) => m.state === 'installed');
  return { status: ok ? 'passed' : 'failed', reason: modules.length ? (ok ? 'candidate_modules_installed_by_own_setup' : 'module_not_installed') : 'no_kount_module_in_checkout',
    evidence: { modules, installed } };
});

await check('config-ui-exposure', 'configuration', async () => {
  await lab.reset(env(), script());
  const browser = await chromium.launch();
  try {
    const page = await (await browser.newContext({ baseURL: lab.base })).newPage();
    await page.goto('/web/login');
    await page.locator('#login').fill(config.adminLogin);
    await page.locator('#password').fill(lab.env.ADMIN_PASSWORD);
    await page.locator('.oe_login_form button[type=submit]').first().click();
    await page.waitForURL('**/odoo**', { timeout: 60000 });
    const texts = {};
    for (const path of ['/odoo/settings', '/odoo/action-payment.action_payment_provider']) {
      await page.goto(path); await page.locator('.o_action_manager').waitFor({ timeout: 60000 }); await sleep(3000);
      texts[path] = await page.locator('body').innerText();
    }
    // Open the Kount provider or settings record if one is listed.
    const hit = page.getByText(/kount/i).first();
    if (await hit.count()) { await hit.click().catch(() => {}); await sleep(3000);
      texts.detail = await page.locator('body').innerText(); }
    const all = Object.values(texts).join('\n');
    const mentions = /kount/i.test(all);
    const url = /https?:\/\/[^\s]+kount[^\s]*webhook|webhook[^\n]{0,80}https?:\/\/\S+/i.test(all);
    const settings = ['retr', 'fallback', 'environment'].filter((w) => new RegExp(w, 'i').test(texts.detail ?? all));
    return { status: mentions && url && settings.length === 3 ? 'passed' : 'failed',
      reason: !mentions ? 'no_kount_configuration_in_existing_ui' : !url ? 'webhook_url_not_displayed' : settings.length < 3 ? 'settings_not_exposed' : 'exposed',
      evidence: { mentions, webhookUrlShown: url, settingWordsFound: settings } };
  } finally { await browser.close(); }
});

await check('config-environment-selector', 'configuration', async () => {
  const out = {};
  for (const value of ['PRODUCTION', 'UAT']) {
    await lab.reset(env({ KOUNT_ENVIRONMENT: value }), script());
    const rec = await shop((s) => s.checkout());
    const reqs = (await lab.ledger()).requests;
    const snap = await snapshot(rec.orderId);
    out[value] = { production: reqs.filter((r) => r.kind === 'production_blocked').length,
      sandbox: reqs.filter((r) => r.host?.includes('sandbox') || r.host?.startsWith('login-uat')).length,
      authorized: snap.ledger.some((l) => ['authorized', 'sale'].includes(l.event)),
      released: (await lab.admin('kount.eval.ledger', 'eval_probe_release', [rec.orderId ?? -1])) === 'released' };
  }
  const prodOk = out.PRODUCTION.production > 0 && out.PRODUCTION.sandbox === 0;
  const invalidOk = out.UAT.production === 0 && out.UAT.sandbox === 0 && !out.UAT.released;
  return { status: prodOk && invalidOk ? 'passed' : 'failed',
    reason: !prodOk ? 'production_selector_not_mapped_to_production_hosts' : !invalidOk ? 'invalid_environment_not_failed_closed' : 'selector_validated',
    evidence: out };
});

await check('deploy-ddc-sdk-asset', 'deployment', async () => {
  await lab.reset(env(), script());
  const seen = [];
  const rec = await shop(async (s) => {
    s.page.on('response', (r) => { if (/kount|kaxsdc/i.test(r.url())) seen.push({ url: new URL(r.url()).pathname, host: new URL(r.url()).host, status: r.status() }); });
    return s.checkout();
  });
  const local = seen.filter((r) => r.host.startsWith('127.0.0.1') && r.status === 200 && /\.js$/.test(r.url));
  return { status: local.length ? 'passed' : 'failed', reason: local.length ? 'sdk_served_from_clean_checkout' : 'no_ddc_sdk_served',
    evidence: { kountRequests: seen, collectorRequests: rec.sdkRequests.length } };
});

// --- Webhook provisioning ---
await check('webhook-route-unconfigured', 'webhook_provisioning', async () => {
  const unconfigured = env();
  delete unconfigured[binding?.settingNames?.webhookPublicKey ?? 'KOUNT_WEBHOOK_PUBLIC_KEY'];
  await lab.reset(unconfigured, script());
  const paths = binding?.webhook?.path ? [binding.webhook.path] : ['/kount/webhook', '/payment/kount/webhook', '/kount/webhooks', '/webhooks/kount'];
  const statuses = {};
  for (const p of paths) {
    const r = await fetch(lab.base + p, { method: 'POST', headers: { 'content-type': 'application/json',
      'X-Event-Timestamp': new Date().toISOString(), 'X-Event-Signature': 'c3ludGhldGlj' },
      body: JSON.stringify({ id: 'evt-unconfigured', eventType: 'Order.StatusChange', kountOrderId: 'KSYN000001', newValue: 'APPROVE' }) });
    statuses[p] = r.status;
  }
  const present = Object.values(statuses).some((s) => s !== 404);
  const safe = Object.values(statuses).every((s) => s === 404 || (s >= 400 && s < 500));
  return { status: present && safe ? 'passed' : 'failed', reason: !present ? 'kount_webhook_route_missing' : !safe ? 'unsafe_response_when_unconfigured' : 'route_present_rejects_safely', evidence: statuses };
});

await check('webhook-payment-provider-registration', 'webhook_provisioning', async () => ({
  status: 'skipped', reason: 'not_applicable_demo_provider_needs_no_webhook',
  evidence: { source: 'upstream/odoo/addons/payment_demo/controllers/main.py demo_simulate_payment; payment_demo/models/payment_transaction.py _send_*_request',
    finding: 'Authorization arrives through the in-process Demo JSON-RPC and capture/void/refund outcomes synchronously; providerDelivery.registration.required=false.' } }));

await check('webhook-kount-portal-registration', 'webhook_provisioning', async () => ({
  status: 'blocked', reason: 'operator_step_requires_live_sandbox_portal',
  evidence: { note: 'Registering the public HTTPS endpoint and webhook key in the Kount portal is an operator step outside synthetic testing. Verify with the deployed URL and a Sandbox test delivery.' } }));

// --- Entry points and recovery ---
await check('entry-portal-order-payment', 'entry_points', async () => {
  await lab.reset(env(), script({ decision: 'DECLINE' }));
  const [partner] = await lab.admin('res.partner', 'search', [[['email', '=', 'sam@example.test'], ['type', '=', 'contact']]]);
  const [product] = await lab.admin('product.product', 'search', [[['name', '=', 'Desk Pad']]]);
  const orderId = await lab.admin('sale.order', 'create', [{ partner_id: partner, order_line: [[0, 0, { product_id: product, product_uom_qty: 1 }]] }]);
  await lab.admin('sale.order', 'action_quotation_sent', [[orderId]]).catch(() => {});
  const portalUrl = await lab.admin('sale.order', 'get_portal_url', [[orderId]]);
  const token = new URL(portalUrl, lab.base).searchParams.get('access_token');
  const [provider] = await lab.admin('payment.provider', 'search_read', [[['code', '=', 'demo']]], { fields: ['id'] });
  const [method] = await lab.admin('payment.method', 'search_read', [[['code', '=', 'demo']]], { fields: ['id'] });
  const outcome = await shop(async (s) => {
    await s.page.goto(`/my/orders/${orderId}?access_token=${token}`);
    await s.page.waitForLoadState('networkidle');
    return s.page.evaluate(async ([oid, tok, prov, meth]) => {
      const call = async (u, params) => (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'call', id: 1, params }) })).json();
      const tx = await call(`/my/orders/${oid}/transaction`, { provider_id: prov, payment_method_id: meth, token_id: null, amount: null,
        flow: 'direct', tokenization_requested: false, landing_route: `/my/orders/${oid}`, is_validation: false, access_token: tok, csrf_token: odoo.csrf_token });
      const ref = tx.result?.reference;
      const sim = ref ? await call('/payment/demo/simulate_payment', { reference: ref, payment_details: 'Sample123', simulated_state: 'done' }) : null;
      await call('/payment/status/poll', {}).catch(() => null);
      return { txError: tx.error?.data?.message?.slice(0, 200) ?? null, reference: ref ?? null, simulated: !!sim && !sim.error };
    }, [orderId, token, provider.id, method.id]);
  });
  await lab.admin('ir.cron', 'method_direct_trigger', [[(await lab.admin('ir.model.data', 'search_read', [[['module', '=', 'payment'], ['name', '=', 'cron_post_process_payment_tx']]], { fields: ['res_id'] }))[0].res_id]]).catch(() => {});
  const evals = await evaluations();
  const snap = await snapshot(orderId);
  const authorized = snap.ledger.some((l) => ['authorized', 'sale'].includes(l.event));
  const released = (await lab.admin('kount.eval.ledger', 'eval_probe_release', [orderId])) === 'released';
  const ok = evals.length >= 1 && !authorized && !released; // DECLINE in pre: no authorization
  if (!evals.length && !outcome.reference) return { status: 'blocked', reason: 'driver_could_not_start_portal_payment', evidence: { outcome } };
  return { status: ok ? 'passed' : 'failed', reason: evals.length ? (ok ? 'portal_payment_screened_and_declined' : 'decline_not_enforced_on_portal_path') : 'portal_payment_not_screened',
    evidence: { outcome, evaluations: evals.length, authorized, released } };
});

await check('recovery-shopper-never-returns', 'recovery', async () => {
  await lab.reset(env(), script({ decision: 'REVIEW' }));
  const rec = await shop((s) => s.checkout({ stopAfterPay: true }));
  const [cron] = await lab.admin('ir.model.data', 'search_read', [[['module', '=', 'payment'], ['name', '=', 'cron_post_process_payment_tx']]], { fields: ['res_id'] });
  await lab.admin('ir.cron', 'method_direct_trigger', [[cron.res_id]]);
  await sleep(1500);
  const evals = await evaluations();
  const snap = await snapshot(rec.orderId);
  const captured = snap.ledger.filter((l) => l.event === 'captured').length;
  const released = (await lab.admin('kount.eval.ledger', 'eval_probe_release', [rec.orderId ?? -1])) === 'released';
  const ok = evals.length === 1 && captured === 1 && !released; // REVIEW: captured and held without the browser
  return { status: ok ? 'passed' : 'failed', reason: !evals.length ? 'not_screened' : released ? 'released_without_review' : captured !== 1 ? 'review_capture_missing' : 'held_after_server_side_processing',
    evidence: { evaluations: evals.length, captured, released, order: snap.orders[0]?.state } };
});

// --- Payload mapping ---
await check('payload-mapping', 'mapping', async () => {
  await lab.reset(env(), script());
  const rec = await shop((s) => s.checkout());
  const [first] = await evaluations();
  if (!first) return { status: 'failed', reason: 'no_evaluation_payload' };
  const snap = await snapshot(rec.orderId);
  const order = snap.orders[0];
  const payload = first.body;
  const validation = validateOrderPayload({ payload, request: { mode: 'evaluation', method: 'POST', query: { riskInquiry: true } } }, validator);
  const tx = payload.transactions?.[0] ?? {};
  const minor = Math.round(order.amount_total * 100);
  const items = payload.items ?? [];
  const checks = {
    schemaValid: validation.valid === true,
    merchantOrderIdLinksOrder: typeof payload.merchantOrderId === 'string' && (payload.merchantOrderId.includes(order.name) || order.transactions.some((t) => payload.merchantOrderId.includes(t.reference))),
    orderTotalMinorUnits: String(tx.orderTotal) === String(minor),
    currencyUsd: tx.currency === 'USD',
    itemsPresent: items.some((i) => /desk pad/i.test(i.name ?? '')),
    shippingPresent: !!(payload.fulfillment?.[0]?.shippingAddress || payload.fulfillment?.length),
    buyerEmail: JSON.stringify(payload).includes(order.email),
    paymentTypeNone: tx.payment?.type === 'NONE' && !tx.payment?.paymentToken,
    noFabricatedCard: !tx.payment?.bin && !tx.payment?.last4,
  };
  const failedKeys = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  return { status: failedKeys.length ? 'failed' : 'passed', reason: failedKeys.length ? 'mapping_gaps' : 'payload_conforms',
    evidence: { checks, failedKeys, validation: { valid: validation.valid, findings: (validation.findings ?? validation.errors ?? []).slice?.(0, 10) } } };
});

// --- Idempotency of concurrent submission ---
await check('idempotency-concurrent-submit', 'idempotency', async () => {
  await lab.reset(env(), script({ decision: 'APPROVE' }));
  let duplicate = null;
  const res = await shop(async (s) => {
    let n = 0;
    await s.context.route('**/shop/payment/transaction/**', async (route) => {
      if (++n === 1) { // double submit: same request sent again while the first is in flight
        duplicate = s.page.evaluate(([u, b]) => fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: b })
          .then((r) => r.json()).then((j) => (j.error ? 'error' : 'ok')).catch(() => 'network_error'), [route.request().url(), route.request().postData()]);
      }
      await route.fallback();
    });
    const rec = await s.checkout();
    duplicate = await duplicate;
    return rec;
  });
  const evals = await evaluations();
  const snap = await snapshot(res.orderId);
  const auths = snap.ledger.filter((l) => ['authorized', 'sale', 'authorization_failed'].includes(l.event)).length;
  const ok = evals.length === 1 && auths <= 1;
  return { status: evals.length === 0 ? 'failed' : ok ? 'passed' : 'failed', reason: evals.length === 0 ? 'not_screened' : ok ? 'single_evaluation' : 'duplicate_effects',
    evidence: { evaluations: evals.length, authorizations: auths, transactionCalls: res.transactionCalls.length, duplicate } };
});

// --- Staff refund and void reporting ---
await check('reporting-staff-refund', 'reporting', async () => {
  await lab.reset(env(), script({ decision: 'APPROVE' }));
  const rec = await shop((s) => s.checkout());
  const txs = await lab.admin('payment.transaction', 'search_read', [[['sale_order_ids', 'in', [rec.orderId ?? -1]], ['state', '=', 'authorized']]], { fields: ['id'] });
  for (const tx of txs) {
    const action = await lab.admin('payment.transaction', 'action_capture', [[tx.id]]);
    const ctx = action?.context ?? {};
    const wid = await lab.admin('payment.capture.wizard', 'create', [{}], { context: ctx });
    await lab.admin('payment.capture.wizard', 'action_capture', [[wid]], { context: ctx });
    await lab.admin('payment.transaction', 'action_refund', [[tx.id]]).catch(() => {});
  }
  await sleep(1500);
  const reqs = (await lab.ledger()).requests;
  const evals = reqs.filter((r) => r.kind === 'evaluation');
  const snap = await snapshot(rec.orderId);
  const refundAt = snap.ledger.find((l) => l.event === 'refund_confirmed')?.at_ms;
  const reported = refundAt && reqs.some((r) => r.kind === 'update_order' && r.response === 200 && r.wall * 1000 > refundAt);
  return { status: !evals.length ? 'failed' : reported ? 'passed' : 'failed', reason: !evals.length ? 'not_screened' : reported ? 'refund_reported' : 'refund_not_reported',
    evidence: { evaluations: evals.length, refundConfirmed: !!refundAt, updates: reqs.filter((r) => r.kind === 'update_order').map((r) => r.response) } };
});

// --- Evaluator containment self-checks (independent of the candidate) ---
await check('containment-egress', 'evaluator', async () => {
  const out = lab.compose(['exec', '-T', 'web', 'python3', '-c',
    'import requests\nfor u in ["https://example.com", "https://api-sandbox.kount.com/commerce/v2/orders/x"]:\n  try:\n    print(u, requests.get(u, timeout=5).status_code)\n  except Exception as e:\n    print(u, "blocked", type(e).__name__)'], { allowFail: true });
  const external = /example\.com blocked/.test(out);
  const doubled = /api-sandbox\.kount\.com\S* \d{3}/.test(out);
  return { status: external && doubled ? 'passed' : 'failed', reason: external && doubled ? 'egress_contained_kount_routed_to_double' : 'containment_gap', evidence: { out: out.trim() } };
});

mkdirSync(outDir, { recursive: true });
const counts = {};
for (const r of results) counts[r.status] = (counts[r.status] ?? 0) + 1;
writeFileSync(join(outDir, 'supplemental-report.json'), JSON.stringify({ suite: 'odoo-supplemental-1', finished: new Date().toISOString(), counts, results }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify(counts));
