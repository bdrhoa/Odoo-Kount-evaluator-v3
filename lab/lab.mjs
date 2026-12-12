// Isolated lab for one application checkout. Evaluator-owned; never writes into the checkout.
// The application's own docker-compose.yml and setup scripts are used unchanged, with an
// evaluator override that adds the Kount double, the provider-ledger harness and egress controls.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, cpSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const KOUNT_HOSTS = ['login-uat.equifax.com', 'api-sandbox.kount.com', 'login.equifax.com', 'api.kount.com'];
export const DEFAULT_KOUNT_ENV = {
  KOUNT_ENVIRONMENT: 'SANDBOX',
  KOUNT_CLIENT_ID: 'synthetic-evaluator-client',
  KOUNT_API_KEY: 'synthetic-evaluator-api-key',
  KOUNT_MERCHANT_ID: '900900',
  KOUNT_CHANNEL: 'DEFAULT',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function loadRunConfig(path = process.env.EVAL_RUN_CONFIG) {
  if (!path) throw new Error('EVAL_RUN_CONFIG is required');
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Create a lab directory with credentials, certificates and compose override. */
export function prepareLab({ name, app, port, controlPort, binding }) {
  const dir = join(ROOT, 'work', 'labs', name);
  mkdirSync(join(dir, 'certs'), { recursive: true, mode: 0o700 });
  const project = `odoo19-kount-eval-${name}-${randomBytes(4).toString('hex')}`;
  const certs = join(dir, 'certs');
  if (!existsSync(join(certs, 'ca.pem'))) {
    const ssl = (...args) => execFileSync('openssl', args, { cwd: certs, stdio: 'pipe' });
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-subj', '/CN=Kount Evaluator Test CA',
      '-keyout', 'ca.key', '-out', 'ca.pem');
    writeFileSync(join(certs, 'san.cnf'),
      `subjectAltName=${KOUNT_HOSTS.map((h) => 'DNS:' + h).join(',')}\nbasicConstraints=CA:FALSE\n`);
    ssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=api-sandbox.kount.com', '-keyout', 'leaf.key', '-out', 'leaf.csr');
    ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '30',
      '-extfile', 'san.cnf', '-out', 'leaf.pem');
    for (const label of ['webhook', 'wrong-webhook']) {
      const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      writeFileSync(join(certs, label + '.pub.pem'), publicKey.export({ type: 'spki', format: 'pem' }));
      writeFileSync(join(certs, label + '.key.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    }
  }
  const secret = () => randomBytes(16).toString('hex');
  const env = {
    COMPOSE_PROJECT_NAME: project,
    DB_PASSWORD: secret(), ADMIN_PASSWORD: secret(), SHOPPER_PASSWORD: secret(),
    PORT: String(port),
  };
  writeFileSync(join(dir, 'lab.env'), Object.entries(env).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });
  // Application config is copied and only the addons path is extended.
  const conf = readFileSync(join(app, 'config/odoo.conf'), 'utf8')
    .replace(/^addons_path\s*=\s*(.*)$/m, (_, p) => `addons_path = ${p},/mnt/eval-addons`);
  writeFileSync(join(dir, 'eval.conf'), conf);
  writeFileSync(join(dir, 'kount.env'), '');
  const override = `services:
  web:
    env_file: [${JSON.stringify(join(dir, 'kount.env'))}]
    environment:
      ODOO_RC: /etc/odoo/eval.conf
      REQUESTS_CA_BUNDLE: /etc/kount-eval/ca.pem
      SSL_CERT_FILE: /etc/kount-eval/ca.pem
      HTTPS_PROXY: http://127.0.0.1:9
      HTTP_PROXY: http://127.0.0.1:9
      https_proxy: http://127.0.0.1:9
      http_proxy: http://127.0.0.1:9
      NO_PROXY: ${[...KOUNT_HOSTS, 'localhost', '127.0.0.1', 'db'].join(',')}
      no_proxy: ${[...KOUNT_HOSTS, 'localhost', '127.0.0.1', 'db'].join(',')}
    volumes:
      - ${join(ROOT, 'addons')}:/mnt/eval-addons:ro
      - ${join(dir, 'eval.conf')}:/etc/odoo/eval.conf:ro
      - ${join(certs, 'ca.pem')}:/etc/kount-eval/ca.pem:ro
    depends_on: [kountdouble]
  kountdouble:
    image: odoo:19.0@sha256:bbd1adfd309c51fe0f37bb5393cd7af7daf4b0618abffefea7809659a33d73a0
    user: root
    entrypoint: ["python3", "-u", "/double/kount_double.py", "/certs/leaf.pem", "/certs/leaf.key"]
    volumes:
      - ${join(ROOT, 'doubles')}:/double:ro
      - ${certs}:/certs:ro
    ports: ["127.0.0.1:${controlPort}:8080"]
    networks:
      default:
        aliases: [${KOUNT_HOSTS.join(', ')}]
`;
  writeFileSync(join(dir, 'override.yml'), override);
  const config = { name, dir, app, project, port, controlPort, binding: binding ?? null,
    adminLogin: 'admin@example.test' };
  writeFileSync(join(dir, 'run.json'), JSON.stringify(config, null, 2));
  return config;
}

export class Lab {
  constructor(config) {
    this.c = config;
    this.env = Object.fromEntries(readFileSync(join(config.dir, 'lab.env'), 'utf8').trim().split('\n').map((l) => l.split(/=(.*)/s).slice(0, 2)));
    this.base = `http://127.0.0.1:${config.port}`;
    this.control = `http://127.0.0.1:${config.controlPort}`;
  }
  get composeEnv() {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      !k.startsWith('COMPOSE_') && !['PORT', 'DB_PASSWORD', 'ADMIN_PASSWORD', 'SHOPPER_PASSWORD'].includes(k) && !k.startsWith('KOUNT_')));
    return { ...clean, ...this.env,
      COMPOSE_FILE: [join(this.c.app, 'docker-compose.yml'), join(this.c.dir, 'override.yml')].join(':'),
      COMPOSE_ENV_FILES: join(this.c.dir, 'lab.env') };
  }
  compose(args, opts = {}) {
    const r = spawnSync('docker', ['compose', ...args], { cwd: this.c.app, env: this.composeEnv,
      encoding: 'utf8', input: opts.input, timeout: opts.timeout ?? 600000, maxBuffer: 64 << 20 });
    if (r.status !== 0 && !opts.allowFail) throw new Error(`compose ${args.join(' ')} failed: ${r.stderr?.slice(-2000)}`);
    return r.stdout;
  }
  sh(script, opts = {}) { // run one of the application's own setup scripts unchanged
    const r = spawnSync('sh', [script], { cwd: this.c.app, env: this.composeEnv, encoding: 'utf8', timeout: 1800000, maxBuffer: 64 << 20 });
    if (r.status !== 0) throw new Error(`${script} failed: ${(r.stderr || r.stdout).slice(-3000)}`);
    return r.stdout + r.stderr;
  }
  psql(sql) {
    return this.compose(['exec', '-T', 'db', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'odoo', '-d', 'postgres', '-tAc', sql]);
  }
  candidateModules() {
    if (this.c.binding?.modules) return this.c.binding.modules;
    const addons = join(this.c.app, 'addons');
    return existsSync(addons) ? readdirSync(addons).filter((d) => existsSync(join(addons, d, '__manifest__.py'))) : [];
  }
  /** Build from a fresh environment using the application's own init and seed scripts. */
  build(log = console.log) {
    this.compose(['up', '-d', '--wait', 'db', 'kountdouble']);
    log(this.sh('scripts/init.sh'));
    log(this.sh('scripts/seed.sh'));
    const modules = ['kount_eval_harness', ...this.candidateModules()];
    log(this.compose(['run', '--rm', '-T', 'web', 'odoo', '-d', 'reference', '--stop-after-init', '--without-demo',
      '-i', modules.join(','), '--log-level=warn']));
    this.compose(['stop', 'web']);
    this.psql('DROP DATABASE IF EXISTS reference_eval_template');
    this.psql('CREATE DATABASE reference_eval_template TEMPLATE reference');
    return modules;
  }
  writeKountEnv(values) {
    writeFileSync(join(this.c.dir, 'kount.env'), Object.entries(values).filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${k}=${String(v).replace(/\n/g, '\\n')}\n`).join(''), { mode: 0o600 });
  }
  async reset(kountEnv, script) {
    this.compose(['stop', 'web']);
    this.psql('DROP DATABASE IF EXISTS reference WITH (FORCE)');
    this.psql('CREATE DATABASE reference TEMPLATE reference_eval_template');
    this.writeKountEnv(kountEnv);
    await this.doubleCall('/reset', script);
    this.compose(['up', '-d', '--force-recreate', '--no-deps', 'web']);
    await this.waitHealthy();
    this.uid = undefined;
  }
  async restart() {
    this.compose(['restart', 'web']);
    await this.waitHealthy();
  }
  async waitHealthy(timeoutMs = 180000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try {
        const r = await fetch(this.base + '/web/login', { redirect: 'manual' });
        if (r.status === 200) return;
      } catch {}
      await sleep(1000);
    }
    throw new Error('web not healthy');
  }
  async doubleCall(path, body) {
    const r = await fetch(this.control + path, body === undefined ? {} :
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error('double control ' + path + ' ' + r.status);
    return r.json();
  }
  ledger() { return this.doubleCall('/ledger'); }
  async rpc(service, method, args) {
    const r = await fetch(this.base + '/jsonrpc', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args } }) });
    const j = await r.json();
    if (j.error) { const e = new Error('rpc: ' + (j.error.data?.message || j.error.message)); e.rpc = j.error; throw e; }
    return j.result;
  }
  async admin(model, method, args = [], kwargs = {}) {
    if (!this.uid) this.uid = await this.rpc('common', 'login', ['reference', this.c.adminLogin, this.env.ADMIN_PASSWORD]);
    return this.rpc('object', 'execute_kw', ['reference', this.uid, this.env.ADMIN_PASSWORD, model, method, args, kwargs]);
  }
  down() { this.compose(['down', '-v', '--remove-orphans'], { allowFail: true }); }
  webhookKey(label = 'webhook') {
    return { pub: readFileSync(join(this.c.dir, 'certs', label + '.pub.pem'), 'utf8'),
      key: readFileSync(join(this.c.dir, 'certs', label + '.key.pem'), 'utf8') };
  }
}
