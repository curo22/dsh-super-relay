/**
 * dsh-super-relay — 宿主插件入口
 *
 * 一句话：装一个包，WorkBuddy 的 CN / 国际两个通道都能在 DSH 里直接用。
 *
 * ── 它到底做了什么 ────────────────────────────────────────────────
 * 本包是一个 **bundle**，自带 cordis.patch.yml，一次 insert 两行：
 *
 *   1. `id: super-relay-guard`  name: dsh-super-relay   ← 本文件
 *      在 globalThis.fetch 上装一层网关指纹中性化（lib/guard.js）。
 *
 *   2. `id: llm-workbuddy`      name: dsh-workbuddy-connect
 *      复用 WorkBuddy 桌面版的登录态，注册 workbuddy / workbuddy-ai 两个
 *      provider，并挂上它自己的设置页、状态路由和模型选择器。
 *
 * 为什么第 2 行由本包 insert，而不是让用户再单装一个插件：
 * loader 的 client 模块发现逻辑要求「row 的 specifier 必须等于 package.json
 * 的 name」（dsh-client-modules lib/index.js:772-780），所以 connect 的
 * 129KB 客户端 bundle 只能在 `name: dsh-workbuddy-connect` 这一行下被服务。
 * 本包不去 fork 它、不改它的包名，只负责把它挂进来 —— 于是用户侧只需要
 * 认识一个包名、敲一条安装命令，而 UI 侧仍然是 connect 原版。
 *
 * 挂载顺序：guard 行在 connect 行之前。聊天请求发生在运行期，只要 guard 先
 * 把 globalThis.fetch 换掉，connect 之后发的每一次请求都被覆盖；反过来若
 * provider 先发首批请求，那批就会漏。顺序由 patch 里的 insert 次序保证。
 *
 * ── 新手会踩的坑，这里逐个挡掉 ────────────────────────────────────
 * · 没登录 WorkBuddy 桌面版 → 启动日志直接点名，并给出探测过的路径。
 * · 又把旧 dsh-wb400-guard 装回来 → 检出后告警。两层 guard 不会叠加改写
 *   （每条规则以原文特征为触发条件，改过的文本不再命中），但日志会混，
 *   所以还是提示卸掉。
 * · 中文用户名下路径被按 GBK 解成 `C:\Users\缃楅洦` → 见 lib/paths.js。
 * · 改了 body 但 Content-Length 没跟着变 → guard 里统一剔除。
 * · 网关 11128 是确定性拒绝，重试只会更糟 → guard 与 connect 都不重试。
 *
 * @module dsh-super-relay
 */

import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  DEFAULT_GUARDED_HOSTS,
  detectLegacyGuard,
  guardState,
  installFetchGuard,
} from './guard.js';
import { findWorkbuddyAuth, resolveLogPath } from './paths.js';

export { DEFAULT_GUARDED_HOSTS } from './guard.js';
export { createGuardedFetch, isGuardedHost, rewriteJsonBody } from './guard.js';
export { dshHome, findWorkbuddyAuth, resolveLogPath } from './paths.js';

export const name = 'dsh-super-relay';

/**
 * 只依赖 `llm`。
 *
 * `llm` 是硬依赖（cordis 的 inject 没有 optional 变体，fiber.ts:611-623），
 * 缺了就整个插件不执行 —— 这是对的：没有 llm 装 fetch guard 也无意义。
 * webServer / settings / attachments 这些用 `ctx.inject([...], cb)` 按需接，
 * 与 connect 的做法保持一致。
 */
export const inject = ['llm'];

/* ------------------------------------------------------------------ 配置 */

/**
 * Config 用 schemastery 声明，宿主设置页据此渲染。
 *
 * 动态 import：本包要能在没有 `@deepseek-ai/schemastery` 的纯 Node 环境里
 * 被 test/ 直接 import（这样单元测试不依赖宿主安装树）。拿不到就让
 * Config 为 undefined，cordis 会把原始 YAML 配置透传，默认值由 normalize 兜。
 */
