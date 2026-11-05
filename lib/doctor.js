/**
 * dsh-super-relay — 自检（doctor）
 *
 * 新手出问题时，最费时间的是「到底哪一环没通」。这个模块把所有环节挨个
 * 探一遍，输出一份能直接照着改的清单：
 *
 *   node 版本 / profile 目录 / 两个依赖包在不在 / 本包的 patch 行有没有生效
 *   / 旧 guard 卸了没 / WorkBuddy 登录态找到没 / 守卫装了没 / 最近改写了多少
 *
 * 只读：不改 package.json、不改 cordis.patch.yml、不写日志。
 *
 * @module dsh-super-relay/doctor
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_GUARDED_HOSTS, guardState } from './guard.js';
import { dshHome, findWorkbuddyAuth, resolveLogPath } from './paths.js';

const OK = 'ok';
const WARN = 'warn';
const FAIL = 'fail';

function check(id, level, title, detail, fix) {
  return { id, level, title, detail, fix };
}

/** 找一个「看起来像 DSH profile」的目录：有 package.json 且带 dsh.profile。 */
export function locateProfile(explicit) {
  const candidates = [];
  if (typeof explicit === 'string' && explicit.trim() !== '') candidates.push(explicit.trim());
  if (process.env.DSH_PROFILE_DIR) candidates.push(process.env.DSH_PROFILE_DIR);
  const home = dshHome();
  candidates.push(join(home, 'profiles', 'desktop'));
  try {
    const base = join(home, 'profiles');
    if (existsSync(base)) {
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        if (entry.isDirectory()) candidates.push(join(base, entry.name));
      }
    }
  } catch {
    /* 无权限就看前几个候选 */
  }

  for (const candidate of candidates) {
    try {
      const pkgPath = join(candidate, 'package.json');
      if (!existsSync(pkgPath)) continue;
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8').replace(/^\uFEFF/, ''));
      if (pkg?.dsh !== undefined || pkg?.dependencies !== undefined) {
        return { path: candidate, pkg, pkgPath };
      }
    } catch {
      /* 下一个 */
    }
  }
  return null;
}

/** 读 profile 的 patch 层，看 loader 行有没有插进来。 */
function readProfilePatch(profilePath) {
  const patchPath = join(profilePath, 'cordis.patch.yml');
  if (!existsSync(patchPath)) return { path: patchPath, text: '', rows: [] };
  let text = '';
  try {
    text = readFileSync(patchPath, 'utf8');
  } catch {
    text = '';
  }
  const rows = [];
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*-\s+id:\s*/u.test(lines[i])) {
      rows.push({ line: i + 1, id: lines[i].replace(/^\s*-\s+id:\s*/u, '').trim() });
    }
  }
  return { path: patchPath, text, rows };
}

/**
 * 检查本包 bundle 的 cordis.patch.yml 里是否真的有 super-relay-guard 这一 insert 行。
 * 这是 guard 行的真正来源：profile 自己的 patch 文件里永远不该出现它。
 */
function hasGuardRowInBundlePatch() {
  const patchPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'cordis.patch.yml');
  if (!existsSync(patchPath)) return false;
  try {
    return /^\s*-\s+id:\s*super-relay-guard\b/mu.test(readFileSync(patchPath, 'utf8'));
  } catch {
    return false;
  }
}

/** 读最近 N 条 guard 事件，统计改写次数。 */
function tailLog(logPath, limit = 200) {
  if (!existsSync(logPath)) return { path: logPath, entries: [], rewritten: 0, wouldRewrite: 0 };
  let text = '';
  try {
    text = readFileSync(logPath, 'utf8');
  } catch {
    return { path: logPath, entries: [], rewritten: 0, wouldRewrite: 0 };
  }
  const lines = text.split(/\r?\n/u).filter(Boolean).slice(-limit);
  const entries = [];
  let rewritten = 0;
  let wouldRewrite = 0;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      entries.push(entry);
      if (entry.event === 'rewritten' || entry.kind === 'rewritten') rewritten += 1;
      if (entry.kind === 'would-rewrite') wouldRewrite += 1;
    } catch {
      /* 半行忽略 */
    }
  }
  return { path: logPath, entries, rewritten, wouldRewrite };
}

