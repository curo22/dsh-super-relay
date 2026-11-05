import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(join(tmpdir(), 'repro-claims-'));
const profile = join(sandbox, 'profiles', 'desktop');
mkdirSync(join(profile, 'node_modules', 'dsh-workbuddy-connect'), { recursive: true });
writeFileSync(join(profile, 'node_modules', 'dsh-workbuddy-connect', 'package.json'),
  JSON.stringify({ name: 'dsh-workbuddy-connect', version: '0.7.6' }));
writeFileSync(join(profile, 'package.json'),
  `${JSON.stringify({ name: 'desktop', dependencies: { 'dsh-workbuddy-connect': '0.7.6' }, dsh: { profile: { bundles: [] } } }, null, 2)}\n`);

const run = spawnSync(process.execPath, [join(repo, 'install.mjs'), profile], { encoding: 'utf8' });
const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
console.log('status:', run.status);
console.log('contains 测试通过:', out.includes('测试通过'));
console.log('contains /tests \\d+/:', /tests \d+/u.test(out));
console.log('---- selftest section ----');
const idx = out.indexOf('6. 自测');
console.log(out.slice(idx, idx + 800));
rmSync(sandbox, { recursive: true, force: true });
