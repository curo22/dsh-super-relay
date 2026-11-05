#!/usr/bin/env node
/**
 * dsh-super-relay CLI
 *
 *   dsh-super-relay doctor [--profile <dir>]     查一遍装好没、登录态有没有
 *   dsh-super-relay install [<dir>] [--dry-run]   等价于 node install.mjs
 *   dsh-super-relay uninstall [<dir>]             从 profile 移除
 *   dsh-super-relay selftest                     跑 guard 的改写用例
 *   dsh-super-relay rewrite <<< body.json          stdin 进、stdout 出，看会改成什么
 *
 * `rewrite` 是给「到底改了什么」这个问题用的：把真实的请求 body 喂进去，
 * 直接看到中性化之后的 JSON，不需要启动 DSH、不需要抓包。
 *
 * @module dsh-super-relay/bin
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { diagnose, formatReport } from '../lib/doctor.js';
import { DEFAULT_GUARDED_HOSTS, rewriteJsonBody } from '../lib/guard.js';

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const command = argv[0] ?? 'doctor';
const rest = argv.slice(1);

function flag(name) {
  return rest.includes(name);
}

function positional() {
  return rest.filter((a) => !a.startsWith('--'));
}

function readStdin() {
  return new Promise((resolve, reject) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}

async function main() {
  switch (command) {
    case 'doctor': {
      const report = diagnose({ profile: positional()[0] });
      console.log(formatReport(report));
      if (report.profile) {
        console.log('');
        console.log(`bundles (${report.profile.bundles.length}):`);
        for (const bundle of report.profile.bundles) {
          console.log(`  ${bundle === 'dsh-super-relay' ? '→' : ' '} ${bundle}`);
        }
      }
      process.exit(report.ok ? 0 : 1);
    }

    case 'install':
    case 'uninstall': {
      // 直接把参数转给 install.mjs，避免两处维护同一套逻辑。
      const { spawnSync } = await import('node:child_process');
      const args = [join(here, 'install.mjs'), ...rest];
      if (command === 'uninstall' && !args.includes('--uninstall')) args.push('--uninstall');
      const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
      process.exit(result.status ?? 1);
    }

    case 'selftest': {
      const { runCases } = await import('../test/cases.js');
      const results = await runCases();
      let failed = 0;
      for (const result of results) {
        if (result.ok) {
          console.log(`  [ok]   ${result.name}`);
        } else {
          failed += 1;
          console.log(`  [fail] ${result.name}`);
          console.log(`         ${result.detail}`);
        }
      }
      console.log('');
      console.log(`${results.length - failed} passed, ${failed} failed`);
      process.exit(failed === 0 ? 0 : 1);
    }

    case 'rewrite': {
      const raw = await readStdin();
      if (raw.trim() === '') {
        console.log('把 JSON body 从 stdin 灌进来：');
        console.log('  cat body.json | dsh-super-relay rewrite');
        console.log('  Get-Content body.json -Raw | node bin/relay.mjs rewrite');
        process.exit(1);
      }
      const mode = flag('--all') ? 'all' : 'anchor';
      const { body, changed } = rewriteJsonBody(raw, mode);
      console.log(`mode=${mode}  changed=${changed}  ${raw.length} → ${body.length} bytes`);
      if (!changed) {
        console.log('');
        console.log('没命中任何指纹，原样放行。');
        console.log(`防护 host：${DEFAULT_GUARDED_HOSTS.join(', ')}`);
        process.exit(0);
      }
      console.log('');
      console.log(body);
      process.exit(0);
    }

    case 'hosts':
      console.log(DEFAULT_GUARDED_HOSTS.join('\n'));
      process.exit(0);
      break;

    case '--help':
    case '-h':
    case 'help':
      console.log(readFileSync(join(here, 'README.md'), 'utf8').split('\n').slice(0, 40).join('\n'));
      process.exit(0);
      break;

    default:
      console.error(`不认识的子命令：${command}`);
      console.error('可用：doctor / install / uninstall / selftest / rewrite / hosts / help');
      process.exit(1);
  }
}

main().catch((error) => {
  console.error(`崩溃：${error?.stack ?? error}`);
  process.exit(1);
});
