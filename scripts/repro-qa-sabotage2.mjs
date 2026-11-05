// QA sabotage flow, exact Node-level repro: install into sandbox -> break vendor guard.js -> run self-test.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const sandbox = mkdtempSync(join(tmpdir(), 'sr-qa-repro-'));
const profile = join(sandbox, 'profiles', 'desktop');
mkdirSync(join(profile, 'node_modules', 'dsh-workbuddy-connect'), { recursive: true });
writeFileSync(
  join(profile, 'node_modules', 'dsh-workbuddy-connect', 'package.json'),
  JSON.stringify({ name: 'dsh-workbuddy-connect', version: '0.7.6' }),
);
writeFileSync(
  join(profile, 'package.json'),
  JSON.stringify(
    { name: 'desktop', dependencies: { 'dsh-workbuddy-connect': '0.7.6' }, dsh: { profile: { bundles: [] } } },
    null,
    2,
  ) + '\n',
  'utf8',
);

const INSTALLER = join('C:\\Users', '\u7f57\u96e8', '\u65b0\u76ee\u5f55', 'dsh-super-relay', 'install.mjs');
const r1 = spawnSync(process.execPath, [INSTALLER, profile], { encoding: 'utf8' });
console.log('install exit:', r1.status);

const vendorGuard = join(profile, 'vendor', 'dsh-super-relay', 'lib', 'guard.js');
console.log('vendor guard exists:', existsSync(vendorGuard));
const original = readFileSync(vendorGuard, 'utf8');
const modified = original.replaceAll(".split('@').join('(at)')", ".split('@').join('AT')");
console.log('sabotage landed:', modified !== original);
writeFileSync(vendorGuard, modified, 'utf8');

const vendorDir = join(profile, 'vendor', 'dsh-super-relay');
console.log('vendor test dir:', existsSync(join(vendorDir, 'test')));

const r2 = spawnSync(process.execPath, ['--test', 'test/**/*.test.mjs'], { cwd: vendorDir, encoding: 'utf8' });
console.log('selftest exit:', r2.status);
console.log('counters:', (r2.stdout.match(/(tests|pass|fail) \d+/g) || []).join(' '));
if (r2.status === 0) {
  console.log('--- stdout tail ---');
  console.log(r2.stdout.split('\n').slice(-15).join('\n'));
}
rmSync(sandbox, { recursive: true, force: true });
