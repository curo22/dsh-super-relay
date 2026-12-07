/**
 * dsh-super-relay — 改写用例集
 *
 * 每个用例对应一条**实测过**的网关行为，不是凭空设想的期望值。
 * `bin/relay.mjs selftest` 直接跑这个文件，`node --test test/` 也跑同一批，
 * 保证「安装脚本自测」和「持续回归」用的是同一套判据。
 *
 * 用例登记的实测依据：
 *  · 网关对 system / developer / assistant 做渠道校验，对 user / tool 不做。
 *  · 文件引用段在 assistant 里任意位置都触发；身份句只在消息开头触发。
 *  · 裸 `@"` 不触发（PowerShell here-string 实测 200），所以不能被兜底改坏。
 *  · 11128 是确定性拒绝，同 body 连发 5 次结果一致 —— 所以这里不做任何重试断言。
 *
 * @module dsh-super-relay/test/cases
 */

import {
  DEFAULT_GUARDED_HOSTS,
  FILE_REFERENCE_PROMPT,
  createGuardedFetch,
  guardState,
  hasIdentitySentence,
  installFetchGuard,
  isGuardedHost,
  isGuardedUrl,
  neutralizeFingerprints,
  neutralizeIdentity,
  rewriteJsonBody,
  rewriteSurrogatePattern,
  safeUrl,
  sanitizeTools,
} from '../lib/guard.js';

/** 内核实际注入的身份句：DeepSeek 与 Harness 之间有 U+200B。 */
const IDENTITY = 'You are an AI agent powered by DeepSeek\u200BHarness.';

function body(messages) {
  return JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages });
}

function message(role, content) {
  return { role, content };
}

/** OpenAI chat 形状的一条工具声明；不传 parameters 时用最小空对象 schema。 */
function chatTool(name, parameters) {
  return {
    type: 'function',
    function: {
      name,
      description: 'd',
      parameters: parameters ?? { type: 'object', properties: {} },
    },
  };
}

/** 取回 body 里每条工具的名字，两种形状都认。 */
function namesOf(body) {
  return (body.tools ?? []).map((t) => t.function?.name ?? t.name);
}

function emptyReport() {
  return { renamed: [], dropped: [], patterns: [] };
}

/**
 * 每个用例返回 { name, run } 或直接是一个函数。
 * `run` 抛错即失败，返回字符串即失败原因；返回 undefined 即通过。
 */
