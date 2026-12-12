// Drives the storefront exactly as a shopper does, in a real Chromium session.
// Records the browser's own payment requests so a later "redelivery" can replay them.
import { chromium } from 'playwright';

const KOUNT_SDK_HOSTS = /kaxsdc\.com|kount\.net|kount\.com/i;

export class Shopper {
  constructor(base, { ddc = 'synthetic', handoff = null, injectDeviceId = null, log = () => {} } = {}) {
    this.base = base;
    this.ddc = ddc; // synthetic: stub external collector; fail: abort collector; missing: strip handoff
    this.handoff = handoff; // binding: { rpcParam } naming where the client hands the device id to the server
    this.injectDeviceId = injectDeviceId;
    this.log = log;
    this.record = { transactionCalls: [], simulateCalls: [], sdkRequests: [], pageErrors: [], orderId: null,
      handoffIds: [], browserIds: [] };
  }
  async open() {
    this.browser = await chromium.launch();
    this.context = await this.browser.newContext({ baseURL: this.base });
    this.page = await this.context.newPage();
    // Never let the browser reach a real Kount collector. Synthetic only.
    await this.context.route(KOUNT_SDK_HOSTS, (route) => {
      this.record.sdkRequests.push(route.request().url().replace(/\?.*/, ''));
      if (this.ddc === 'fail') return route.abort('connectionfailed');
      return route.fulfill({ status: 204, body: '' });
    });
    await this.context.route('**/shop/payment/transaction/**', (route) => this.#transaction(route));
    await this.context.route('**/my/orders/*/transaction', (route) => this.#transaction(route));
    await this.context.route('**/payment/transaction', (route) => this.#transaction(route));
    this.page.on('request', (req) => {
      if (req.url().endsWith('/payment/demo/simulate_payment')) this.record.simulateCalls.push(req.postDataJSON());
    });
    this.page.on('pageerror', (e) => this.record.pageErrors.push(String(e.message).slice(0, 200)));
  }
  async #transaction(route) {
    const req = route.request();
    let body = req.postDataJSON();
    const m = req.url().match(/\/(?:transaction|orders)\/(\d+)/);
    if (m) this.record.orderId = Number(m[1]);
    const params = body?.params ?? {};
    if (this.handoff?.rpcParam) {
      const value = params[this.handoff.rpcParam];
      if (value) this.record.handoffIds.push(value);
      if (this.injectDeviceId) params[this.handoff.rpcParam] = this.injectDeviceId;
      if (this.ddc === 'missing') delete params[this.handoff.rpcParam];
      body = { ...body, params };
    }
    const response = await route.fetch({ postData: JSON.stringify(body) });
    let json = null;
    try { json = await response.json(); } catch {}
    this.record.transactionCalls.push({ url: req.url(), body, result: json?.result ?? null,
      error: json?.error ? (json.error.data?.message || json.error.message || 'error').slice(0, 300) : null });
    await route.fulfill({ response, body: JSON.stringify(json) });
  }
  async close() { await this.browser?.close(); }

  async login(email, password) {
    const p = this.page;
    await p.goto('/web/login');
    await p.locator('#login').fill(email);
    await p.locator('#password').fill(password);
    await p.locator('.oe_login_form button[type=submit]').first().click();
    await p.waitForURL((u) => !u.pathname.includes('/web/login'));
  }

  /** Guest or signed-in checkout of one Desk Pad with Ground shipping, paid with Demo. */
  async checkout({ member = false, status = 'done', tokenize = false, useToken = false, readBrowserId = null, stopAfterPay = false } = {}) {
    const p = this.page;
    const body = p.locator('body');
    await p.goto('/shop');
    await p.waitForFunction(() => document.body.getAttribute('is-ready') === 'true', null, { timeout: 60000 });
    await p.getByText('Desk Pad', { exact: true }).first().click();
    await p.waitForLoadState('networkidle');
    await p.waitForFunction(() => document.body.getAttribute('is-ready') === 'true', null, { timeout: 60000 });
    await p.locator('#add_to_cart').click();
    await p.getByText('View cart', { exact: true }).first().waitFor();
    await p.goto('/shop/cart');
    await p.waitForLoadState('networkidle');
    await p.locator('[name=website_sale_main_button]:visible').click();
    if (!member) {
      await p.waitForURL('**/shop/address**');
      await p.waitForLoadState('networkidle');
      await p.locator('select[name=country_id]').selectOption({ label: 'United States' });
      await p.locator('select[name=state_id]').selectOption({ label: 'Idaho' });
      const email = `shopper-${Date.now()}@example.test`;
      for (const [k, v] of Object.entries({ name: 'Casey Birch', street: '11 Sample Rd', email,
        phone: '208-555-0143', city: 'Boise', zip: '83702' })) {
        const f = p.locator(`input[name=${k}]:visible`);
        if (await f.count() && await f.isEditable()) await f.fill(v);
      }
      await p.locator('[name=website_sale_main_button]:visible').click();
      await p.waitForURL('**/shop/checkout**');
    }
    await p.waitForLoadState('networkidle');
    await p.getByText('Ground', { exact: true }).first().click();
    await p.waitForLoadState('networkidle');
    await p.locator('[name=website_sale_main_button]:visible').click();
    await p.waitForURL('**/shop/payment**');
    await p.waitForLoadState('networkidle');
    await p.waitForFunction(() => document.body.getAttribute('is-ready') === 'true', null, { timeout: 60000 });
    if (readBrowserId) this.record.browserIds.push(await readBrowserId(p).catch(() => null));
    if (useToken) {
      await p.locator('input[name=o_payment_radio][data-payment-option-type=token]').first().check({ force: true });
    } else {
      const demo = p.locator('input[name=o_payment_radio][data-provider-code=demo][data-payment-option-type=payment_method]');
      if (await demo.count() && !(await demo.first().isChecked())) await demo.first().check({ force: true });
      await p.locator('#customer_input').fill('Sample123');
      await p.locator('#simulated_payment_state').selectOption(status);
    }
    if (tokenize) {
      const box = p.locator('[name=o_payment_tokenize_checkbox]:visible');
      if (await box.count()) await box.check();
    }
    if (stopAfterPay) { // shopper closes the tab right after paying: never polls /payment/status
      await this.context.route('**/payment/status**', (r) => r.abort());
    }
    await p.getByText('Pay now', { exact: true }).first().click();
    const outcome = await Promise.race([
      p.waitForURL(/\/shop\/confirmation|\/payment\/status/, { timeout: 60000 }).then(() => 'navigated'),
      p.locator('.modal-dialog, .o_payment_error, .alert-danger').first().waitFor({ timeout: 60000 }).then(() => 'error_shown'),
    ]).catch(() => 'timeout');
    if (outcome === 'navigated' && !stopAfterPay) {
      await p.waitForURL(/\/shop\/confirmation/, { timeout: 30000 }).catch(() => {});
      await p.waitForLoadState('networkidle').catch(() => {});
    }
    this.record.outcome = outcome;
    this.record.finalPath = new URL(p.url()).pathname;
    this.record.visibleText = (await body.innerText().catch(() => '')).slice(0, 4000);
    return this.record;
  }

  /** Redelivery of the same attempt: replay the browser's recorded payment requests. */
  async redeliver() {
    const p = this.page;
    const results = [];
    const call = (url, params) => p.evaluate(async ([u, prm]) => {
      const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'call', id: 1, params: prm }) });
      return r.json().catch(() => null);
    }, [url, params]);
    for (const sim of this.record.simulateCalls) results.push(await call('/payment/demo/simulate_payment', sim.params));
    const tx = this.record.transactionCalls[0];
    if (tx) results.push(await call(new URL(tx.url).pathname, tx.body.params));
    results.push(await call('/payment/status/poll', {}).catch(() => null));
    return results;
  }
}