function majorOf(version) {
  const n = Number.parseInt(String(version).replace(/^v/u, '').split('.')[0], 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 跑全套检查。
 *
 * @param {{ profile?: string, logPath?: string }} [options]
 * @returns {{ ok: boolean, checks: object[], profile: object|null, summary: object }}
 */
export function diagnose(options = {}) {
  const checks = [];

  /* node 版本 */
  const major = majorOf(process.versions.node);
  const nodeOk = major >= 24 || major === 22;
  checks.push(
    check(
      'node',
      nodeOk ? (major === 22 ? WARN : OK) : FAIL,
      `Node ${process.versions.node}`,
      nodeOk ? '满足 engines ^22.19.0 || >=24.0.0' : '不满足 engines ^22.19.0 || >=24.0.0',
      nodeOk ? undefined : '装 Node 22.19+ 或 24+，然后重启 DSH。',
    ),
  );

  /* profile */
  const located = locateProfile(options.profile);
  if (located === null) {
    checks.push(
      check('profile', FAIL, '没找到 DSH profile', `已尝试 DSH_HOME=${dshHome()}`, '用 --profile 指定 profile 目录。'),
    );
    return { ok: false, checks, profile: null, summary: tally(checks) };
  }
  checks.push(check('profile', OK, 'profile', located.path));

  const deps = located.pkg?.dependencies ?? {};
  const bundles = located.pkg?.dsh?.profile?.bundles ?? [];

  /* 本包自己 */
  const selfEntry = deps['dsh-super-relay'];
  checks.push(
    check(
      'self-dep',
      typeof selfEntry === 'string' ? OK : WARN,
      'dsh-super-relay 依赖',
      typeof selfEntry === 'string' ? selfEntry : '未登记在 dependencies',
      typeof selfEntry === 'string' ? undefined : '重新跑一次 node install.mjs。',
    ),
  );
  checks.push(
    check(
      'self-bundle',
      bundles.includes('dsh-super-relay') ? OK : WARN,
      'dsh-super-relay 在 bundles 里',
      bundles.includes('dsh-super-relay') ? '是' : '否',
      bundles.includes('dsh-super-relay') ? undefined : '重新跑一次 node install.mjs。',
    ),
  );

  /* 两个被复用的包 */
  for (const dep of ['dsh-workbuddy-connect']) {
    const version = deps[dep];
    checks.push(
      check(
        `dep:${dep}`,
        typeof version === 'string' ? OK : FAIL,
        dep,
        typeof version === 'string' ? version : '缺失',
        typeof version === 'string' ? undefined : `在 profile 里执行 npm i ${dep}。`,
      ),
    );
  }

  /**
   * 旧包必须从 bundles 里摘掉：它们的 patch 各自 insert 同一个 id
   * （llm-workbuddy / dsh-wb400-guard），与本包重复挂载会互相顶掉或叠两层 guard。
   */
  for (const legacy of ['dsh-wb400-guard', 'dsh-workbuddy-connect']) {
    const present = bundles.includes(legacy);
    checks.push(
      check(
        `legacy:${legacy}`,
        present ? WARN : OK,
        `${legacy} 还在 bundles 里`,
        present ? '是（会与本包重复挂载）' : '否',
        present ? '从 dsh.profile.bundles 移除它，或重跑 node install.mjs 让脚本自动摘。' : undefined,
      ),
    );
  }

  /* patch 层 */
  // guard 行的「生效来源」是本包 bundle 的 cordis.patch.yml（由 loader 在
  // dsh.profile.bundles 组合时 insert），不是 profile 自己的 patch 文件。
  // 在这里 grep profile 的 patch 永远查不到它，会对完美安装误报 WARN。
  // 所以正确判据是：本包在 bundles 里 + 本包自己的 patch 文件里确有该行。
  const hasGuardRowInBundle = hasGuardRowInBundlePatch();
  checks.push(
    check(
      'patch:super-relay-guard',
      hasGuardRowInBundle ? OK : WARN,
      'guard 行由 bundle 层提供（super-relay-guard 在本包 cordis.patch.yml 里）',
      hasGuardRowInBundle
        ? '有（本包 bundle patch 含该行，挂载由 loader 组合）'
        : '本包 cordis.patch.yml 里查不到 super-relay-guard 行',
      hasGuardRowInBundle ? undefined : '安装产物不完整：重跑 node install.mjs 重新拷贝本包。',
    ),
  );

  /* WorkBuddy 登录态 */
  for (const region of ['cn', 'global']) {
    const auth = findWorkbuddyAuth(region);
    checks.push(
      check(
        `auth:${region}`,
        auth.found ? OK : WARN,
        `WorkBuddy ${region === 'cn' ? '国内' : '国际'}版登录态`,
        auth.found ? auth.path : `没找到。找过 ${auth.candidates.length} 个位置`,
        auth.found
          ? undefined
          : '装 WorkBuddy 桌面版并登录一次，再重启 DSH。只需一个区域有登录态就能用。',
      ),
    );
  }

  /* 运行时守卫 */
  const state = guardState();
  checks.push(
    check(
      'guard',
      state.installed ? OK : WARN,
      'fetch guard 已装',
      state.installed ? `stats: ${JSON.stringify(state.stats)}` : '未装（DSH 未启动，或本包没在跑）',
      state.installed ? undefined : '这条在 DSH 宿主进程里才有意义；命令行里看到「未装」是正常的。',
    ),
  );

  /* 事件日志 */
  const logPath = resolveLogPath(options.logPath);
  const log = tailLog(logPath);
  checks.push(
    check(
      'log',
      existsSync(log.path) ? OK : WARN,
      '事件日志',
      existsSync(log.path)
        ? `${log.path}（近 ${log.entries.length} 条，改写 ${log.rewritten} 次，dryRun 命中 ${log.wouldRewrite} 次）`
        : `还没生成：${log.path}`,
      existsSync(log.path) ? undefined : 'DSH 启动并处理过一次请求后会出现。',
    ),
  );

  return {
    ok: !checks.some((c) => c.level === FAIL),
    checks,
    profile: { path: located.path, bundles, deps },
    guardHosts: [...DEFAULT_GUARDED_HOSTS],
    summary: tally(checks),
  };
}

function tally(checks) {
  return {
    ok: checks.filter((c) => c.level === OK).length,
    warn: checks.filter((c) => c.level === WARN).length,
    fail: checks.filter((c) => c.level === FAIL).length,
  };
}

/** 把检查结果渲染成给人看的文本。 */
export function formatReport(report) {
  const badge = { [OK]: '[ok]  ', [WARN]: '[warn]', [FAIL]: '[fail]' };
  const lines = [];
  lines.push('dsh-super-relay doctor');
  lines.push('─'.repeat(56));
  for (const c of report.checks) {
    lines.push(`${badge[c.level] ?? '[?]   '} ${c.title}`);
    if (c.detail) lines.push(`        ${c.detail}`);
    if (c.fix) lines.push(`        → ${c.fix}`);
  }
  lines.push('─'.repeat(56));
  const s = report.summary;
  lines.push(`ok ${s.ok}   warn ${s.warn}   fail ${s.fail}`);
  if (s.fail > 0) {
    lines.push('有 fail 项，先按每条下面的 → 处理，再重启 DSH。');
  } else if (s.warn > 0) {
    lines.push('没有致命项。warn 里有几条是命令行下的正常现象（guard 未装），以 DSH 宿主日志为准。');
  } else {
    lines.push('全绿。');
  }
  return lines.join('\n');
}
