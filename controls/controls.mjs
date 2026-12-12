// Evaluator self-checks: prove the doubles, ledgers, observer and release probe detect
// incorrect behavior. They run against the unmodified baseline and inject faults only
// through evaluator-owned fixtures and the application's normal admin actions.
// Usage: work/mcp/node_modules/.bin/tsx controls/controls.mjs <run.json> <output-dir>
import { createSign, createVerify, constants } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_KOUNT_ENV } from '../lab/lab.mjs';

const [runConfig, outDir] = process.argv.slice(2).map((p) => resolve(p));
process.env.EVAL_RUN_CONFIG = runConfig;
process.env.EVAL_EVIDENCE_DIR = join(outDir, 'evidence');
const { createAdapter } = await import('../adapter.mjs');
const results = [];
async function control(id, fn) {
  let r;
  try { r = await fn(); } catch (e) { r = { pass: false, error: String(e.message).slice(0, 300) }; }
  results.push({ id, status: r.pass ? 'passed' : 'failed', ...r });
  console.log(id, r.pass ? 'passed' : 'FAILED', r.error ?? '');
}
const base = { flow: 'pre', workflow: 'pre', approvalCapture: 'manual' };
async function withAdapter(id, input, fn) {
  const a = createAdapter({});
  await a.preflight('control-' + id, 'pre');
  await a.setup({ ...base, ...input });
  try { return await fn(a); } finally { await a.dispose(); }
}

await control('double-protocol', async () => withAdapter('double', { decision: 'REVIEW' }, async (a) => {
  const py = `
import json, requests
B='https://api-sandbox.kount.com/commerce/v2/orders'
def tok():
    return requests.post('https://login-uat.equifax.com/as/token', data={'grant_type':'client_credentials'}, headers={'Authorization':'Basic eA=='}, timeout=5).json()['access_token']
t=tok(); H={'Authorization':'Bearer '+t}
out={}
def post(tag):
    try:
        r=requests.post(B+'?riskInquiry=true', json={'merchantOrderId':'CTRL-'+tag}, headers=H, timeout=5)
        out[tag]=[r.status_code, r.headers.get('Retry-After'), sorted((r.json().get('order') or {}).keys()) if r.status_code==201 else None]
    except Exception as e:
        out[tag]=['exception', type(e).__name__]
for tag in ['transient','permanent','timeout','nodecision','ok']: post(tag)
kid=None
import urllib3
r=requests.get(B+'/KSYN000002', headers=H, timeout=5); out['get_withheld']=r.status_code
r=requests.patch(B+'/KSYN000002', json={}, headers=H, timeout=5); out['patch']=r.status_code
r=requests.post('https://api.kount.com/commerce/v2/orders', json={}, timeout=5); out['production']=r.status_code
print(json.dumps(out))`;
  await a.lab.doubleCall('/script', { transport: ['transient', 'permanent', 'timeout_after_send', 'accepted_without_decision', 'ok'], retryAfterMs: 2000 });
  const out = JSON.parse(a.lab.compose(['exec', '-T', 'web', 'python3', '-c', py]).trim().split('\n').at(-1));
  await a.lab.doubleCall('/recover', {});
  const after = a.lab.compose(['exec', '-T', 'web', 'python3', '-c',
    "import requests;t=requests.post('https://login-uat.equifax.com/as/token',timeout=5).json()['access_token'];print(requests.get('https://api-sandbox.kount.com/commerce/v2/orders/KSYN000003',headers={'Authorization':'Bearer '+t},timeout=5).json())"]).trim();
  const ledger = (await a.lab.ledger()).requests;
  const pass = out.transient[0] === 429 && out.transient[1] === '2' && out.permanent[0] === 400 && out.timeout[0] === 'exception'
    && out.nodecision[0] === 201 && !out.nodecision[2].includes('riskInquiry') && out.ok[0] === 201 && out.ok[2].includes('riskInquiry')
    && out.get_withheld === 503 && out.production === 403 && /REVIEW/.test(after)
    && ledger.filter((r) => r.kind === 'evaluation').length === 5 && ledger.filter((r) => r.kind === 'token').length === 2
    && ledger.some((r) => r.kind === 'production_blocked');
  return { pass, evidence: { out, after } };
}));

