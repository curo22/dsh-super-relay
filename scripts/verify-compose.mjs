/**
 * 真机组合验证：用 DSH 自己的 app-boot 代码，把 profile 的 patch 层真正组合一遍，
 * 确认 super-relay-guard 和 llm-workbuddy 两行真的被 insert 出来、顺序正确、
 * 且没有触发 skippedBundles（兼容性检查 / dsh.bundle 缺失 / 解析失败）。
 *
 * 只读：不改 profile、不启 DSH。
 *
 *   node scripts/verify-compose.mjs [profile目录]
 */

import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const APP = process.env.DSH_APP_DIR ?? 'D:\\dsh2\\DSH Desktop\\resources\\app';
const installAnchor = join(APP, 'package.json');

const profileDir = resolve(
  process.argv[2] ?? join(process.env.USERPROFILE ?? process.env.HOME ?? '.', '.dsh', 'profiles', 'desktop'),
);

// 本插件不在 app 的安装树里，必须用绝对路径 import 宿主那份 app-boot。
const boot = await import(
  pathToFileURL(join(APP, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href
);

const profile = boot.loadProfileDirectory('verify', profileDir, installAnchor, { userLayer: true });

console.log(`profile: ${profile.dir}`);
console.log(`bundles 加载成功: ${profile.layers.length}`);
console.log(`skippedBundles: ${profile.skippedBundles.length}`);
for (const skipped of profile.skippedBundles) {
  console.log(`  ! ${skipped.packageName}: ${skipped.reason.slice(0, 200)}`);
}

// 逐层看我们的两行落在哪
for (const layer of profile.layers) {
  if (!/super-relay|workbuddy|wb400/.test(layer.packageName)) continue;
  const ids = [];
  for (const patch of layer.patches) {
    for (const entry of patch.insert ?? []) ids.push(`${entry.id}=${entry.name}`);
  }
  console.log(`\n${layer.packageName} → ${ids.length} insert 行`);
  for (const id of ids) console.log(`  ${id}`);
}

// 真正组合成最终 entry 列表
const composed = boot.composeEntries(
  [...profile.layers.map((l) => l.patches), profile.patches],
  (message) => console.log(`  warn: ${message}`),
);

const rows = [];
const walk = (entries, depth) => {
  for (const entry of entries) {
    rows.push({ id: entry.id, name: entry.name, depth });
    if (entry.group && Array.isArray(entry.config)) walk(entry.config, depth + 1);
  }
};
walk(composed, 0);

console.log(`\n最终 entry 数：${rows.length}`);
const guardIndex = rows.findIndex((r) => r.id === 'super-relay-guard');
const connectIndex = rows.findIndex((r) => r.id === 'llm-workbuddy');

console.log(`super-relay-guard 位置: ${guardIndex}`);
console.log(`llm-workbuddy      位置: ${connectIndex}`);

let failed = 0;
if (guardIndex < 0) {
  console.log('FAIL: super-relay-guard 没有被 insert');
  failed += 1;
} else if (rows[guardIndex].name !== 'dsh-super-relay') {
  console.log(`FAIL: super-relay-guard 的 name 是 ${rows[guardIndex].name}`);
  failed += 1;
}
if (connectIndex < 0) {
  console.log('FAIL: llm-workbuddy 没有被 insert');
  failed += 1;
} else if (rows[connectIndex].name !== 'dsh-workbuddy-connect') {
  console.log(`FAIL: llm-workbuddy 的 name 是 ${rows[connectIndex].name}`);
  failed += 1;
}
if (guardIndex >= 0 && connectIndex >= 0 && guardIndex > connectIndex) {
  console.log('FAIL: guard 行没有排在 connect 行之前');
  failed += 1;
}

// 重复 id 检查：同一个 id 出现两次说明有别的 bundle 也在 insert 它
const seen = new Map();
for (const row of rows) {
  if (row.id === undefined) continue;
  seen.set(row.id, (seen.get(row.id) ?? 0) + 1);
}
for (const [id, count] of seen) {
  if (count > 1 && /super-relay|workbuddy|wb400/.test(id)) {
    console.log(`FAIL: id ${id} 被 insert 了 ${count} 次（重复挂载）`);
    failed += 1;
  }
}

console.log(failed === 0 ? '\n组合验证通过。' : `\n组合验证失败 ${failed} 项。`);
process.exit(failed === 0 ? 0 : 1);
