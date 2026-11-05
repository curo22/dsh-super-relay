import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = join(repo, 'install.mjs');
const sandbox = mkdtempSync(join(tmpdir(), 'repro-qa-claims-'));
const profile = join(sandbox, 'profiles', 'desktop');
mkdirSync(join(profile, 'node_modules', 'dsh-workbuddy-connect'), { recursive: true });
writeFileSync(join(profile, 'node_modules', 'dsh-workbuddy-connect', 'package.json'),
  JSON.stringify({ name: 'dsh-workbuddy-connect', version: '0.7.6' }));
const chinesePath = 'link:C:/Users/罗雨/新目录/whale-maid-bundle';
writeFileSync(
  join(profile, 'package.json'),
  `${JSON.stringify(
    {
      name: 'desktop',
      dependencies: { '@local/x': chinesePath, 'dsh-workbuddy-connect': '0.7.6' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
    },
    null,
    2,
  )}\n`,
  'utf8',
);

// 关键：像 QA 一样，从 QA 套件自己的 cwd 跑 install
const QA_DIR = join(repo, '..', 'super-relay-test');
const run = spawnSync(process.execPath, [INSTALLER, profile], { encoding: 'utf8', cwd: QA_DIR });
const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
console.log('status:', run.status);
console.log('测试通过?', out.includes('测试通过'), '| /tests \\d+/?', /tests \d+/u.test(out));
const vendorTest = join(profile, 'vendor', 'dsh-super-relay', 'test');
console.log('vendor test 目录存在?', existsSync(vendorTest), existsSync(vendorTest) ? readdirSync(vendorTest) : '');
const idx = out.indexOf('6. 自测');
console.log(out.slice(idx, idx + 300));
rmSync(sandbox, { recursive: true, force: true });