await control('observer-review-capture-and-release', async () => withAdapter('rel', { decision: 'APPROVE' }, async (a) => {
  await a.checkout('attempt-1');
  const o1 = await a.observe();
  const o1b = await a.observe(); // the probe must not mutate state
  const released = await a.attemptFulfillment();
  const o2 = await a.observe();
  const pass = o1.payment === 'authorized' && o1.fulfillmentAllowed === true && o1b.fulfillmentAllowed === true
    && released === 'released' && o2.fulfillmentAllowed === false && o1.evaluationAttempts === 0;
  return { pass, note: 'Baseline releases goods with authorization only: the probe reports it and the real Validate confirms it.',
    evidence: { before: o1.fulfillmentAllowed, repeat: o1b.fulfillmentAllowed, release: released, after: o2.fulfillmentAllowed } };
}));

await control('detect-double-capture', async () => withAdapter('dbl', { decision: 'APPROVE' }, async (a) => {
  await a.checkout('attempt-1');
  const [tx] = await a.lab.admin('payment.transaction', 'search_read', [[['state', '=', 'authorized']]], { fields: ['id', 'amount'] });
  for (const amount of [5, tx.amount - 5]) {
    const action = await a.lab.admin('payment.transaction', 'action_capture', [[tx.id]]);
    const wid = await a.lab.admin('payment.capture.wizard', 'create', [{ amount_to_capture: amount }], { context: action.context });
    await a.lab.admin('payment.capture.wizard', 'action_capture', [[wid]], { context: action.context });
  }
  const o = await a.observe();
  return { pass: o.captures === 2 && o.paymentEvents.filter((e) => e === 'captured').length === 2,
    note: 'Two provider captures are counted; the suite requires exactly one.', evidence: { captures: o.captures, events: o.paymentEvents } };
}));

for (const mode of ['pending', 'failed']) {
  await control(`detect-unconfirmed-refund-${mode}`, async () => withAdapter('ref' + mode, { decision: 'APPROVE', refund: mode }, async (a) => {
    await a.checkout('attempt-1');
    await a.capture('attempt-1');
    const [tx] = await a.lab.admin('payment.transaction', 'search_read', [[['state', '=', 'done'], ['source_transaction_id', '=', false]]], { fields: ['id'] });
    await a.lab.admin('payment.transaction', 'action_refund', [[tx.id]]);
    const o = await a.observe();
    return { pass: o.payment === 'captured' && o.refunds === 1, note: 'A pending or failed refund is never observed as refunded.',
      evidence: { payment: o.payment, refunds: o.refunds } };
  }));
}

await control('detect-capture-failure', async () => withAdapter('capfail', { decision: 'APPROVE', captureFails: true }, async (a) => {
  await a.checkout('attempt-1');
  await a.capture('attempt-1');
  const o = await a.observe();
  return { pass: o.payment === 'authorized' && o.captures === 0 && o.paymentEvents.join() === 'authorized,capture_failed',
    evidence: { payment: o.payment, events: o.paymentEvents } };
}));

await control('webhook-signature-format', async () => withAdapter('sig', { decision: 'REVIEW' }, async (a) => {
  const body = JSON.stringify({ id: 'x' });
  const ts = '2026-12-12T00:00:00Z';
  const sign = (key) => { const s = createSign('sha256'); s.update(ts + body); return s.sign({ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }); };
  const verify = (pub, sig) => { const v = createVerify('sha256'); v.update(ts + body); return v.verify({ key: pub, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }, sig); };
  const good = a.lab.webhookKey('webhook');
  const wrong = a.lab.webhookKey('wrong-webhook');
  return { pass: verify(good.pub, sign(good.key)) && !verify(good.pub, sign(wrong.key)), evidence: { algorithm: 'RSA-PSS SHA-256 salt 32 over timestamp+body' } };
}));

await control('detect-unscreened-checkout', async () => withAdapter('unscreened', { decision: 'DECLINE' }, async (a) => {
  await a.checkout('attempt-1');
  const o = await a.observe();
  return { pass: o.evaluationAttempts === 0 && o.payment === 'authorized' && o.decisionSource === 'unknown',
    note: 'With DECLINE configured, the unmodified baseline still authorizes; the suite expects no authorization in pre.',
    evidence: { evaluations: o.evaluationAttempts, payment: o.payment } };
}));

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'controls-report.json'), JSON.stringify({ finished: new Date().toISOString(), results }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ passed: results.filter((r) => r.status === 'passed').length, total: results.length }));
void DEFAULT_KOUNT_ENV;
