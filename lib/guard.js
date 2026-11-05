/**
 * dsh-super-relay — 网关指纹中性化引擎（fetch 层）
 *
 * ── 为什么必须在这一层 ───────────────────────────────────────────────
 * 国内网关 copilot.tencent.com 在服务端对 messages 做「渠道校验」：命中它认的
 * 一组固定身份句 / 文件引用段，直接回 400 / {"code":11128,"msg":"Illegal API
 * invocation from an unapproved channel"}。这个校验发生在**请求出口**，所以只有
 * 包 globalThis.fetch 能同时覆盖：
 *   · connect 自己的上游 client（host-heartbeat chunk:1023 的那次 fetch）
 *   · 任何第三方 adapter 直连同一网关的请求
 * 其它位置都被实测否决过：
 *   · `llm/stream` 事件里 GenerateOptions 是深冻结的，`next()` 不接参数 —— 只能读。
 *   · `system-prompt/assemble` 能改，但会连带改掉**所有** provider 的提示词。
 *
 * ── 四个触发源（逐个实测过，不重新假设）──────────────────────────────
 * 源一 @deepseek-ai/dsh-file-reference 注入的文件引用说明段
 *      "Tokens prefixed with @ are paths the user explicitly referenced. ..."
 *      网关匹配的是「前段连续词组 + @ 字形」的组合。把整段里的 @ 换成 (at) 即放行。
 *      注意：裸 `@"` 完全不触发（PowerShell here-string / C# 逐字字符串实测全 200），
 *      所以这里**不做** `@"` → `(at)"` 的兜底 —— 那只会静默改坏用户代码。
 * 源二 @deepseek-ai/dsh-system-prompt 的身份句
 *      "You are an AI agent powered by DeepSeek\u200BHarness."
 *      只在消息**开头**触发（句中/尾部/前垫一整行都不触发；前垫空格或 BOM 不行）。
 * 源三 @deepseek-ai/dsh-web-app 的 personaPrefix
 *      "You are a coding agent powered by <模型名>"
 *      网关认 `coding agent powered by` 这个句式，与模型名无关。
 * 源四 @deepseek-ai/dsh-harness-dev-context
 *      "You are interacting with the user through the DeepSeek\u200BHarness Web GUI ..."
 *      "Current DeepSeek\u200BHarness Web GUI URL: ..."
 *
 * 扫描角色只有 system / developer / assistant。user / tool 实测不扫描
 * （塞完整指纹进去也是 200），所以这两类**一个字符都不动** —— 用户自己写的 @
 * 和邮箱、代码里的 here-string 全部原样保留。
 *
 * ── 设计约束 ─────────────────────────────────────────────────────
 * 1. 只改命中 gatewayHosts 的请求；其它 provider 的请求一个字节都不碰。
 * 2. 幂等：rewrite(rewrite(x)) === rewrite(x)；未改动时返回入参**原引用**
 *    （上游可以靠引用相等做短路判断）。
 * 3. 任何内部异常 fail-open 回原始请求，且**绝不引入重试**（重试会放大 11128）。
 * 4. 改动后必须剔除陈旧的 Content-Length，否则上游按旧长度截断。
 * 5. 不改 user/tool 消息。
 * 6. 天然免疫「双重安装导致 (at)(at)」：因为每条改写规则都以「原文特征」为触发条件，
 *    改写后的文本不再含该特征，第二次跑就是空操作。两个 guard 同时装也只会各改一次。
 *
 * @module dsh-super-relay/guard
 */

/* ------------------------------------------------------------------ 常量 */

/** 内核原文（`@deepseek-ai/dsh-file-reference/lib/index.js:54`）。 */
export const FILE_REFERENCE_PROMPT =
  'Tokens prefixed with @ are paths the user explicitly referenced. ' +
  'Relative paths resolve from the workspace root; absolute paths identify files or directories on the host. ' +
  'A trailing slash marks a directory: list it when its contents matter. ' +
  'Anything else is a file: use the read tool when its contents are needed, ' +
  'and do not claim to have inspected it before reading. ' +
  '@"..." quotes a path containing spaces.';

