#!/usr/bin/env node
/**
 * dsh-super-relay 一键安装。
 *
 *   node install.mjs                      装到 %USERPROFILE%\.dsh\profiles\desktop
 *   node install.mjs <profile 目录>        装到指定 profile
 *   node install.mjs --uninstall          从 profile 移除
 *   node install.mjs --dry-run            只打印将要做的改动
 *
 * ── 为什么全程用 Node 的 fs，不碰 PowerShell ──────────────────────────
 * `ConvertTo-Json | Set-Content` 这条组合在中文用户名机器上会把 UTF-8 字节按
 * GBK 解一次再编码，`link:C:/Users/罗雨/...` 变成 `link:C:/Users/缂冩娲?...`，
 * 顺手再加个 BOM。DSH 热重载随后报 `SyntaxError: Unexpected token 'ï»¿'`，
 * 整个 profile 加载失败。这个坑已经踩过一次，所以：
 *
 *   · 读用 Node fs，bytes → utf8 string，手动剥 BOM
 *   · 写用 JSON.stringify，utf8，不加 BOM
 *   · 写完立刻回读，校验 ① 没有 BOM ② 原有非 ASCII 依赖值逐字未变
 *
 * ── 它做的六件事 ───────────────────────────────────────────────────
 *  1. 把本包拷进 <profile>/vendor/dsh-super-relay
 *  2. 确保 dsh-workbuddy-connect 装好（缺了就 npm i）
 *  3. 把 dsh-wb400-guard / dsh-workbuddy-connect 从 dsh.profile.bundles 摘掉
 *     （它们的 patch 与本包 insert 同一批 id，留着会重复挂载或叠两层 guard）
 *  4. 登记 dependencies['dsh-super-relay'] = file:./vendor/dsh-super-relay
 *     并把 'dsh-super-relay' 追加进 dsh.profile.bundles
 *  5. 建 node_modules junction，让模块可解析
 *  6. 跑产物自检 + doctor
 */

import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = 'dsh-super-relay';
const CONNECT = 'dsh-workbuddy-connect';
const LEGACY_BUNDLES = ['dsh-wb400-guard', CONNECT];

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const uninstall = argv.includes('--uninstall');
const dryRun = argv.includes('--dry-run');
const profileArg = argv.find((a) => !a.startsWith('--'));

const profile = resolve(
  profileArg ??
    process.env.DSH_PROFILE_DIR ??
    join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'profiles', 'desktop'),
);

const pkgPath = join(profile, 'package.json');
const vendorDir = join(profile, 'vendor', PKG);
const linkPath = join(profile, 'node_modules', PKG);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');

console.log(`插件源:  ${here}`);
console.log(`profile: ${profile}${dryRun ? '   (dry-run)' : ''}`);
console.log('');

if (!existsSync(pkgPath)) {
  console.error(`不是一个 DSH profile 目录：${pkgPath} 不存在。`);
  console.error('用第一个参数或 DSH_PROFILE_DIR 环境变量指定正确的 profile 路径。');
  process.exit(1);
}

/* ------------------------------------------------------------ manifest I/O */

/** 读 profile 的 package.json，剥 BOM。 */
function readManifest() {
  const raw = readFileSync(pkgPath, 'utf8');
  return JSON.parse(raw.replace(/^\uFEFF/, ''));
}

/** 依赖里值含非 ASCII 的项 —— 就是那些可能被码页搞坏的路径。 */
function nonAsciiDeps(pkg) {
  return Object.entries(pkg.dependencies ?? {}).filter(([, v]) => /[^\x20-\x7e]/u.test(String(v)));
}

/**
 * 写回并回读自检。
 *
 * 两道闸：① 首三字节不能是 EF BB BF；② 写前所有非 ASCII 依赖值必须逐字保留。
 * 任一不过就抛，宁可安装失败也不能把 profile 写坏。
 */
function writeManifest(pkg) {
  const before = readManifest();
  const guardBefore = nonAsciiDeps(before);

  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');

  const bytes = readFileSync(pkgPath);
  if (bytes.slice(0, 3).toString('hex') === 'efbbbf') {
    throw new Error('写回后出现了 BOM。DSH 会解析失败。请手动检查 package.json。');
  }
  const after = JSON.parse(bytes.toString('utf8'));

  for (const [dep, value] of guardBefore) {
    if (dep === PKG) continue;
    if (after.dependencies?.[dep] !== value) {
      throw new Error(
        `依赖 ${dep} 的值被破坏了：\n  期望 ${value}\n  实际 ${after.dependencies?.[dep]}`,
      );
    }
  }
  return { before, after };
}

