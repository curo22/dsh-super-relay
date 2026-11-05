/**
 * dsh-super-relay — 宿主侧集成测试
 *
 *   node --test test/
 *
 * 覆盖三件安装脚本会依赖的事：
 *  1. lib/index.js 能在**没有宿主安装树**的纯 Node 下被 import（Config 降级）
 *  2. cordis.patch.yml 形状正确、两行 id 都在、guard 行在 connect 行之前
 *  3. package.json 的 dsh.bundle / exports / engines 与实际文件对得上
 *  4. doctor 能在一份伪造的 profile 上跑通并给出预期判定
 */

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test('lib/index.js 可在纯 Node 下 import（无 schemastery 时 Config 降级）', async () => {
  const mod = await import('../lib/index.js');
  assert.equal(mod.name, 'dsh-super-relay');
  assert.deepEqual(mod.inject, ['llm']);
  assert.equal(typeof mod.apply, 'function');
  assert.equal(typeof mod.normalizeConfig, 'function');
  // Config 可能是 schemastery schema（装了宿主依赖时是函数）、也可能是 undefined（纯 Node）
  assert.ok(
    mod.Config === undefined || typeof mod.Config === 'function' || typeof mod.Config === 'object',
    `Config 形状异常：${typeof mod.Config}`,
  );
});

test('normalizeConfig 对残缺输入兜底', async () => {
  const { normalizeConfig, DEFAULT_GUARDED_HOSTS } = await import('../lib/index.js');

  const defaults = normalizeConfig(undefined);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.mode, 'anchor');
  assert.equal(defaults.dryRun, false);
  assert.deepEqual(defaults.gatewayHosts, [...DEFAULT_GUARDED_HOSTS]);

  // mode 只认 'all'
  assert.equal(normalizeConfig({ mode: 'ALL' }).mode, 'anchor');
  assert.equal(normalizeConfig({ mode: 'all' }).mode, 'all');

  // 空 host 数组回退默认，不能变成「什么都不防护」
  assert.deepEqual(normalizeConfig({ gatewayHosts: [] }).gatewayHosts, [...DEFAULT_GUARDED_HOSTS]);
  // 混入空串会被滤掉
  assert.deepEqual(normalizeConfig({ gatewayHosts: ['a.test', ''] }).gatewayHosts, ['a.test']);

  // 非布尔值不生效，但 enabled:false 必须真的关掉
  assert.equal(normalizeConfig({ enabled: 'no' }).enabled, true);
  assert.equal(normalizeConfig({ enabled: false }).enabled, false);
});

test('apply 在 enabled=false 时只记日志、不装 guard', async () => {
  const mod = await import('../lib/index.js');
  const warnings = [];
  const infos = [];
  const effects = [];
  const ctx = {
    logger: {
      info: (m) => infos.push(m),
      warn: (m) => warnings.push(m),
      error: (m) => warnings.push(m),
    },
    effect: (fn) => {
      effects.push(fn);
    },
  };
  const before = globalThis.fetch;
  mod.apply(ctx, { enabled: false });
  assert.equal(globalThis.fetch, before, '关掉时不该动 globalThis.fetch');
  assert.equal(effects.length, 0, '关掉时不该注册 effect');
  assert.ok(infos.some((m) => m.includes('中性化已关闭')));
});

test('apply 注册 effect，执行时装 guard，dispose 时还原', async () => {
  const mod = await import('../lib/index.js');
  const before = globalThis.fetch;
  let disposer;
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    effect: (fn) => {
      disposer = fn();
    },
  };
  mod.apply(ctx, { gatewayHosts: ['apply-test.invalid'], verbose: false });
  assert.notEqual(globalThis.fetch, before, 'apply 之后 fetch 应被替换');
  assert.equal(typeof disposer, 'function', 'effect 应返回 dispose 闭包');
  disposer();
  assert.equal(globalThis.fetch, before, 'dispose 之后应还原');
});

test('ctx.effect 同步执行：apply 返回的同一 tick 内首轮请求就已被守卫', async () => {
  // 依据：cordis src/fiber.ts:366 `const effect: Effect = runner.execute.call(this)`
  // —— effect 回调是直接同步调用，不排队、不惰性。
  // 所以本包唯一要保证的是「apply 里先 ctx.effect 装 guard」，而不是靠 inject 排序。
  // 这条用例把该契约钉死：谁把 apply 改成 async 或把 install 挪到 await 之后，这里就红。
  const mod = await import('../lib/index.js');
  const before = globalThis.fetch;
  let disposer;

  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    // 模拟 cordis：立即调用 fn，并收集返回的 disposer
    effect: (fn, label) => {
      assert.equal(typeof label, 'string', 'effect 必须带 label，便于诊断');
      disposer = fn();
      return disposer;
    },
  };

  mod.apply(ctx, { gatewayHosts: ['sync-test.invalid'], verbose: false });

  // 关键断言：没有 await、没有 setTimeout，同步检查 fetch 已被替换
  assert.notEqual(globalThis.fetch, before, 'apply 返回时 fetch 必须已经被替换（同步契约）');

  // 再验一次行为：守卫确实对目标 host 生效，而不是只换了个壳
  const { rewriteJsonBody } = await import('../lib/guard.js');
  const body = JSON.stringify({
    messages: [{ role: 'system', content: 'You are an AI agent powered by DeepSeek\u200BHarness. hi' }],
  });
  const out = rewriteJsonBody(body, 'anchor');
  assert.equal(out.changed, true);

  disposer();
  assert.equal(globalThis.fetch, before);
});

