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
  safeUrl,
} from '../lib/guard.js';

/** 内核实际注入的身份句：DeepSeek 与 Harness 之间有 U+200B。 */
const IDENTITY = 'You are an AI agent powered by DeepSeek\u200BHarness.';

function body(messages) {
  return JSON.stringify({ model: 'deepseek-v4.1-flash', stream: true, messages });
}

function message(role, content) {
  return { role, content };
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