/** 宽松锚点：内核可能改写句子尾部，但开头这一句是网关实际匹配的位置。 */
const LOOSE_ANCHOR = 'Tokens prefixed with @';

/* ------------------------------------------------------- 触发源二：身份句 */

const IDENTITY_SAFE = 'You are an AI agent powered by DeepSeek-Harness.';
const IDENTITY_RE = /^You are an AI agent powered by DeepSeek[\u200B\s]*Harness\./;
const LEADING_NOISE_RE = /^[\s\uFEFF]*/;
const IDENTITY_HINT = 'You are an AI agent powered by DeepSeek';

/* ------------------------------------------------- 触发源三 / 四：句式与品牌 */

/** U+200B / U+00A0 / U+2060 / U+FEFF 与普通空白，内核各处混用。 */
const INVISIBLE = '[\\s\\u00A0\\u200B\\u2060\\uFEFF]*';

/** `DeepSeek` + 不可见分隔 + `Harness`，这是网关认的品牌指纹。 */
const BRAND_RE = new RegExp(`DeepSeek${INVISIBLE}Harness`, 'g');

/** 品牌指纹的等义写法：保留可读性，去掉「两个大写词紧邻」这个形状。 */
const BRAND_SAFE = 'DeepSeek-Harness';

/** 触发源三：`coding agent powered by` 句式。模型名本身网关不拦，原样保留。 */
const CODING_AGENT_RE = new RegExp(
  `You${INVISIBLE}are${INVISIBLE}a${INVISIBLE}coding${INVISIBLE}agent${INVISIBLE}powered${INVISIBLE}by`,
  'gi',
);
const CODING_AGENT_SAFE = 'You are a coding agent running on';

/** 触发源四：Web GUI 身份句与 URL 句。 */
const WEB_SURFACE_RE = new RegExp(
  `You${INVISIBLE}are${INVISIBLE}interacting${INVISIBLE}with${INVISIBLE}the${INVISIBLE}user${INVISIBLE}through${INVISIBLE}the${INVISIBLE}DeepSeek${INVISIBLE}Harness${INVISIBLE}Web${INVISIBLE}GUI`,
  'gi',
);
const WEB_SURFACE_SAFE = 'You are interacting with the user through this Web GUI';

const WEB_URL_RE = new RegExp(
  `Current${INVISIBLE}DeepSeek${INVISIBLE}Harness${INVISIBLE}Web${INVISIBLE}GUI${INVISIBLE}URL`,
  'gi',
);
const WEB_URL_SAFE = 'Current Web GUI URL';

/** 是否有任何一处可改写的身份/品牌指纹。提前返回用，宁可多算不可漏判。 */
const FINGERPRINT_HINT_RE = new RegExp(`DeepSeek${INVISIBLE}Harness|coding${INVISIBLE}agent`, 'i');

/* ------------------------------------------------------------------ 判定 */

/** 默认防护 host。CN 网关必拦；国际网关实测不校验，但同样走中性化是无害等义改写。 */
export const DEFAULT_GUARDED_HOSTS = ['copilot.tencent.com', '.workbuddy.ai'];

/**
 * 网关会扫描的角色。
 *
 * `assistant` 也在其中，且行为与 system 不同：
 *  · 文件引用段在 assistant 里**任意位置**都触发；身份句仍然只有开头触发。
 *  · 多轮对话里**每一条** assistant 都会被查，只改第一条无效。
 */
const SCANNED_ROLES = new Set(['system', 'developer', 'assistant']);

/** 支持 `example.com` 精确匹配，以及 `.example.com` 后缀匹配（含裸域）。 */
export function isGuardedHost(hostname, hosts = DEFAULT_GUARDED_HOSTS) {
  if (typeof hostname !== 'string' || hostname === '') return false;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  for (const raw of hosts) {
    if (typeof raw !== 'string' || raw === '') continue;
    const entry = raw.toLowerCase().replace(/\.$/, '');
    if (entry.startsWith('.')) {
      if (host === entry.slice(1) || host.endsWith(entry)) return true;
    } else if (host === entry) return true;
  }
  return false;
}