test('cordis.patch.yml：两行 id 都在，guard 在 connect 之前', () => {
  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');
  const ids = [...patch.matchAll(/^\s*-\s+id:\s*(\S+)\s*$/gmu)].map((m) => m[1]);
  assert.deepEqual(ids, ['super-relay-guard', 'llm-workbuddy']);

  // 第二行的 name 必须是上游包名 —— dsh-client-modules 要求 specifier === package.json name
  assert.match(patch, /-\s+id:\s*llm-workbuddy\s*\n\s+name:\s*dsh-workbuddy-connect/u);

  // guard 行必须排前面（挂载顺序 = 生效顺序）
  assert.ok(
    patch.indexOf('super-relay-guard') < patch.indexOf('llm-workbuddy'),
    'guard 行必须在 connect 行之前',
  );

  // 默认 host 清单要同时含 CN 精确项与国际后缀项
  assert.match(patch, /copilot\.tencent\.com/u);
  assert.match(patch, /\.workbuddy\.ai/u);
});

test('package.json：exports / files / bin 指向真实存在的文件', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'dsh-super-relay');
  assert.equal(pkg.type, 'module');

  // dsh.bundle 必须是 { patch: string | string[] }。
  // dsh-app-boot 的 bundlePatchFiles 会先校验：
  //   if (!Array.isArray(declared) || !declared.every(f => typeof f === 'string'))
  //     throw new Error('dsh.bundle.patch must be a file path or a list of file paths')
  // 写成 `bundle: true` 会抛错，该 bundle 落进 skippedBundles —— 整包静默不加载，表面无报错。
  const declared = pkg.dsh?.bundle?.patch;
  const patchFiles = typeof declared === 'string' ? [declared] : declared;
  assert.ok(Array.isArray(patchFiles) && patchFiles.length > 0, 'dsh.bundle.patch 必须是路径或路径数组');
  assert.ok(
    patchFiles.every((f) => typeof f === 'string'),
    'dsh.bundle.patch 每一项都必须是字符串',
  );
  for (const rel of patchFiles) {
    assert.ok(existsSync(join(root, rel)), `dsh.bundle.patch 指向的 ${rel} 不存在`);
  }

  for (const [key, rel] of Object.entries(pkg.exports)) {
    if (key === './package.json') continue;
    assert.ok(existsSync(join(root, rel)), `exports["${key}"] 指向的 ${rel} 不存在`);
  }
  for (const rel of Object.values(pkg.bin ?? {})) {
    assert.ok(existsSync(join(root, rel)), `bin 指向的 ${rel} 不存在`);
  }
  for (const rel of pkg.files ?? []) {
    const target = join(root, rel);
    // install.mjs 会跳过不存在的项，但 lib/bin/patch 这几个必须真实存在
    if (['lib', 'bin', 'cordis.patch.yml'].includes(rel)) {
      assert.ok(existsSync(target), `files 里列了 ${rel} 但磁盘上没有`);
    }
  }
});

test('doctor：在伪造 profile 上给出预期判定', async () => {
  const { diagnose, formatReport } = await import('../lib/doctor.js');

  const sandbox = mkdtempSync(join(tmpdir(), 'super-relay-doctor-'));
  const profile = join(sandbox, 'profiles', 'desktop');
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify(
      {
        name: 'fake-profile',
        dependencies: { 'dsh-super-relay': 'file:./vendor/dsh-super-relay' },
        dsh: { profile: { bundles: ['dsh-super-relay'] } },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(profile, 'cordis.patch.yml'), '- id: super-relay-guard\n  name: dsh-super-relay\n');

  try {
    const report = diagnose({ profile });
    assert.equal(report.profile.path, profile);

    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId['profile'].level, 'ok');
    assert.equal(byId['self-dep'].level, 'ok');
    assert.equal(byId['self-bundle'].level, 'ok');
    assert.equal(byId['patch:super-relay-guard'].level, 'ok');
    assert.equal(byId['legacy:dsh-wb400-guard'].level, 'ok', '旧 guard 不在 bundles 里应为 ok');
    assert.equal(byId['dep:dsh-workbuddy-connect'].level, 'fail', 'connect 缺失应报 fail');
    assert.equal(report.ok, false, '有 fail 时 overall 不能是 ok');

    const text = formatReport(report);
    assert.match(text, /dsh-super-relay doctor/u);
    assert.match(text, /\[fail\]/u);
    assert.match(text, /ok \d+ {3}warn \d+ {3}fail \d+/u);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test('doctor：legacy 包仍在 bundles 里时报警', async () => {
  const { diagnose } = await import('../lib/doctor.js');
  const sandbox = mkdtempSync(join(tmpdir(), 'super-relay-legacy-'));
  const profile = join(sandbox, 'profile');
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({
      dependencies: { 'dsh-super-relay': 'file:./vendor/dsh-super-relay', 'dsh-workbuddy-connect': '0.7.6' },
      dsh: { profile: { bundles: ['dsh-super-relay', 'dsh-wb400-guard', 'dsh-workbuddy-connect'] } },
    }),
  );
  try {
    const byId = Object.fromEntries(diagnose({ profile, logPath: join(sandbox, 'none.jsonl') }).checks.map((c) => [c.id, c]));
    assert.equal(byId['legacy:dsh-wb400-guard'].level, 'warn');
    assert.equal(byId['legacy:dsh-workbuddy-connect'].level, 'warn');
    assert.match(byId['legacy:dsh-wb400-guard'].fix, /移除/u);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
