// Behavioral run through the pinned MCP runner (library call: no scope checks).
// Usage: work/mcp/node_modules/.bin/tsx run.mjs <run.json> <profile.json> <output-dir>
// For a candidate commit use the MCP CLI with --scope instead (see README).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const [runConfig, profilePath, outDir] = process.argv.slice(2).map((p) => resolve(p));
process.env.EVAL_RUN_CONFIG = runConfig;
process.env.EVAL_EVIDENCE_DIR = join(outDir, 'evidence');
mkdirSync(outDir, { recursive: true });
const { runAcceptance } = await import('./work/mcp/src/acceptance/runner.ts');
const { createAdapter } = await import('./adapter.mjs');
const profile = JSON.parse(readFileSync(profilePath, 'utf8'));
const started = new Date();
const report = await runAcceptance(() => createAdapter(Object.freeze({})), profile, 'merchant');
const counts = {};
for (const r of report.results) counts[r.status] = (counts[r.status] ?? 0) + 1;
const out = { ...report, mode: 'merchant_adapter_library_run', scopeChecked: false, started: started.toISOString(),
  finished: new Date().toISOString(), counts };
writeFileSync(join(outDir, 'acceptance-report.json'), JSON.stringify(out, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ status: report.status, counts }));