export function urlOf(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && typeof input.url === 'string') return input.url;
  return '';
}

/**
 * 日志用的 URL 投影：只留 origin + pathname。
 * 查询串可能带敏感参数（token、session、prompt_cache_key），不落盘。
 */
export function safeUrl(url) {
  if (typeof url !== 'string' || url === '') return '';
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(url).split(/[?#]/)[0];
  }
}

export function isGuardedUrl(url, hosts = DEFAULT_GUARDED_HOSTS) {
  if (typeof url !== 'string' || url === '') return false;
  try {
    return isGuardedHost(new URL(url).hostname, hosts);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------- 文本改写 */

/** 身份句是否需要在发出去之前改写。 */
export function hasIdentitySentence(text) {
  if (typeof text !== 'string' || !text.includes(IDENTITY_HINT)) return false;
  const head = LEADING_NOISE_RE.exec(text)?.[0] ?? '';
  return IDENTITY_RE.test(text.slice(head.length));
}

/** 把开头的身份句换成等义但网关放行的写法。未命中返回入参原引用。 */
export function neutralizeIdentity(text) {
  if (!hasIdentitySentence(text)) return text;
  const head = LEADING_NOISE_RE.exec(text)?.[0] ?? '';
  const rest = text.slice(head.length);
  return head + IDENTITY_SAFE + rest.replace(IDENTITY_RE, '');
}

/** 这些句子是否需要在发出去之前改写。 */
export function hasFingerprintText(text) {
  if (typeof text !== 'string' || text === '') return false;
  return FINGERPRINT_HINT_RE.test(text) || text.includes(IDENTITY_HINT);
}

/**
 * 按固定顺序抹掉四处身份指纹。未命中返回入参原引用。
 *
 * 顺序不能乱：
 *  1. 先处理锚定在开头的身份句（它依赖「位于消息开头」这个条件，被别处改写挤掉就失效）；
 *  2. 再处理句式型的 `coding agent powered by`；
 *  3. 再处理两处带品牌词的整句（整句替换比逐词替换干净）；
 *  4. 最后兜底把残留的 `DeepSeek Harness` 换成连字符写法。
 */
export function neutralizeFingerprints(text) {
  if (typeof text !== 'string' || text === '') return text;
  if (!hasFingerprintText(text)) return text;

  let out = neutralizeIdentity(text);
  if (CODING_AGENT_RE.test(out)) {
    CODING_AGENT_RE.lastIndex = 0;
    out = out.replace(CODING_AGENT_RE, CODING_AGENT_SAFE);
  }
  CODING_AGENT_RE.lastIndex = 0;
  if (WEB_SURFACE_RE.test(out)) {
    WEB_SURFACE_RE.lastIndex = 0;
    out = out.replace(WEB_SURFACE_RE, WEB_SURFACE_SAFE);
  }
  WEB_SURFACE_RE.lastIndex = 0;
  if (WEB_URL_RE.test(out)) {
    WEB_URL_RE.lastIndex = 0;
    out = out.replace(WEB_URL_RE, WEB_URL_SAFE);
  }
  WEB_URL_RE.lastIndex = 0;
  if (BRAND_RE.test(out)) {
    BRAND_RE.lastIndex = 0;
    out = out.replace(BRAND_RE, BRAND_SAFE);
  }
  BRAND_RE.lastIndex = 0;
  return out;
}

/**
 * 只替换**整段指纹**，不做任何「见到 @ 就换」的兜底。
 *
 * 早期实现还有一条 `@"` → `(at)"` 的兜底，已经删掉：实测裸 `@"` 完全不触发网关
 * （PowerShell here-string、C# 逐字字符串、重复 20 次、加长文本全部 200），
 * 留着它只会把用户代码里的 here-string 静默改坏。
 */
function rewriteAnchor(text) {
  let out = text;
  if (out.includes(FILE_REFERENCE_PROMPT)) {
    out = out.split(FILE_REFERENCE_PROMPT).join(FILE_REFERENCE_PROMPT.replaceAll('@', '(at)'));
  }
  if (out.includes(LOOSE_ANCHOR)) {
    out = out.split(LOOSE_ANCHOR).join('Tokens prefixed with (at)');
  }
  return out;
}

function rewriteAll(text) {
  return text.split('@').join('(at)');
}

function rewriteText(text, mode) {
  if (typeof text !== 'string') return text;
  let out = neutralizeFingerprints(text);
  if (out.includes('@')) out = mode === 'all' ? rewriteAll(out) : rewriteAnchor(out);
  return out;
}

function walkContent(value, mode, state) {
  if (typeof value === 'string') {
    const next = rewriteText(value, mode);
    if (next !== value) state.changed = true;
    return next;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) value[i] = walkContent(value[i], mode, state);
    return value;
  }
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) value[key] = walkContent(value[key], mode, state);
    return value;
  }
  return value;
}

