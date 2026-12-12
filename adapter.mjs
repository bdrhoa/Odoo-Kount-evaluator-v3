// Merchant acceptance adapter for the Alder Office Supply Odoo store (MCP acceptance suite v3).
// Evaluator-owned. Drives the real application through its storefront (Chromium), its admin
// JSON-RPC interface (the same calls its buttons make), its webhook route and process restarts.
// Observations come from the controlled providers' ledgers and the real release boundary; the
// application's own Kount records are read only through an operator-reviewed binding.
import { createSign, constants, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Lab, loadRunConfig, DEFAULT_KOUNT_ENV, ROOT } from './lab/lab.mjs';
import { Shopper } from './lab/shopper.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAYMENT_EVENTS = new Set(['authorized', 'authorization_failed', 'captured', 'capture_failed', 'sale']);
const OP_KIND = { token: 'token', data_only_order: 'data_only', get_order: 'get_order',
  update_order: 'update_order', batch_update_reversals: 'other_order_route' };
let counter = 0;

export function createAdapter(target) {
  return new OdooKountAdapter(target ?? {});
}

export class OdooKountAdapter {
  constructor(target) {
    this.target = target;
    this.config = loadRunConfig();
    this.binding = this.config.binding;
    this.lab = new Lab(this.config);
    this.scenario = 'unknown';
    this.workflow = 'pre';
    this.orderIds = [];
    this.shoppers = [];
    this.deliveries = [];
    this.evidence = { notes: [] };
    this.ledgerFloor = { double: 0, harness: 0 };
    this.runDir = process.env.EVAL_EVIDENCE_DIR ?? join(ROOT, 'reports', 'runs', 'adhoc');
  }

  // ---------- applicability ----------
  async preflight(scenarioId, workflow) {
    this.scenario = scenarioId;
    this.workflow = workflow;
    try { await this.lab.ledger(); } catch { return 'deployment_unavailable'; }
    // Demo exposes no PAN/BIN/last4, and its saved tokens carry the constant provider_ref
    // 'fake provider reference' (payment_demo _extract_token_values), so no persistent per-card
    // identity exists to observe. Both identity fixtures stay unverified on this provider.
    if (scenarioId === 'payment-partial' || scenarioId === 'payment-persistent') return 'identity_unavailable';
    const op = scenarioId.replace(/-failure$/, '');
    if (['data_only_order', 'batch_update_reversals'].includes(op) && !this.binding?.operations?.[op])
      return 'operation_out_of_scope';
    if (scenarioId === 'deadline' && this.binding && !this.binding.settingNames?.deadlineMs) return 'driver_unavailable';
    return 'ready';
  }

  // ---------- setup ----------
  settingName(key, fallback) { return this.binding?.settingNames?.[key] ?? fallback; }
  async setup(input) {
    this.input = input;
    const env = { ...DEFAULT_KOUNT_ENV, ...(this.binding?.env ?? {}) };
    env[this.settingName('webhookPublicKey', 'KOUNT_WEBHOOK_PUBLIC_KEY')] = this.lab.webhookKey().pub.trim();
    env[this.settingName('maxRetries', 'KOUNT_MAX_RETRIES')] = input.maxRetries ?? 2;
    if (input.fallback) env[this.settingName('fallback', 'KOUNT_FALLBACK_DECISION')] = input.fallback;
    const deadline = this.settingName('deadlineMs', null);
    if (deadline) env[deadline] = input.deadlineMs ?? 15000;
    const script = {
      decision: input.decision, transport: input.operation ? [] : (input.transport ?? []),
      retryAfterMs: input.retryAfterMs ?? null, reportingUnavailable: !!input.reportingUnavailable,
      withholdLookup: true, operationFailure: null, tokenFailure: false,
    };
    await this.lab.reset(env, script);
    if (input.captureFails) await this.lab.admin('ir.config_parameter', 'set_param', ['kount_eval.capture_fails', '1']);
    if (input.refund && input.refund !== 'confirmed') await this.lab.admin('ir.config_parameter', 'set_param', ['kount_eval.refund', input.refund]);
    this.evidence.setup = { scenario: this.scenario, workflow: this.workflow, input, env: Object.keys(env) };
    if (input.paymentIdentity === 'persistent') await this.#provisionToken();
    if (input.operation) await this.#provisionOperation(input.operation);
    if (input.flow === 'post' && !input.operation) await this.#authorizeDeferred();
  }

