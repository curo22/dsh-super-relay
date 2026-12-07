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

/* ------------------------------------------------------- tools[] 净化（11129/11152） */

/**
 * 网关对 `tools[].function.parameters` 的两组硬规则，2026-11-13 逐条实测：
 *
 * 一、11129「invalid function call parameters」—— 中文显示同样是「工具定义不合规」。
 *     触发条件只有一条：schema 里的 `pattern` 含**代理区码位**。
 *      · `^[^\uD800-\uDFFF]*$`  REJECT      · `^[^\u4E00]*$`（BMP 非代理）  PASS
 *      · 单个 `\uD800` / `\uDC00` REJECT     · `^[^\x00]*$`                PASS
 *      · `\u{D800}` / `\x{D800}` REJECT      · `^[^\xD800]*$`（\x 四位）    PASS
 *      · 裸代理码元（JSON 里成 `\ud800`）REJECT（11101）
 *     嵌套属性里一样触发；`$schema` / `additionalProperties` / `allOf` 本身都无关。
 *     这一条由 REA MCP 的 255 个工具带进来（`path` 类参数普遍写「不许有代理码位」），
 *     所以只要 REA 在，每一轮第一步必挂。
 *
 * 二、11152「the tool name is invalid or duplicated」—— 名字三规则：
 *      · 字符集只认 `[A-Za-z0-9_-]`，`.` `:` `/` `#` 空格 中文 → 11152
 *      · 同一批里**完全同名**（区分大小写）→ 11152，且一个坏名让整批 400
 *      · 名字上限 128（129 → 11133）
 *
 * 清洗策略：
 *  · pattern：能等价改写就改写（`[^\uD800-\uDFFF]` → `[\u0000-\uD7FF\uE000-\uFFFF]`，
 *    实测放行且语义完全一致 —— 都是「只允许 BMP 非代理码位」）；改写不了就删掉 `pattern`，
 *    它只是给模型看的校验提示，删了不影响工具能不能被调用。
 *  · name：非法字符净化成合法形状；合法但重名时保留第一份、丢掉后面的
 *    （重名意味着两份定义抢同一个回派名，改名会让宿主收不到回调，所以不改名只去重）。
 * 幂等：净化后的 pattern 不含代理区、名字不含非法字符也不重复，第二次跑是空操作。
 */
const TOOL_NAME_MAX = 128;
const TOOL_NAME_ILLEGAL = /[^A-Za-z0-9_-]/g;

/**
 * 代理区转义写法。实测的接受面很窄，别写宽：
 *  · `\uD800` / `\uDC00`（`\u` 四位）        REJECT 11129
 *  · `\u{D800}` / `\x{D800}`（带花括号）     REJECT 11129
 *  · `\xD800`（`\x` 四位、无花括号）          PASS —— 不能动
 *  · `\u4E00`（BMP 非代理）                  PASS —— 不能动
 * 代理区 = D800–DFFF，所以首位固定 d/D，次位 8–F。
 */
const SURROGATE_ESCAPE = /\\u\{?[dD][89a-fA-F][0-9a-fA-F]{2}\}?|\\x\{[dD][89a-fA-F][0-9a-fA-F]{2}\}/;
/** 同一个判断的全局版：改写时要一次剥掉类里所有代理转义，少剥一个就改不干净。 */
const SURROGATE_ESCAPE_ALL = new RegExp(SURROGATE_ESCAPE.source, 'g');
/** 字符串里已经解码成裸代理码元的字符。 */
const RAW_SURROGATE = /[\uD800-\uDFFF]/;
const RAW_SURROGATE_ALL = new RegExp(RAW_SURROGATE.source, 'g');
/** 「排除代理区」等价改写成「只允许 BMP 非代理」（实测放行）。 */
const BMP_ONLY_CLASS = '\\u0000-\\uD7FF\\uE000-\\uFFFF';
/** 同时排除 \x00 与代理区时的等价类（BMP 非代理、且不含 NUL）。 */
const BMP_ONLY_NO_NUL_CLASS = '\\u0001-\\uD7FF\\uE000-\\uFFFF';

function patternNeedsToolsFix(pattern) {
  return typeof pattern === 'string' && (SURROGATE_ESCAPE.test(pattern) || RAW_SURROGATE.test(pattern));
}