/* ---------------------------------------------------------------- 卸载 */

if (uninstall) {
  console.log('模式：卸载');
  const pkg = readManifest();
  copyFileSync(pkgPath, `${pkgPath}.bak-${stamp}`);

  let changed = false;
  if (pkg.dependencies?.[PKG] !== undefined) {
    delete pkg.dependencies[PKG];
    changed = true;
  }
  const bundles = pkg.dsh?.profile?.bundles;
  if (Array.isArray(bundles) && bundles.includes(PKG)) {
    pkg.dsh.profile.bundles = bundles.filter((b) => b !== PKG);
    changed = true;
  }
  if (changed) writeManifest(pkg);

  if (existsSync(linkPath)) rmSync(linkPath, { recursive: true, force: true });
  if (existsSync(vendorDir)) rmSync(vendorDir, { recursive: true, force: true });

  console.log(`  已备份 package.json.bak-${stamp}`);
  console.log(`  依赖与 bundles 已清理：${changed}`);
  console.log('  vendor 与 junction 已删除');
  console.log('');
  console.log(`注意：卸载后 ${CONNECT} 不再被任何 bundle 挂载，workbuddy provider 会消失。`);
  console.log(`想让 provider 回来，把 '${CONNECT}' 加回 dsh.profile.bundles 再重启 DSH。`);
  process.exit(0);
}

/* ---------------------------------------------------------------- 安装 */

// 1. 拷到 vendor
const ENTRIES = ['lib', 'cordis.patch.yml', 'package.json', 'README.md', 'LICENSE', 'bin', 'test', 'scripts'];
if (dryRun) {
  console.log(`1. [dry-run] 将拷贝 ${ENTRIES.join(', ')} → ${vendorDir}`);
} else {
  mkdirSync(vendorDir, { recursive: true });
  let copied = 0;
  for (const entry of ENTRIES) {
    const from = join(here, entry);
    if (!existsSync(from)) continue;
    cpSync(from, join(vendorDir, entry), { recursive: true });
    copied += 1;
  }
  console.log(`1. 已拷贝 ${copied} 项到 ${vendorDir}`);
}