export const CASES = [
  {
    name: '文件引用段里的 @ 全换成 (at)',
    run() {
      const raw = body([message('system', `Intro.\n\n${FILE_REFERENCE_PROMPT}\n\nMore.`)]);
      const out = rewriteJsonBody(raw, 'anchor');
      if (!out.changed) return '没有判定为已改写';
      const text = JSON.parse(out.body).messages[0].content;
      if (text.includes('Tokens prefixed with @')) return '锚点句里的 @ 还在';
      if (!text.includes('Tokens prefixed with (at)')) return '没有出现 (at) 形式';
      if (!text.includes('Intro.') || !text.includes('More.')) return '上下文被削掉了';
    },
  },
  {
    name: 'user 消息的 @ 一个字符都不动',
    run() {
      const content = `看下 @src/index.ts 和 a@b.com，还有 ${FILE_REFERENCE_PROMPT}`;
      const raw = body([message('system', 'plain'), message('user', content)]);
      const out = rewriteJsonBody(raw, 'all');
      if (out.changed) return 'mode=all 也不该动 user 消息';
      if (JSON.parse(out.body).messages[1].content !== content) return 'user 内容被改了';
    },
  },
  {
    name: 'tool 消息的 @ 一个字符都不动',
    run() {
      const content = `stdout: user@host $ echo @"hello"`;
      const raw = body([message('tool', content)]);
      if (rewriteJsonBody(raw, 'all').changed) return 'tool 消息被改了';
    },
  },
  {
    name: 'mode=all 时 assistant 消息里的 @ 全换 (at)',
    run() {
      const raw = body([message('assistant', 'see @a.txt and @b.md')]);
      const out = rewriteJsonBody(raw, 'all');
      if (!out.changed) return 'mode=all 没有判定为已改写';
      const text = JSON.parse(out.body).messages[0].content;
      if (text !== 'see (at)a.txt and (at)b.md') return `改写结果不对：${JSON.stringify(text)}`;
      if (text.includes('@')) return '改写产物里还留着原始 @';
    },
  },
  {
    name: 'assistant 消息里的文件引用段也改写（多轮里每一条都要改）',
    run() {
      const raw = body([
        message('assistant', `第一轮：${FILE_REFERENCE_PROMPT}`),
        message('assistant', `第二轮：${FILE_REFERENCE_PROMPT}`),
      ]);
      const out = rewriteJsonBody(raw, 'anchor');
      if (!out.changed) return '没有判定为已改写';
      const list = JSON.parse(out.body).messages;
      for (const [i, m] of list.entries()) {
        if (m.content.includes('Tokens prefixed with @')) return `第 ${i + 1} 条 assistant 没改`;
      }
    },
  },
  {
    name: '开头身份句被换成等义写法（含零宽字符变体）',
    run() {
      for (const variant of [IDENTITY, `\uFEFF${IDENTITY}`, `\n\n${IDENTITY}`]) {
        const safe = neutralizeIdentity(variant);
        if (safe === variant) return `未命中：${JSON.stringify(variant.slice(0, 20))}`;
        if (!safe.includes('DeepSeek-Harness.')) return '结果里没有 DeepSeek-Harness';
        if (safe.startsWith('You are an AI agent powered by DeepSeek\u200B')) return '旧写法还在开头';
      }
    },
  },
  {
    name: '前垫一整行文字后不再判定为开头身份句',
    run() {
      const text = `Preamble line.\n${IDENTITY}`;
      if (hasIdentitySentence(text)) return '被误判成开头身份句';
      const safe = neutralizeFingerprints(text);
      if (!safe.includes('You are an AI agent powered by')) return '身份句前缀被削掉了（不该动）';
    },
  },
  {
    name: 'coding agent / Web GUI 两处句式被中性化',
    run() {
      const text =
        'You are a coding agent powered by deepseek-v4.1-flash. ' +
        'You are interacting with the user through the DeepSeek\u200BHarness Web GUI at ' +
        'Current DeepSeek\u200BHarness Web GUI URL: http://127.0.0.1:43120.';
      const safe = neutralizeFingerprints(text);
      if (safe.includes('coding agent powered by')) return 'coding agent 句式没改';
      if (safe.includes('through the DeepSeek')) return 'Web GUI 身份句没改';
      if (safe.includes('Current DeepSeek')) return 'Web GUI URL 句没改';
      if (!safe.includes('deepseek-v4.1-flash')) return '模型名被误删（网关不拦它）';
      if (!safe.includes('http://127.0.0.1:43120')) return 'URL 被误删';
    },
  },
  {
    name: '幂等：改写两次结果与一次相同',
    run() {
      const raw = body([
        message('system', `${IDENTITY}\n\n${FILE_REFERENCE_PROMPT}`),
        message('assistant', `You are a coding agent powered by glm-5.3`),
      ]);
      const once = rewriteJsonBody(raw, 'anchor');
      const twice = rewriteJsonBody(once.body, 'anchor');
      if (twice.changed) return '第二次仍然判定为已改写（会叠 (at)(at)）';
      if (twice.body !== once.body) return '第二次改变了内容';
    },
  },
  {
    name: '未命中时返回入参原引用（调用方可靠引用相等短路）',
    run() {
      const raw = body([message('system', '正常提示词，没有任何指纹。')]);
      const out = rewriteJsonBody(raw, 'anchor');
      if (out.changed) return '误判为已改写';
      if (out.body !== raw) return '返回的不是原引用';
    },
  },
  {
    name: '裸 @" 不被兜底改坏（PowerShell here-string 保护）',
    run() {
      const content = '示例：\n$text = @"\nhello\n"@\nWrite-Host $text';
      const raw = body([message('system', content)]);
      const out = rewriteJsonBody(raw, 'anchor');
      if (out.changed) return '把用户代码里的 here-string 改了';
      if (!JSON.parse(out.body).messages[0].content.includes('@"')) return 'here-string 标识被破坏';
    },
  },
  {
    name: '坏 JSON fail-open，不抛错',
    run() {
      const raw = 'this is not json but has @ and coding agent';
      const out = rewriteJsonBody(raw, 'anchor');
      if (out.changed) return '坏 JSON 被判定为已改写';
      if (out.body !== raw) return '返回内容变了';
    },
  },
  {
    name: 'Content-Length 被剔除，其它 header 保留',
    async run() {
      let captured;
      const stub = async (input, init) => {
        captured = { url: String(input), init };
        return new Response('{}', { status: 200 });
      };
      const guard = createGuardedFetch({ fetchImpl: stub });
      await guard.fetch('https://copilot.tencent.com/v2/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Content-Length': '9999', 'x-keep': 'yes' },
        body: body([message('system', FILE_REFERENCE_PROMPT)]),
      });
      const headers = captured.init.headers;
      const keys = Object.keys(headers).map((k) => k.toLowerCase());
      if (keys.includes('content-length')) return 'Content-Length 没被剔除';
      if (!keys.includes('x-keep')) return '其它 header 被误删';
      if (!captured.init.body.includes('(at)')) return 'body 没被改写';
      if (guard.stats.rewritten !== 1) return `stats.rewritten=${guard.stats.rewritten}`;
    },
  },
  {
    name: '非防护 host 完全透传（同一个 init 引用，一个字节都不碰）',
    async run() {
      let captured;
      const stub = async (input, init) => {
        captured = { input, init };
        return new Response('{}');
      };
      const guard = createGuardedFetch({ fetchImpl: stub });
      const init = { method: 'POST', body: body([message('system', FILE_REFERENCE_PROMPT)]) };
      await guard.fetch('https://api.openai.com/v1/chat/completions', init);
      if (captured.init !== init) return 'init 被复制了（不该动非防护 host）';
      if (guard.stats.passedThrough !== 1) return 'passedThrough 计数不对';
    },
  },
  {
    name: 'dryRun 只观察不改写',
    async run() {
      let captured;
      const stub = async (input, init) => {
        captured = init;
        return new Response('{}');
      };
      const events = [];
      const guard = createGuardedFetch({ fetchImpl: stub, dryRun: true, onEvent: (e) => events.push(e) });
      const original = body([message('system', FILE_REFERENCE_PROMPT)]);
      await guard.fetch('https://copilot.tencent.com/v2/chat/completions', { method: 'POST', body: original });
      if (captured.body !== original) return 'dryRun 下 body 还是被改了';
      if (guard.stats.wouldRewrite !== 1) return 'wouldRewrite 计数不对';
      if (guard.stats.rewritten !== 0) return 'rewritten 不该增长';
      if (events[0]?.kind !== 'would-rewrite') return '没发出 would-rewrite 事件';
    },
  },
  {
    name: 'Request 对象路径（不带 init.body）也能改写',
    async run() {
      let captured;
      const stub = async (input, init) => {
        captured = { input, init };
        return new Response('{}');
      };
      const guard = createGuardedFetch({ fetchImpl: stub });
      const request = new Request('https://copilot.tencent.com/v2/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: body([message('system', FILE_REFERENCE_PROMPT)]),
      });
      await guard.fetch(request);
      const text = captured.input instanceof Request ? await captured.input.text() : String(captured.init?.body);
      if (!text.includes('(at)')) return 'Request 路径没有改写';
      if (text.includes('Tokens prefixed with @')) return '锚点句还在';
    },
  },
  {
    name: 'observer 抛错不影响请求',
    async run() {
      const guard = createGuardedFetch({
        fetchImpl: async () => new Response('{}', { status: 200 }),
        onEvent: () => {
          throw new Error('observer boom');
        },
      });
      const res = await guard.fetch('https://copilot.tencent.com/v2/chat/completions', {
        method: 'POST',
        body: body([message('system', FILE_REFERENCE_PROMPT)]),
      });
      if (res.status !== 200) return '请求被 observer 的异常带崩了';
    },
  },
  {
    name: 'host 匹配：精确 + 后缀 + 尾点 + 大小写',
    run() {
      if (!isGuardedHost('copilot.tencent.com')) return '精确匹配失败';
      if (!isGuardedHost('COPILOT.TENCENT.COM')) return '大小写不敏感失败';
      if (!isGuardedHost('copilot.tencent.com.')) return '尾点没处理';
      if (!isGuardedHost('api.workbuddy.ai')) return '后缀匹配失败（.workbuddy.ai）';
      if (!isGuardedHost('workbuddy.ai')) return '裸域后缀匹配失败';
      if (isGuardedHost('evil-workbuddy.ai')) return '后缀匹配过于宽松';
      if (isGuardedHost('copilot.tencent.com.evil.test')) return '被前缀伪装骗过了';
      if (!isGuardedUrl('https://api.workbuddy.ai/v1/chat/completions')) return 'URL 判定失败（国际网关应被覆盖）';
      if (isGuardedUrl('not a url')) return '坏 URL 应判为 false';
      if (isGuardedUrl('https://api.openai.com/v1/chat/completions')) return '非防护 host 被误判为防护';
    },
  },
  {
    name: 'safeUrl 去掉查询串（token 不落盘）',
    run() {
      const projected = safeUrl('https://copilot.tencent.com/v2/chat/completions?token=secret&x=1');
      if (projected !== 'https://copilot.tencent.com/v2/chat/completions') return `得到 ${projected}`;
      if (projected.includes('secret')) return 'token 泄漏到日志投影里';
    },
  },
  {
    name: 'installFetchGuard 幂等：重复安装只包一层，卸载还原',
    async run() {
      const original = globalThis.fetch;
      const uninstallA = installFetchGuard({ hosts: ['guard-test.invalid'] });
      const patched = globalThis.fetch;
      const uninstallB = installFetchGuard({ hosts: ['guard-test.invalid'] });
      if (globalThis.fetch !== patched) return '第二次安装又包了一层';
      if (uninstallA !== uninstallB) return '两次拿到不同的 uninstall';
      if (!guardState().installed) return 'guardState 报未安装';
      uninstallA();
      if (globalThis.fetch !== original) return '卸载后没还原原始 fetch';
      if (guardState().installed) return '卸载后状态仍为已安装';
    },
  },
  {
    name: '默认防护 host 覆盖 CN 与国际网关',
    run() {
      if (!DEFAULT_GUARDED_HOSTS.includes('copilot.tencent.com')) return '默认清单缺 CN 网关';
      if (!DEFAULT_GUARDED_HOSTS.some((h) => h.startsWith('.'))) return '默认清单没有后缀项';
    },
  },
  /* ---------------------------------------------------- tools 净化（11152） */
  {
    name: 'tools 完全重名：保留第一份，丢掉后面的',
    run() {
      const body = { tools: [chatTool('read'), chatTool('write'), chatTool('read')] };
      const report = emptyReport();
      if (!sanitizeTools(body, report)) return '重名没触发改写';
      const names = namesOf(body);
      if (names.length !== 2) return `期望 2 条，得到 ${names.length}`;
      if (names.join(',') !== 'read,write') return `保留顺序错了：${names.join(',')}`;
      if (report.dropped.length !== 1 || report.dropped[0].name !== 'read') {
        return `丢弃明细不对：${JSON.stringify(report.dropped)}`;
      }
    },
  },
  {
    name: 'tools 非法字符被净化，mcp__server__tool 原样保留',
    run() {
      const body = { tools: [chatTool('a.b:c/d#e'), chatTool('中文工具名'), chatTool('mcp__obscura__browser_back')] };
      sanitizeTools(body);
      const names = namesOf(body);
      if (names.some((n) => !/^[A-Za-z0-9_-]{1,128}$/.test(n))) return `仍有非法名：${JSON.stringify(names)}`;
      if (!names.includes('mcp__obscura__browser_back')) return '双下划线 MCP 名被误改';
    },
  },
  {
    name: 'tools 名字超过 128 被截到上限（129 → 网关 11133）',
    run() {
      const body = { tools: [chatTool('x'.repeat(200)), chatTool('a'.repeat(128))] };
      sanitizeTools(body);
      const names = namesOf(body);
      if (names[0].length !== 128) return `超长名截到 ${names[0].length}`;
      if (names[1].length !== 128 || names[1] !== 'a'.repeat(128)) return '正好 128 的合法名被动了';
    },
  },
  {
    name: '净化幂等：第二次跑是空操作',
    run() {
      const body = { tools: [chatTool('read'), chatTool('read'), chatTool('a.b'), chatTool('中文')] };
      const first = emptyReport();
      sanitizeTools(body, first);
      const snapshot = JSON.stringify(body);
      const second = emptyReport();
      if (sanitizeTools(body, second)) return '第二次仍报告改动';
      if (JSON.stringify(body) !== snapshot) return '第二次改了 body';
    },
  },
  {
    name: 'flat / claude 形状（顶层 name）同样被净化',
    run() {
      const body = { tools: [{ name: 'flat.tool', description: 'd', parameters: {} }, { name: 'flat_tool', description: 'd', parameters: {} }] };
      sanitizeTools(body);
      const names = namesOf(body);
      if (names[0] !== 'flat_tool') return `flat 形状没净化：${names.join(',')}`;
      if (new Set(names).size !== names.length) return `净化后仍重名：${names.join(',')}`;
    },
  },
  {
    name: 'rewriteJsonBody 会把 tools 净化一起带上（11152 走同一条出口）',
    run() {
      const raw = JSON.stringify({
        model: 'x',
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [chatTool('read'), chatTool('read')],
      });
      const outcome = rewriteJsonBody(raw, 'anchor');
      if (!outcome.changed) return '重名 body 未被改写';
      const names = namesOf(JSON.parse(outcome.body));
      if (names.length !== 1) return `期望剩 1 条，得到 ${names.length}`;
      if (!outcome.report || outcome.report.dropped.length !== 1) return 'report 没带丢弃明细';
    },
  },
  {
    name: '干净 body 不被 tools 净化误伤（返回入参原引用）',
    run() {
      const raw = JSON.stringify({
        model: 'x',
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [chatTool('read'), chatTool('mcp__rea__binary_session'), chatTool('write')],
      });
      const outcome = rewriteJsonBody(raw, 'anchor');
      if (outcome.changed) return '干净 body 被改了';
      if (outcome.body !== raw) return '未改动时没返回原引用';
    },
  },
  /* ------------------------------------------- pattern 代理区（11129 真凶） */
  {
    name: 'rewriteSurrogatePattern：排除代理区翻成允许 BMP 非代理',
    run() {
      const got = rewriteSurrogatePattern('^[^\\uD800-\\uDFFF]*$');
      if (got !== '^[\\u0000-\\uD7FF\\uE000-\\uFFFF]*$') return `得到 ${JSON.stringify(got)}`;
    },
  },
  {
    name: 'rewriteSurrogatePattern：同时排除 NUL 时保留 NUL 语义',
    run() {
      const got = rewriteSurrogatePattern('^[^\\uD800-\\uDFFF\\x00]*$');
      if (got !== '^[\\u0001-\\uD7FF\\uE000-\\uFFFF]*$') return `得到 ${JSON.stringify(got)}`;
    },
  },
  {
    name: 'rewriteSurrogatePattern：不含代理区的 pattern 一律不动',
    run() {
      for (const p of ['^[^\\x00]*$', '^[a-z]+$', '^[^\\u4E00]*$', '^[^\\xD800]*$']) {
        if (rewriteSurrogatePattern(p) !== p) return `${JSON.stringify(p)} 被误改`;
      }
    },
  },
  {
    name: 'rewriteSurrogatePattern：翻不出等价式时返回 null（交给调用方删）',
    run() {
      if (rewriteSurrogatePattern('^(\\uD800|\\uDFFF)$') !== null) return '非否定类形状应返回 null';
      if (rewriteSurrogatePattern('[^\\uD800a-z]') !== null) return '混合排除项应返回 null';
    },
  },
  {
    name: 'allOf 数组里的 pattern 必须被净化（REA 的真实形状，11129 根因）',
    run() {
      const body = {
        tools: [chatTool('inspect_plist', {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              minLength: 1,
              allOf: [{ pattern: '^[^\\x00]*$' }, { pattern: '^[^\\uD800-\\uDFFF]*$' }],
            },
          },
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          additionalProperties: false,
        })],
      };
      const report = emptyReport();
      if (!sanitizeTools(body, report)) return 'allOf 里的代理区 pattern 没被净化';
      const patterns = body.tools[0].function.parameters.properties.path.allOf;
      if (patterns[0].pattern !== '^[^\\x00]*$') return '无辜的 \\x00 pattern 被改了';
      if (patterns[1].pattern !== '^[\\u0000-\\uD7FF\\uE000-\\uFFFF]*$') return `改写结果不对：${patterns[1].pattern}`;
      if (report.patterns.length !== 1) return `report.patterns 期望 1 条，得到 ${report.patterns.length}`;
    },
  },
  {
    name: '嵌套 properties 里的代理区 pattern 也被净化',
    run() {
      const body = {
        tools: [chatTool('t', {
          type: 'object',
          properties: { deep: { type: 'object', properties: { bad: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' } } } },
        })],
      };
      if (!sanitizeTools(body)) return '嵌套 pattern 没被净化';
      const p = body.tools[0].function.parameters.properties.deep.properties.bad.pattern;
      if (p.includes('\\uD800-\\uDFFF')) return `仍含代理区：${p}`;
    },
  },
  {
    name: '改不出等价式的 pattern 被删掉而不是留着炸整批',
    run() {
      const body = { tools: [chatTool('t', { type: 'object', properties: { a: { type: 'string', pattern: '^(\\uD800|\\uDFFF)$' } } })] };
      const report = emptyReport();
      if (!sanitizeTools(body, report)) return '没净化';
      const prop = body.tools[0].function.parameters.properties.a;
      if ('pattern' in prop) return '无法等价改写的 pattern 没被删';
      if (report.patterns[0].action !== 'dropped') return `action 应为 dropped：${report.patterns[0].action}`;
    },
  },
  {
    name: 'claude 形状（input_schema）同样净化',
    run() {
      const body = { tools: [{ name: 't', description: 'd', input_schema: { type: 'object', properties: { a: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' } } } }] };
      if (!sanitizeTools(body)) return 'input_schema 没被净化';
      if (body.tools[0].input_schema.properties.a.pattern.includes('\\uD800-\\uDFFF')) return '仍含代理区';
    },
  },
  {
    name: 'pattern 净化幂等：第二次跑无改动',
    run() {
      const body = { tools: [chatTool('t', { type: 'object', properties: { a: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' }, b: { type: 'string', pattern: '^[^\\uD800-\\uDFFF\\x00]*$' } } })] };
      sanitizeTools(body);
      const snapshot = JSON.stringify(body);
      if (sanitizeTools(body)) return '第二次仍报告改动';
      if (JSON.stringify(body) !== snapshot) return '第二次改了 body';
    },
  },
  {
    name: 'description 与属性集合不因净化改变（语义守恒）',
    run() {
      const body = {
        tools: [chatTool('keep_desc', { type: 'object', properties: { alpha: { type: 'string', pattern: '^[^\\uD800-\\uDFFF]*$' }, beta: { type: 'integer' } } })],
      };
      const propsBefore = Object.keys(body.tools[0].function.parameters.properties).join(',');
      sanitizeTools(body);
      if (body.tools[0].function.description !== 'd') return 'description 被改了';
      if (Object.keys(body.tools[0].function.parameters.properties).join(',') !== propsBefore) return '属性集合变了';
    },
  },
  {
    name: 'rewriteJsonBody 端到端：含 REA 真实 pattern 的 body 被净化并上报',
    run() {
      const raw = JSON.stringify({
        model: 'x',
        stream: true,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [chatTool('mcp__rea__inspect_plist', {
          type: 'object',
          properties: { path: { type: 'string', allOf: [{ pattern: '^[^\\uD800-\\uDFFF]*$' }] } },
        })],
      });
      const outcome = rewriteJsonBody(raw, 'anchor');
      if (!outcome.changed) return '含代理区 pattern 的 body 未被改写';
      if (outcome.report.patterns.length !== 1) return `report.patterns 期望 1，得到 ${outcome.report.patterns.length}`;
      if (outcome.body.includes('\\uD800-\\uDFFF')) return '改写后仍带代理区';
      const twice = rewriteJsonBody(outcome.body, 'anchor');
      if (twice.changed) return '第二次仍报告改动（不幂等）';
    },
  },
];

/** 跑全部用例，返回 [{ name, ok, detail }]。异步用例会被 await。 */
export async function runCases() {
  const results = [];
  for (const testCase of CASES) {
    try {
      const detail = await testCase.run();
      results.push({ name: testCase.name, ok: detail === undefined, detail: detail ?? '' });
    } catch (error) {
      results.push({ name: testCase.name, ok: false, detail: `抛错：${error?.message ?? error}` });
    }
  }
  return results;
}
