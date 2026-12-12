// Usage: node lab/build.mjs <name> <app-checkout> <port> <control-port> [binding.json]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareLab, Lab } from './lab.mjs';
const [name, app, port, controlPort, bindingPath] = process.argv.slice(2);
const binding = bindingPath ? JSON.parse(readFileSync(bindingPath, 'utf8')) : null;
const config = prepareLab({ name, app, port: Number(port), controlPort: Number(controlPort), binding });
const lab = new Lab(config);
const started = Date.now();
const lines = [];
const modules = lab.build((s) => { lines.push(s); });
writeFileSync(join(config.dir, 'build.log'), lines.join('\n'));
console.log(JSON.stringify({ runConfig: join(config.dir, 'run.json'), project: config.project, modules,
  seconds: Math.round((Date.now() - started) / 1000) }));