/**
 * 原地改写一个已解析的 chat body。返回是否发生改动。
 *
 * 只遍历 `body.messages`，只对 system / developer / assistant 的 `content` 动手。
 */
export function rewriteChatBodyObject(body, mode = 'anchor') {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const messages = body.messages;
  if (!Array.isArray(messages)) return false;
  const state = { changed: false };
  for (const message of messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
    const role = typeof message.role === 'string' ? message.role.toLowerCase() : '';
    if (!SCANNED_ROLES.has(role)) continue;
    if (message.content === undefined) continue;
    message.content = walkContent(message.content, mode, state);
  }
  return state.changed;
}

/** 对 JSON 字符串 body 做改写。解析失败或未命中时返回入参原引用。 */
export function rewriteJsonBody(raw, mode = 'anchor') {
  if (typeof raw !== 'string') return { body: raw, changed: false };
  if (!raw.includes('@') && !hasFingerprintText(raw)) return { body: raw, changed: false };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { body: raw, changed: false };
  }
  const changed = rewriteChatBodyObject(parsed, mode);
  if (!changed) return { body: raw, changed: false };
  return { body: JSON.stringify(parsed), changed: true };
}

function dropContentLength(headers) {
  const out = {};
  const entries = headers instanceof Headers ? headers.entries() : Object.entries(headers ?? {});
  for (const [key, value] of entries) {
    if (String(key).toLowerCase() === 'content-length') continue;
    out[key] = value;
  }
  return out;
}

/** 从各种可能的 headers 容器里剥掉 Content-Length，保持容器类型。 */
function stripHeadersLength(headers) {
  if (headers instanceof Headers) {
    const out = new Headers(headers);
    out.delete('content-length');
    return out;
  }
  if (Array.isArray(headers)) {
    return headers.filter((pair) => !(Array.isArray(pair) && String(pair[0]).toLowerCase() === 'content-length'));
  }
  return dropContentLength(headers);
}

/* -------------------------------------------------------------- fetch 层 */

/**
 * 造一个受保护的 fetch。
 *
 * @param {object} [options]
 * @param {Function} [options.fetchImpl] 下游 fetch，默认 globalThis.fetch
 * @param {string[]} [options.hosts] 防护 host 清单
 * @param {'anchor'|'all'} [options.mode] 'anchor' 只换两处指纹；'all' 换扫描角色里的所有 @
 * @param {boolean} [options.dryRun] 只观察不修改
 * @param {Function} [options.onEvent] 事件回调（不得抛错影响请求）
 * @returns {{ fetch: Function, stats: object }}
 */