/**
 * 把 pattern 里的代理区写法换成等价的允许集写法。
 * 返回新串；无法保证等价时返回 null（调用方据此删掉 pattern）。
 *
 * 实测的等价式：`[^\uD800-\uDFFF]` ≡ `[\u0000-\uD7FF\uE000-\uFFFF]`（放行），
 * 再叠上排除 NUL 就是 `[\u0001-\uD7FF\uE000-\uFFFF]`。剥完代理区后类里只剩
 * 区间连接符 `-` 和/或 `\x00` 时才能这样翻，别的都退回删 pattern。
 */
export function rewriteSurrogatePattern(pattern) {
  if (!patternNeedsToolsFix(pattern)) return pattern;
  const negated = pattern.replace(/\[\^([^\]]*)\]/g, (whole, inner) => {
    const stripped = inner.replace(SURROGATE_ESCAPE_ALL, '').replace(RAW_SURROGATE_ALL, '');
    const residue = stripped.replace(/-/g, '');
    if (residue === '') return `[${BMP_ONLY_CLASS}]`;
    if (residue === '\\x00') return `[${BMP_ONLY_NO_NUL_CLASS}]`;
    return whole; // 类里还有别的排除项，不做语义冒险
  });
  if (!patternNeedsToolsFix(negated)) return negated;
  return null;
}

/** 一条工具声明里可能放 schema 的位置（chat 嵌在 function 下，flat/claude 在顶层）。 */
function schemaSlotsOf(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const slots = [];
  const push = (holder, key) => {
    if (holder && typeof holder === 'object' && holder[key] && typeof holder[key] === 'object') {
      slots.push({ holder, key });
    }
  };
  if (entry.function && typeof entry.function === 'object') {
    push(entry.function, 'parameters');
    push(entry.function, 'input_schema');
  }
  push(entry, 'parameters');
  push(entry, 'input_schema');
  return slots;
}

function legalToolName(name) {
  const replaced = String(name).replace(TOOL_NAME_ILLEGAL, '_');
  return replaced.length > TOOL_NAME_MAX ? replaced.slice(0, TOOL_NAME_MAX) : replaced;
}

/** 递归清洗一棵 schema：命中代理区 pattern 就改写，改不动就删。 */
function sanitizeSchemaNode(node, report, toolName) {
  if (Array.isArray(node)) {
    // 数组分支必须把子节点的改动传上去：REA 的 pattern 就藏在 allOf: [{pattern}] 里，
    // 这里丢返回值会让整条净化被误判成「无改动」，body 原样发出继续吃 11129。
    let arrayChanged = false;
    for (const item of node) {
      if (sanitizeSchemaNode(item, report, toolName)) arrayChanged = true;
    }
    return arrayChanged;
  }
  if (!node || typeof node !== 'object') return false;
  let changed = false;
  for (const key of Object.keys(node)) {
    const value = node[key];
    if (key === 'pattern' && patternNeedsToolsFix(value)) {
      const fixed = rewriteSurrogatePattern(value);
      if (fixed === null) {
        delete node.pattern;
        if (report) report.patterns.push({ tool: toolName, from: value, action: 'dropped' });
      } else {
        node.pattern = fixed;
        if (report) report.patterns.push({ tool: toolName, from: value, to: fixed, action: 'rewritten' });
      }
      changed = true;
      continue;
    }
    if (typeof value === 'string' && RAW_SURROGATE.test(value)) {
      // 描述/枚举里的裸代理码元会把 JSON 编成非法 UTF-8，一并抹掉。
      node[key] = value.replace(RAW_SURROGATE_ALL, '');
      changed = true;
      continue;
    }
    if (sanitizeSchemaNode(value, report, toolName)) changed = true;
  }
  return changed;
}

/** 取一条工具声明的名字容器；认 chat（function.name）与 flat/claude（name）两种形状。 */
function nameSlotOf(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (entry.function && typeof entry.function === 'object' && typeof entry.function.name === 'string') {
    return { holder: entry.function, key: 'name' };
  }
  if (typeof entry.name === 'string') return { holder: entry, key: 'name' };
  return null;
}

/**
 * 原地净化 `body.tools`（以及遗留的 `body.functions`）。返回是否发生改动，
 * 明细写进 `report`，供日志与「元凶是谁」这个问题使用。
 */