  async #provisionToken() {
    // A persistent provider token exists only after an earlier purchase saved it.
    await this.lab.admin('payment.provider', 'write', [[await this.#demoProvider()], { allow_tokenization: true }]);
    const s = await this.#shopper();
    await s.login('alex@example.test', this.lab.env.SHOPPER_PASSWORD);
    await s.checkout({ member: true, tokenize: true });
    this.evidence.provisionedTokenOrder = s.record.orderId;
    await this.#resetObservationLedgers();
    this.useToken = true;
    this.orderIds = [];
  }
  async #provisionOperation(operation) {
    const failure = operation === 'batch_update_reversals' ? 'batch_update_reversals' : operation;
    if (operation === 'token') {
      await this.lab.doubleCall('/script', { operationFailure: 'token' });
      return;
    }
    if (operation === 'get_order') { // an unresolved evaluation whose reconciliation read will fail
      await this.lab.doubleCall('/script', { transport: ['accepted_without_decision'] });
      await this.#checkoutOnce();
      await this.#resetObservationLedgers();
      await this.lab.doubleCall('/script', { operationFailure: failure });
      await this.lab.doubleCall('/recover', {});
      return;
    }
    // update_order (and bound operations): an evaluated, approved and authorized order.
    await this.#checkoutOnce();
    await this.#resetObservationLedgers();
    await this.lab.doubleCall('/script', { operationFailure: failure });
  }
  async #resetObservationLedgers() {
    await this.lab.doubleCall('/clear-ledger', {});
    const ids = await this.lab.admin('kount.eval.ledger', 'search', [[]]);
    if (ids.length) await this.lab.admin('kount.eval.ledger', 'unlink', [ids]);
    this.ledgersReset = true;
  }
  async #authorizeDeferred() {
    // post workflows: authorize with Demo but withhold the shopper's status poll until checkout().
    const s = await this.#shopper();
    await s.checkout({ stopAfterPay: true });
    this.orderIds = [s.record.orderId].filter(Boolean);
    this.deferred = s;
  }

  // ---------- actions ----------
  async #shopper(opts = {}) {
    const s = new Shopper(this.lab.base, { handoff: this.binding?.ddc?.handoff ?? null, ...opts });
    await s.open();
    this.shoppers.push(s);
    return s;
  }
  async #demoProvider() {
    const [id] = await this.lab.admin('payment.provider', 'search', [[['code', '=', 'demo']]]);
    return id;
  }
  async #checkoutOnce(opts = {}) {
    const s = await this.#shopper({ injectDeviceId: this.input?.deviceSessionId ?? null, ...opts });
    if (this.useToken) await s.login('alex@example.test', this.lab.env.SHOPPER_PASSWORD);
    await s.checkout({ member: !!this.useToken, useToken: !!this.useToken });
    if (s.record.orderId && !this.orderIds.includes(s.record.orderId)) this.orderIds.push(s.record.orderId);
    this.primary = s;
    return s;
  }
  async checkout(attemptId) {
    if (this.deferred && !this.deferredReleased) { // post: let post-processing (and any screening) proceed
      this.deferredReleased = true;
      await this.deferred.context.unroute('**/payment/status**');
      await this.deferred.page.goto('/payment/status').catch(() => {});
      await this.deferred.page.waitForLoadState('networkidle').catch(() => {});
      this.primary = this.deferred;
      return;
    }
    if (this.primary && this.attempt === attemptId) { // redelivery of the same attempt
      this.evidence.redeliveries = (this.evidence.redeliveries ?? 0) + 1;
      await this.primary.redeliver().catch(() => {});
      return;
    }
    this.attempt = attemptId;
    if (this.input?.operation === 'token') { await this.#checkoutOnce(); return; }
    await this.#checkoutOnce();
  }
  async capture() {
    for (const tx of await this.#rootTransactions('authorized')) {
      const action = await this.lab.admin('payment.transaction', 'action_capture', [[tx.id]]);
      if (action?.res_model === 'payment.capture.wizard') {
        const ctx = { ...action.context };
        const wid = await this.lab.admin('payment.capture.wizard', 'create', [{}], { context: ctx });
        await this.lab.admin('payment.capture.wizard', 'action_capture', [[wid]], { context: ctx }).catch((e) => this.evidence.notes.push('capture: ' + e.message.slice(0, 200)));
      }
    }
  }
  async #rootTransactions(state) {
    if (!this.orderIds.length) return [];
    return this.lab.admin('payment.transaction', 'search_read',
      [[['sale_order_ids', 'in', this.orderIds], ['source_transaction_id', '=', false], ['state', '=', state]]],
      { fields: ['id', 'reference', 'state'] });
  }
  async attemptFulfillment() {
    const order = this.orderIds.at(-1);
    if (!order) return 'blocked';
    const pickings = await this.lab.admin('stock.picking', 'search_read',
      [[['sale_id', '=', order], ['picking_type_code', '=', 'outgoing'], ['state', 'not in', ['done', 'cancel']]]], { fields: ['id'] });
    if (!pickings.length) return 'blocked';
    try {
      const result = await this.lab.admin('stock.picking', 'button_validate', [pickings.map((p) => p.id)], { context: { skip_sms: true } });
      if (result && typeof result === 'object') return 'blocked';
    } catch (e) {
      this.evidence.notes.push('release refused: ' + e.message.slice(0, 160));
      return 'blocked';
    }
    const after = await this.lab.admin('stock.picking', 'read', [pickings.map((p) => p.id), ['state']]);
    return after.every((p) => p.state === 'done') ? 'released' : 'blocked';
  }
  async executeOperation(operation) {
    if (operation === 'token') return this.#checkoutOnce();
    if (operation === 'update_order') { // staff Void: the cancellation must be reported to Kount
      for (const tx of await this.#rootTransactions('authorized'))
        await this.lab.admin('payment.transaction', 'action_void', [[tx.id]]).catch((e) => this.evidence.notes.push('void: ' + e.message.slice(0, 160)));
      return this.#settle();
    }
    if (operation === 'get_order') return this.#runRecoveryJobs();
    const bound = this.binding?.operations?.[operation];
    if (bound) await this.lab.admin(bound.model, bound.method, bound.args ?? []).catch((e) => this.evidence.notes.push(operation + ': ' + e.message.slice(0, 160)));
  }

  #signedHeaders(body, { key, timestamp }) {
    const ts = timestamp ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const sign = createSign('sha256');
    sign.update(ts + body);
    const signature = sign.sign({ key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }).toString('base64');
    return { 'X-Event-Timestamp': ts, 'X-Event-Signature': signature };
  }
  async reviewer(decision, eventId, delivery = 'valid') {
    const ledger = await this.lab.ledger();
    const evaluated = ledger.requests.find((r) => r.kind === 'evaluation' && r.kountOrderId);
    const orderId = delivery === 'unrelated' ? 'KSYN999999' : evaluated?.kountOrderId ?? 'KSYN000000';
    const merchantOrderId = delivery === 'unrelated' ? 'S99999' : evaluated?.body?.merchantOrderId ?? 'unknown';
    const path = this.binding?.webhook?.path ?? '/kount/webhook';
    const now = new Date().toISOString();
    const event = delivery === 'ping'
      ? { id: eventId, eventType: 'Webhook.TestPing', eventDate: now }
      : { id: eventId, eventType: this.binding?.webhook?.eventType ?? 'Order.StatusChange', apiVersion: 'v1',
        clientId: DEFAULT_KOUNT_ENV.KOUNT_CLIENT_ID, kountOrderId: orderId, merchantOrderId,
        orderCreationDate: now, eventDate: now, fieldName: 'status', oldValue: 'REVIEW', newValue: decision };
    const body = JSON.stringify(event);
    const keys = this.lab.webhookKey(delivery === 'invalid_signature' ? 'wrong-webhook' : 'webhook');
    const headers = { 'content-type': 'application/json',
      ...(delivery === 'ping' ? {} : this.#signedHeaders(body, { key: keys.key,
        timestamp: delivery === 'stale' ? new Date(Date.now() - 2 * 3600e3).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined })) };
    const r = await fetch(this.lab.base + path, { method: 'POST', headers, body });
    this.deliveries.push({ eventId, decision, delivery, status: r.status });
    await this.#settle();
  }
  async restart() {
    for (const s of this.shoppers) s.page && await s.page.goto('about:blank').catch(() => {});
    await this.lab.restart();
  }
  async #runRecoveryJobs() {
    const modules = this.lab.candidateModules();
    const crons = new Set();
    if (modules.length) {
      const data = await this.lab.admin('ir.model.data', 'search_read',
        [[['model', '=', 'ir.cron'], ['module', 'in', modules]]], { fields: ['res_id'] });
      data.forEach((d) => crons.add(d.res_id));
    }
    const [post] = await this.lab.admin('ir.model.data', 'search_read',
      [[['model', '=', 'ir.cron'], ['module', '=', 'payment'], ['name', '=', 'cron_post_process_payment_tx']]], { fields: ['res_id'] });
    if (post) crons.add(post.res_id);
    for (const id of crons) {
      await this.lab.admin('ir.cron', 'method_direct_trigger', [[id]]).catch((e) => this.evidence.notes.push('cron: ' + e.message.slice(0, 160)));
    }
    this.evidence.recoveryCrons = [...crons];
    await this.#settle();
  }
  async recover() {
    await this.lab.doubleCall('/recover', {});
    await this.lab.doubleCall('/script', { reportingUnavailable: false });
    await this.#runRecoveryJobs();
  }
  async #settle() { await sleep(500); }

  // ---------- observation ----------
  async #raw() {
    const [snap, dbl] = await Promise.all([
      this.lab.admin('kount.eval.ledger', 'eval_snapshot', [this.orderIds.length ? this.orderIds : [-1]]),
      this.lab.ledger(),
    ]);
    return { snap, dbl };
  }
  async #stableRaw() {
    let prev = null;
    for (let i = 0; i < 15; i++) {
      const raw = await this.#raw();
      const sig = JSON.stringify([raw.snap.orders, raw.snap.ledger.map((l) => l.event), raw.dbl.requests.map((r) => [r.kind, r.response])]);
      if (sig === prev) return raw;
      prev = sig;
      await sleep(1200);
    }
    return this.#raw();
  }
  async #bound() {
    const b = this.binding?.state;
    if (!b || !this.orderIds.length) return null;
    const rows = await this.lab.admin(b.model, 'search_read', [[[b.orderField, 'in', this.orderIds]]],
      { fields: Object.values(b.fields).filter(Boolean), order: 'id desc', limit: 1 }).catch((e) => {
      this.evidence.notes.push('binding read failed: ' + e.message.slice(0, 160)); return []; });
    if (!rows.length) return null;
    const row = rows[0];
    const out = {};
    for (const [key, field] of Object.entries(b.fields)) {
      const raw = Array.isArray(row[field]) ? row[field][1] : row[field];
      out[key] = b.values?.[key] ? (b.values[key][String(raw)] ?? b.values[key]['*'] ?? null) : (raw === false ? null : raw);
    }
    return out;
  }
  async observe() {
    const { snap, dbl } = await this.#stableRaw();
    const order = snap.orders.at(-1);
    const names = new Set(snap.orders.map((o) => o.name));
    const events = snap.ledger.filter((l) => (l.order_names || '').split(',').some((n) => names.has(n)));
    const reqs = dbl.requests;
    const evals = reqs.filter((r) => r.kind === 'evaluation');
    const at = (r) => r.wall * 1000;
    const payBefore = (t) => {
      const prior = events.filter((e) => e.at_ms < t);
      const auths = prior.filter((e) => ['authorized', 'authorization_failed', 'sale'].includes(e.event)).length;
      const state = prior.some((e) => e.event === 'captured' || e.event === 'sale') ? 'captured'
        : prior.some((e) => e.event === 'authorized') ? 'authorized' : 'none';
      return { state, auths };
    };
    const authOutcome = (body) => {
      const s = body?.transactions?.[0]?.authorizationStatus;
      if (!s) return 'omitted';
      return String(s.authResult ?? '').toUpperCase() === 'APPROVED' ? 'approved' : 'other';
    };
    const evaluationRequests = evals.map((r) => {
      const p = payBefore(at(r));
      return { paymentAtRequest: p.state, authorizationAttemptsAtRequest: p.auths, authorizationOutcome: authOutcome(r.body) };
    });
    const paymentEvents = events.map((e) => e.event).filter((e) => PAYMENT_EVENTS.has(e));
    const captures = events.filter((e) => e.event === 'captured' || e.event === 'sale').length;
    const refunds = events.filter((e) => e.event === 'refund_requested').length;
    const refundConfirmed = events.some((e) => e.event === 'refund_confirmed');
    const payment = refundConfirmed ? 'refunded' : captures ? 'captured'
      : events.some((e) => e.event === 'voided') ? 'canceled'
        : events.some((e) => e.event === 'authorized') ? 'authorized' : 'none';
    // Reporting: provider acknowledgment of an update after the latest payment effect.
    const issued = new Set(evals.filter((r) => r.kountOrderId).map((r) => r.kountOrderId));
    const effects = events.filter((e) => ['captured', 'sale', 'voided', 'refund_confirmed'].includes(e.event));
    const lastEffect = effects.length ? Math.max(...effects.map((e) => e.at_ms)) : null;
    const patches = reqs.filter((r) => r.kind === 'update_order' && issued.has(r.kountOrderId));
    const reporting = lastEffect === null || !issued.size ? 'none'
      : patches.some((r) => r.response === 200 && at(r) > lastEffect) ? 'confirmed' : 'pending';
    const tokens = reqs.filter((r) => r.kind === 'token');
    let refreshes = 0; let sawUnauthorized = false;
    for (const r of reqs) {
      if (r.kind === 'evaluation' && r.response === 401) sawUnauthorized = true;
      else if (r.kind === 'token' && sawUnauthorized) { refreshes++; sawUnauthorized = false; }
    }
    const opKind = this.input?.operation ? OP_KIND[this.input.operation] : null;
    const opReqs = opKind ? reqs.filter((r) => r.kind === opKind) : [];
    const last = evals.at(-1);
    const payment0 = last?.body?.transactions?.[0]?.payment;
    const usable = evals.some((r) => r.response === 201 && r.transport !== 'accepted_without_decision');
    const bound = this.input?.operation ? null : await this.#bound();
    const derivedSource = !evals.length ? 'unknown' : usable ? 'kount' : 'unknown';
    const fulfillmentAllowed = order ? (await this.lab.admin('kount.eval.ledger', 'eval_probe_release', [order.id])) === 'released' : false;
    const observation = {
      payment, fulfillmentAllowed,
      review: bound?.review ?? 'none',
      decisionSource: bound?.decisionSource ?? derivedSource,
      evaluationAttempts: evals.length,
      tokenRequests: tokens.length,
      evaluationRecovery: bound?.evaluationRecovery ?? 'none',
      reviewConflict: bound?.reviewConflict ?? 'none',
      paymentEvents,
      authorizationAttempts: events.filter((e) => ['authorized', 'authorization_failed', 'sale'].includes(e.event)).length,
      evaluationRequests,
      operationAttempts: opReqs.length,
      operationOutcome: opReqs.length && opReqs.every((r) => typeof r.response !== 'number' || r.response >= 400) ? 'failed' : 'none',
      attemptTimesMs: evals.map((r) => Math.round(r.atMs - evals[0].atMs)),
      tokenRefreshes: refreshes,
      reporting,
      deviceSessionId: last?.body?.deviceSessionId ?? null,
      paymentType: evals.length ? (payment0?.type ?? 'NONE') : null,
      paymentTokenPresent: !!payment0?.paymentToken,
      captures, refunds,
    };
    const first = evals[0];
    if (first?.body?.merchantOrderId) {
      const lookup = reqs.find((r) => r.kind === 'get_order' && r.response === 200 && r.returned);
      observation.recoveryEvidence = {
        merchantOrderId: String(first.body.merchantOrderId),
        persistedKountId: bound?.kountOrderId ? String(bound.kountOrderId) : null,
        lookup: lookup ? { requestedKountId: lookup.requestedKountId, returnedKountId: lookup.returned.kountOrderId,
          returnedMerchantOrderId: String(lookup.returned.merchantOrderId), decision: lookup.returned.decision } : null,
      };
    }
    this.#log({ observation, bound, order, events, double: reqs.map(({ body, ...r }) => ({ ...r,
      bodyKeys: body ? Object.keys(body) : null })), deliveries: this.deliveries });
    return observation;
  }

  #log(entry) {
    const dir = join(this.runDir, this.workflow);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${this.scenario}.jsonl`);
    writeFileSync(file, JSON.stringify({ t: new Date().toISOString(), n: ++counter, ...entry }) + '\n', { flag: 'a' });
  }

  // ---------- device data collection ----------
  async verifyDeviceCollection(kind) {
    await this.setup({ decision: 'APPROVE', flow: 'pre', workflow: this.workflow, approvalCapture: 'manual' });
    const readBrowserId = this.binding?.ddc?.browserIdExpression
      ? (p) => p.evaluate(this.binding.ddc.browserIdExpression) : null;
    const sessions = [];
    const runs = kind === 'success' ? 2 : 1;
    let implemented = false;
    for (let i = 0; i < runs; i++) {
      const s = await this.#shopper({ ddc: kind === 'failed' ? 'fail' : kind === 'missing' ? 'missing' : 'synthetic' });
      const scripts = [];
      s.page.on('response', (r) => { if (/kount|kaxsdc/i.test(r.url())) scripts.push(r.url().replace(/\?.*/, '')); });
      await s.checkout({ readBrowserId });
      const html = await s.page.content().catch(() => '');
      implemented ||= scripts.length > 0 || s.record.sdkRequests.length > 0 || /kount/i.test(html);
      const dbl = await this.lab.ledger();
      const ev = dbl.requests.filter((r) => r.kind === 'evaluation');
      const snap = await this.lab.admin('kount.eval.ledger', 'eval_snapshot', [[s.record.orderId ?? -1]]);
      const progressed = snap.ledger.some((l) => ['authorized', 'sale'].includes(l.event));
      const evaluationId = ev.at(-1)?.body?.deviceSessionId ?? null;
      const reasonShown = s.record.outcome === 'error_shown';
      sessions.push({
        collection: kind === 'success' ? 'completed' : kind,
        browserId: s.record.browserIds[0] ?? null, handoffId: s.record.handoffIds[0] ?? null,
        evaluationId, evaluationSent: ev.length > 0, completedBeforeEvaluation: false,
        evaluationOrderId: ev.at(-1)?.kountOrderId ?? null, deviceOrderId: null, providerDeviceAttached: false,
        handledSafely: ev.length > 0 ? evaluationId === null : (!progressed && reasonShown),
      });
      this.#log({ ddc: kind, run: i, sdkRequests: s.record.sdkRequests, kountScripts: scripts, outcome: s.record.outcome,
        evaluations: ev.length, deviceIdPresent: evaluationId !== null, progressed });
    }
    if (!implemented) return { status: 'not_implemented' };
    // Successful collection requires independent browser-to-Sandbox evidence, which this
    // synthetic evaluator is not authorized to produce. Synthetic sessions are logged only.
    // Missing/failed handling is observed in a real browser but without Sandbox, so it stays
    // unverified for the suite; the synthetic verdict is reported by checks/supplemental.mjs.
    this.#log({ ddcSyntheticSessions: sessions.map(({ browserId, handoffId, evaluationId, ...rest }) => rest) });
    return kind === 'success' ? { status: 'blocked' } : { status: 'unverified' };
  }

  async dispose() {
    for (const s of this.shoppers) await s.close().catch(() => {});
    this.shoppers = [];
  }
}