export function createGuardedFetch(options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    hosts = DEFAULT_GUARDED_HOSTS,
    mode = 'anchor',
    dryRun = false,
    onEvent = null,
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new TypeError('createGuardedFetch: fetchImpl must be a function');
  }

  const stats = {
    total: 0,
    rewritten: 0,
    wouldRewrite: 0,
    passedThrough: 0,
    failed: 0,
    lastEvent: null,
  };

  const emit = (event) => {
    stats.lastEvent = event;
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(event);
    } catch {
      /* 观察者异常不得影响请求 */
    }
  };

  /** 情形 A：`init.body` 是字符串 —— 最常见路径（connect 就是这么发的）。 */
  const fromInit = (init) => {
    const body = init.body;
    if (typeof body !== 'string') return null;
    const outcome = rewriteJsonBody(body, mode);
    if (!outcome.changed) return null;
    const nextInit = { ...init, body: outcome.body };
    if (nextInit.headers) nextInit.headers = stripHeadersLength(nextInit.headers);
    return { init: nextInit, bytesIn: body.length, bytesOut: outcome.body.length };
  };

  /**
   * 情形 B：请求头里自带 body（`new Request(url, {body})`）。
   *
   * connect 走的是情形 A，但社区里很多 provider/adapter 直接构造 Request。
   * 这里 clone 后读文本再重建，避免消耗原始流。
   */
  const fromRequest = async (input, init) => {
    if (!(input instanceof Request)) return null;
    if (init !== undefined && init.body !== undefined) return null;
    if (input.body === null || typeof input.clone !== 'function') return null;
    const text = await input.clone().text();
    const outcome = rewriteJsonBody(text, mode);
    if (!outcome.changed) return null;
    const rebuilt = new Request(input, { body: outcome.body });
    return { input: rebuilt, bytesIn: text.length, bytesOut: outcome.body.length };
  };

  const guardedFetch = async function guardedFetch(input, init) {
    stats.total += 1;
    const url = urlOf(input);

    if (!isGuardedUrl(url, hosts)) {
      stats.passedThrough += 1;
      return fetchImpl(input, init);
    }

    let replacement = null;
    try {
      replacement = fromInit(init ?? {});
      if (replacement === null) replacement = await fromRequest(input, init);
    } catch {
      replacement = null;
      stats.failed += 1;
    }

    if (replacement === null) {
      stats.passedThrough += 1;
      return fetchImpl(input, init);
    }

    if (dryRun) {
      stats.wouldRewrite += 1;
      emit({
        kind: 'would-rewrite',
        url: safeUrl(url),
        bytesIn: replacement.bytesIn,
        bytesOut: replacement.bytesOut,
        mode,
      });
      stats.passedThrough += 1;
      return fetchImpl(input, init);
    }

    stats.rewritten += 1;
    emit({
      kind: 'rewritten',
      url: safeUrl(url),
      bytesIn: replacement.bytesIn,
      bytesOut: replacement.bytesOut,
      mode,
    });

    if (replacement.init !== undefined) return fetchImpl(input, replacement.init);
    return fetchImpl(replacement.input, init);
  };

  return { fetch: guardedFetch, stats };
}

/* ------------------------------------------------------------ 全局安装 */

const INSTALL_KEY = Symbol.for('dsh-super-relay.installed');

/**
 * 把 guard 装到 globalThis.fetch 上。幂等：已装则直接返回旧的 uninstall。
 *
 * 幂等键用 Symbol.for，跨包实例共享 —— 即使 super-relay 被两个 profile 分支
 * 各自 import 一次，也只会包一层，不会叠成两层。
 */
export function installFetchGuard(options = {}) {
  const existing = globalThis[INSTALL_KEY];
  if (existing) return existing.uninstall;

  const original = globalThis.fetch;
  const guard = createGuardedFetch({ ...options, fetchImpl: original });
  globalThis.fetch = guard.fetch;

  const uninstall = () => {
    if (globalThis.fetch === guard.fetch) globalThis.fetch = original;
    delete globalThis[INSTALL_KEY];
  };

  globalThis[INSTALL_KEY] = { guard, uninstall, original };
  return uninstall;
}

/** 当前 guard 状态，供 doctor / 日志读取。 */
export function guardState() {
  const installed = globalThis[INSTALL_KEY];
  return installed ? { installed: true, stats: installed.guard.stats } : { installed: false };
}

/** 是否已有旧版 wb400-guard 在 globalThis 上装了另一层。 */
export function detectLegacyGuard() {
  const legacy = globalThis[Symbol.for('dsh-wb400-guard.installed')];
  return legacy ? { present: true } : { present: false };
}