// 2. 确保 connect 在
const manifest0 = readManifest();
const connectSpec = manifest0.dependencies?.[CONNECT];
const connectPresent = typeof connectSpec === 'string';
if (connectPresent) {
  console.log(`2. ${CONNECT} 已在依赖里：${connectSpec}`);
} else {
  console.log(`2. ${CONNECT} 缺失，正在安装…`);
  if (!dryRun) {
    // --ignore-scripts：不为一个纯 JS 包触发安装钩子；它没有需要编译的东西。
    const install = spawnSync('npm', ['install', `${CONNECT}@latest`, '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: profile,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (install.status !== 0) {
      console.error(`   npm 安装失败。手动执行：cd "${profile}" && npm i ${CONNECT}`);
      console.error('   （装不上也能继续，只是 workbuddy provider 不会出现。）');
    } else {
      const after = readManifest();
      console.log(`   已装：${after.dependencies?.[CONNECT] ?? '(未登记)'}`);
    }
  }
}

// 3+4. 登记依赖、清理 legacy bundles、追加自己
const pkg = readManifest();
pkg.dependencies ??= {};
const previous = pkg.dependencies[PKG];
pkg.dependencies[PKG] = `file:./vendor/${PKG}`;

pkg.dsh ??= {};
pkg.dsh.profile ??= {};
const before = Array.isArray(pkg.dsh.profile.bundles) ? [...pkg.dsh.profile.bundles] : [];

/** 摘掉 legacy 的独立 bundle 行（本包的 patch 会代它们 insert）。 */
const removed = before.filter((b) => LEGACY_BUNDLES.includes(b));
let next = before.filter((b) => !LEGACY_BUNDLES.includes(b));
if (!next.includes(PKG)) next.push(PKG);
pkg.dsh.profile.bundles = next;

if (dryRun) {
  console.log(`3. [dry-run] 将从 bundles 移除：${removed.join(', ') || '(无)'}`);
  console.log(`4. [dry-run] dependencies["${PKG}"]: ${previous ?? '(新增)'} → file:./vendor/${PKG}`);
  console.log(`   [dry-run] bundles: ${next.length} 项，末位 ${next[next.length - 1]}`);
} else {
  copyFileSync(pkgPath, `${pkgPath}.bak-${stamp}`);
  const { after } = writeManifest(pkg);
  console.log(`3. 已从 bundles 移除：${removed.join(', ') || '(无)'}`);
  console.log(`4. dependencies["${PKG}"]: ${previous ?? '(新增)'} → ${after.dependencies[PKG]}`);
  console.log(`   bundles: ${after.dsh.profile.bundles.length} 项，末位 ${after.dsh.profile.bundles.at(-1)}`);
  console.log(`   BOM: 无    非 ASCII 依赖未被破坏: 是`);
  console.log(`   备份: package.json.bak-${stamp}`);
}

// 5. junction
if (dryRun) {
  console.log(`5. [dry-run] 将建 junction ${linkPath} → ${vendorDir}`);
} else {
  mkdirSync(dirname(linkPath), { recursive: true });
  if (existsSync(linkPath)) rmSync(linkPath, { recursive: true, force: true });
  try {
    symlinkSync(vendorDir, linkPath, 'junction');
    console.log(`5. 已建 junction → ${vendorDir}`);
  } catch (error) {
    console.log(`5. 建软链失败：${error.message}`);
    console.log('   Windows 手动执行：');
    console.log(`     New-Item -ItemType Junction -Path "${linkPath}" -Target "${vendorDir}"`);
    console.log('   macOS / Linux 手动执行：');
    console.log(`     ln -s "${vendorDir}" "${linkPath}"`);
  }
}

// 6. 自检
console.log('');
if (dryRun) {
  console.log('dry-run 结束，未改动任何文件。');
  process.exit(0);
}

console.log('6. 自测：');
let testsOk = true;
const testDir = join(vendorDir, 'test');
if (existsSync(testDir)) {
  // 目录参数在 Node 24 上不会被当作测试集展开（报 MODULE_NOT_FOUND），要显式给 glob。
  // env 里清掉 NODE_TEST_CONTEXT：当本脚本自身跑在 node --test 子进程里（如 QA 套件）
  // 时，这个变量会被继承，内层 node --test 检测到后退化成静默模式，不输出任何计数。
  const testEnv = { ...process.env };
  delete testEnv.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', 'test/**/*.test.mjs'], {
    cwd: vendorDir,
    encoding: 'utf8',
    env: testEnv,
  });
  // 计数行的过滤与 node --test 的 Reporter 格式无关：无论 spec 输出（ℹ tests 28）
  // 还是 TAP 输出（# tests 28），都命中「关键字 + 数字」这一稳定形状。
  for (const line of (result.stdout ?? '').split('\n')) {
    const m = line.trim().match(/\b(tests|pass|fail|skipped)\s+(\d+)\b/u);
    if (m) console.log(`   ${m[1]} ${m[2]}`);
  }
  // 失败时把原始输出原样吐出来，别只给一句「有失败项」。
  if (result.status !== 0) {
    console.log((result.stdout ?? '') + (result.stderr ?? ''));
  }
  testsOk = result.status === 0;
  console.log(`   ${testsOk ? '测试通过' : '有失败项，先看上面的输出再重启'}`);
} else {
  console.log('   （产物里没有 test 目录，跳过）');
}

const doctor = spawnSync(process.execPath, [join(vendorDir, 'bin', 'relay.mjs'), 'doctor', '--profile', profile], {
  encoding: 'utf8',
});
if (doctor.stdout) console.log(`\n${doctor.stdout.trim()}`);

console.log('');
if (testsOk) {
  console.log('安装完成。重启 DSH Desktop 后，宿主日志里应出现：');
  console.log('  [dsh-super-relay] fetch guard 已装：copilot.tencent.com, .workbuddy.ai');
  console.log('');
  console.log('然后把默认模型指向 workbuddy：设置 → 模型 → 选 WorkBuddy 下的型号。');
  console.log(`排查用：node "${join(vendorDir, 'bin', 'relay.mjs')}" doctor`);
} else {
  console.log('安装未完成。按上面的失败信息排查。');
}
process.exit(testsOk ? 0 : 1);