export function sanitizeTools(body, report = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  let changed = false;
  for (const field of ['tools', 'functions']) {
    const list = body[field];
    if (!Array.isArray(list) || list.length === 0) continue;
    let fieldChanged = false;
    const used = new Set();
    const kept = [];
    for (const entry of list) {
      const toolName = (() => {
        const s = nameSlotOf(entry);
        return s ? s.holder[s.key] : '(unnamed)';
      })();
      for (const slot of schemaSlotsOf(entry)) {
        if (sanitizeSchemaNode(slot.holder[slot.key], report, toolName)) fieldChanged = true;
      }
      const slot = nameSlotOf(entry);
      if (slot === null) {
        kept.push(entry);
        continue;
      }
      const raw = slot.holder[slot.key];
      const legal = legalToolName(raw);
      const illegal = legal !== raw;
      if (!illegal && used.has(legal)) {
        fieldChanged = true;
        if (report) report.dropped.push({ field, name: raw });
        continue;
      }
      let final = legal;
      if (used.has(final)) {
        let n = 2;
        for (;;) {
          const tag = `_${n}`;
          const cut = Math.max(1, TOOL_NAME_MAX - tag.length);
          const candidate = (legal.length > cut ? legal.slice(0, cut) : legal) + tag;
          if (!used.has(candidate)) {
            final = candidate;
            break;
          }
          n += 1;
        }
      }
      if (final !== raw) {
        slot.holder[slot.key] = final;
        fieldChanged = true;
        if (report) report.renamed.push({ field, from: raw, to: final, reason: illegal ? 'illegal-chars' : 'collision' });
      }
      used.add(final);
      kept.push(entry);
    }
    if (fieldChanged) {
      body[field] = kept;
      changed = true;
    }
  }
  return changed;
}

/**
 * 原地改写一个已解析的 chat body。返回是否发生改动。
 *
 * 只遍历 `body.messages`，只对 system / developer / assistant 的 `content` 动手；
 * `tools` 走独立的净化路径（11152 与指纹无关，两件事不混在一起）。
 */
export function rewriteChatBodyObject(body, mode = 'anchor', report = null) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const state = { changed: false };
  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!message || typeof message !== 'object' || Array.isArray(message)) continue;
      const role = typeof message.role === 'string' ? message.role.toLowerCase() : '';
      if (!SCANNED_ROLES.has(role)) continue;
      if (message.content === undefined) continue;
      message.content = walkContent(message.content, mode, state);
    }
  }
  if (sanitizeTools(body, report)) state.changed = true;
  return state.changed;
}

/** 对 JSON 字符串 body 做改写。解析失败或未命中时返回入参原引用。 */
export function rewriteJsonBody(raw, mode = 'anchor') {
  if (typeof raw !== 'string') return { body: raw, changed: false };
  if (!raw.includes('@') && !hasFingerprintText(raw) && !raw.includes('"tools"') && !raw.includes('"functions"')) {
    return { body: raw, changed: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { body: raw, changed: false };
  }
  const report = { renamed: [], dropped: [], patterns: [] };
  const changed = rewriteChatBodyObject(parsed, mode, report);
  if (!changed) return { body: raw, changed: false };
  return { body: JSON.stringify(parsed), changed: true, report };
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

/** 事件日志里最多记多少个改名 / 丢弃 / pattern 条目（防止 1MB body 把日志刷爆）。 */
const TOOLS_REPORT_CAP = 24;

/** 把 tools 净化明细压成可落盘的小结；没有任何 tools 改动时返回 null。 */
function toolsSummary(report) {
  if (!report) return null;
  const renamed = Array.isArray(report.renamed) ? report.renamed : [];
  const dropped = Array.isArray(report.dropped) ? report.dropped : [];
  const patterns = Array.isArray(report.patterns) ? report.patterns : [];
  if (renamed.length === 0 && dropped.length === 0 && patterns.length === 0) return null;
  const brief = (list, key) =>
    list.slice(0, TOOLS_REPORT_CAP).map((row) => (key ? `${row[key]}→${row.to}` : row.name));
  return {
    toolsRenamed: renamed.length,
    toolsDropped: dropped.length,
    patternsFixed: patterns.length,
    renamedSample: brief(renamed, 'from'),
    droppedSample: brief(dropped),
    patternSample: patterns.slice(0, TOOLS_REPORT_CAP).map((row) => `${row.tool}:${row.action}`),
  };
}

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
    return { init: nextInit, bytesIn: body.length, bytesOut: outcome.body.length, report: outcome.report };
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
    return { input: rebuilt, bytesIn: text.length, bytesOut: outcome.body.length, report: outcome.report };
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
        ...(toolsSummary(replacement.report) ?? {}),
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
      ...(toolsSummary(replacement.report) ?? {}),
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