export let Config;
try {
  const { default: z } = await import('@deepseek-ai/schemastery');
  Config = z.object({
    enabled: z.boolean().default(true).description('装不装这层网关指纹中性化。关掉就只留 provider。'),
    gatewayHosts: z
      .array(z.string())
      .default([...DEFAULT_GUARDED_HOSTS])
      .description('受保护的网关 host。`copilot.tencent.com` 是 CN 网关；`.workbuddy.ai` 走后缀匹配覆盖国际网关。'),
    mode: z
      .union([z.const('anchor'), z.const('all')])
      .default('anchor')
      .description('anchor：只换两处实测触发的指纹段。all：把 system/developer/assistant 里所有 @ 都换成 (at)。'),
    dryRun: z.boolean().default(false).description('只记录将要改写的请求，不改。用来确认命中范围。'),
    logPath: z.string().default('').description('JSONL 事件日志。留空用 <dsh home>/logs/dsh-super-relay.jsonl。'),
    verbose: z.boolean().default(false).description('把每次改写的事件也打到宿主日志。'),
  });
} catch {
  Config = undefined;
}

const DEFAULTS = Object.freeze({
  enabled: true,
  gatewayHosts: Object.freeze([...DEFAULT_GUARDED_HOSTS]),
  mode: 'anchor',
  dryRun: false,
  logPath: '',
  verbose: false,
});

/** 把宿主传进来的配置补全成可用形状。Config 缺失时也安全。 */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const hosts = Array.isArray(input.gatewayHosts)
    ? input.gatewayHosts.filter((h) => typeof h === 'string' && h !== '')
    : [...DEFAULTS.gatewayHosts];
  return {
    enabled: input.enabled === undefined ? DEFAULTS.enabled : input.enabled !== false,
    gatewayHosts: hosts.length > 0 ? hosts : [...DEFAULTS.gatewayHosts],
    mode: input.mode === 'all' ? 'all' : 'anchor',
    dryRun: input.dryRun === true,
    logPath: typeof input.logPath === 'string' ? input.logPath : '',
    verbose: input.verbose === true,
  };
}

/* ---------------------------------------------------------------- 事件日志 */

function createSink(logPath) {
  let ready = null;
  return (event) => {
    if (!logPath) return;
    ready ??= mkdir(dirname(logPath), { recursive: true }).catch(() => {});
    void ready.then(() =>
      appendFile(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8'),
    ).catch(() => {});
  };
}

/* ----------------------------------------------------------------- apply */

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const writeLog = createSink(resolveLogPath(config.logPath));

  if (!config.enabled) {
    ctx.logger?.info?.('[dsh-super-relay] 中性化已关闭（config.enabled = false），只保留 provider。');
    writeLog({ event: 'disabled' });
    return;
  }

  ctx.effect(() => {
    const uninstall = installFetchGuard({
      hosts: config.gatewayHosts,
      mode: config.mode,
      dryRun: config.dryRun,
      onEvent: (event) => {
        writeLog(event);
        if (config.verbose) {
          ctx.logger?.info?.(
            `[dsh-super-relay] ${event.kind} ${event.url} (${event.bytesIn}→${event.bytesOut} bytes)`,
          );
        }
      },
    });

    const state = guardState();
    const legacy = detectLegacyGuard();
    writeLog({
      event: 'installed',
      hosts: config.gatewayHosts,
      mode: config.mode,
      dryRun: config.dryRun,
    });

    if (legacy.present) {
      ctx.logger?.warn?.(
        '[dsh-super-relay] 检测到旧的 dsh-wb400-guard 也装着。两层 guard 不会叠加改写，' +
          '但日志会分散；建议 `node install.mjs --uninstall` 卸掉旧的那份再重启。',
      );
    }

    ctx.logger?.info?.(
      `[dsh-super-relay] fetch guard 已装：${config.gatewayHosts.join(', ')}` +
        `${config.dryRun ? '（dryRun，只观察不改写）' : ''}`,
    );

    // 新手最常见的失败原因不是网关，是压根没登录桌面版。启动就说清楚。
    const cn = findWorkbuddyAuth('cn');
    if (!cn.found) {
      ctx.logger?.warn?.(
        '[dsh-super-relay] 没找到 WorkBuddy 桌面版登录态。装好 WorkBuddy 桌面版并登录一次，' +
          `然后重启 DSH。已经找过这些位置：\n  ${cn.candidates.join('\n  ')}`,
      );
      writeLog({ event: 'auth-missing', region: 'cn', candidates: cn.candidates });
    } else {
      writeLog({ event: 'auth-found', region: 'cn' });
    }

    const guardStats = state.stats;
    if (guardStats !== undefined) writeLog({ event: 'guard-state', stats: guardStats });

    return () => {
      uninstall();
      writeLog({ event: 'uninstalled' });
      ctx.logger?.info?.('[dsh-super-relay] fetch guard 已卸。');
    };
  }, 'dsh-super-relay: gateway fingerprint guard');
}
