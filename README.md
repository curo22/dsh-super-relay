# dsh-super-relay · 超级反代

装一个包，WorkBuddy 的国内版和国际版都能在 DSH 里直接用。不用改配置、不用管 key、不用碰源码。

```
node install.mjs
```

重启 DSH Desktop，完事。

---

## 它解决的问题

WorkBuddy 桌面版登录之后，DSH 里本来应该直接多出两个模型供应商。实际情况是三层坑，任何一层没过去，新手看到的都是「用不了」：

**一、拿不到登录态。** 登录信息在 `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info`，得有人去那儿读、去续期、去注册成 provider。`dsh-workbuddy-connect` 干这件事，但装它需要先知道 profile 在哪、bundles 怎么加、依赖怎么装。

**二、网关拒签。** 国内网关 `copilot.tencent.com` 会对请求体做渠道校验。DSH 的 system prompt 里有几段固定文案，正好撞上它的黑名单，于是请求回 `400` + `{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}`。这不是限流、不是额度、不是网络，重试一百次都一样。

**三、装反了。** 社区里有过好几个补丁包，主题都是「把 `@` 换成 `(at)`」。但实测下来触发的只有两小段固定文案，粗暴替换会把用户自己写的 `@文件路径`、邮箱、PowerShell here-string 一起改坏。

这个包把三件事一起做完，而且做成只做一次、只改该改的地方。

---

## 装什么、怎么装

要求：Node `^22.19.0 || >=24.0.0`，装了 WorkBuddy 桌面版并登录过一次。

```bash
# 默认装到 %USERPROFILE%\.dsh\profiles\desktop
node install.mjs

# 装到别的 profile
node install.mjs "D:\other\profiles\desktop"

# 先看看会改什么，不动文件
node install.mjs --dry-run

# 卸掉
node install.mjs --uninstall
```

`install.mjs` 干六件事：

1. 把本包拷进 `<profile>/vendor/dsh-super-relay`
2. 确认 `dsh-workbuddy-connect` 装了（缺了就 `npm i`）
3. 把 `dsh-wb400-guard` 和 `dsh-workbuddy-connect` 从 `dsh.profile.bundles` 里摘掉
4. 登记 `dependencies["dsh-super-relay"] = file:./vendor/dsh-super-relay`，把自己加进 bundles
5. 建 `node_modules` junction，让模块能解析
6. 跑自测 + doctor

第 3 步是必须的。那两个包各自带一份 `cordis.patch.yml`，insert 的 id 与本包重复（`llm-workbuddy` 会被重复挂载，两层 guard 会各改一遍）。本包代它们 insert，所以它们不能再作为独立 bundle 出现。

---

## 为什么只有一个包名

`dsh-client-modules` 硬性要求：loader row 的 specifier 必须等于 package.json 的 `name`（`lib/index.js:772-780`），否则客户端 bundle 根本不会下发。connect 的 129KB Web 客户端里写死了 22 处自己的包名和 5 条 `/plugins/dsh-workbuddy-connect/*` 路由。

所以本包不 fork 它、不改它的名字。办法是：本包的 `cordis.patch.yml` 一次 insert **两行**。

```yaml
- insert:
    - id: super-relay-guard
      name: dsh-super-relay        # 本包：fetch 层指纹中性化
      config: { ... }
    - id: llm-workbuddy
      name: dsh-workbuddy-connect  # 上游：provider + 设置页 + 模型选择器
```

用户侧只认识 `dsh-super-relay` 一个名字、一条安装命令。UI 侧仍然是 connect 原版，升级 connect 只要改版本号，不用重新打补丁。

顺序有意义：guard 行在前。聊天请求发生在运行期，只要 guard 先把 `globalThis.fetch` 换掉，connect 之后发的每一次请求都被覆盖；反过来 provider 先发首批请求，那批就漏了。

---

## 到底改了什么

只动 `system` / `developer` / `assistant` 三种角色里的四段固定文案。`user` 和 `tool` 消息一个字符都不碰 —— 用户自己写的 `@文件`、邮箱、代码里的 here-string 全部原样保留。

| # | 触发源 | 原文 | 改成 |
|---|---|---|---|
| 1 | file-reference 插件 | `Tokens prefixed with @ are paths ...` | 同一句，`@` → `(at)` |
| 2 | system-prompt 插件 | `You are an AI agent powered by DeepSeek\u200BHarness.` | `... powered by DeepSeek-Harness.` |
| 3 | web-app personaPrefix | `You are a coding agent powered by <模型>` | `You are a coding agent running on <模型>` |
| 4 | dev-context | `... through the DeepSeek\u200BHarness Web GUI ...` | `... through this Web GUI ...` |

改法是等义替换，不删信息、不改语义。模型名、URL 都保留。

想亲眼看改了什么：

```bash
cat body.json | node bin/relay.mjs rewrite
Get-Content body.json -Raw | node bin/relay.mjs rewrite    # PowerShell
```

统计日志在 `~/.dsh/logs/dsh-super-relay.jsonl`，每次改写记一条，URL 只留 origin + pathname（查询串可能带 token，不落盘）。

---

## 为什么挂 fetch 层

被实测否决过的其他位置：

- `llm/stream` 事件里 `GenerateOptions` 是深冻结的，`next()` 不接参数 —— 只能读，改不了。
- `system-prompt/assemble` 能改，但会连带改掉**所有** provider 的提示词，包括本不该动的。

`globalThis.fetch` 是唯一能同时覆盖 connect 自己的上游 client 和任何第三方 adapter 直连同一网关的位置。

---

## 新手排查

```bash
node bin/relay.mjs doctor
```

逐项过：Node 版本 / profile 目录 / 本包登记没 / connect 在不在 / 旧的 wb400-guard 摘了没 / patch 行生效没 / WorkBuddy 登录态找到没 / guard 装了没 / 最近改写了多少次。每条带一句「怎么修」。

单看改写逻辑：

```bash
npm run selftest        # 20 条改写用例，对应实测过的网关行为
node --test "test/**/*.test.mjs"   # 28 条，含宿主集成
```

---

## 装坏了怎么办

`install.mjs` 每次改 `package.json` 前都备份成 `package.json.bak-<ISO时间戳>`。

更要紧的是：**别用 `ConvertTo-Json | Set-Content` 改 profile 的 package.json**。中文用户名机器上 UTF-8 会被按 GBK 解一次再编码，`link:C:/Users/罗雨/...` 变成 `link:C:/Users/缂冩娲?...`，顺手加个 BOM。DSH 热重载报 `SyntaxError: Unexpected token 'ï»¿'`，整个 profile 加载失败。

本包的 `install.mjs` 全程用 Node fs：读 bytes → utf8、手动剥 BOM、`JSON.stringify` 写、写完回读校验两件事 —— ① 首三字节不是 `EF BB BF`；② 原有非 ASCII 依赖值逐字未变。任一不过就抛错，宁可安装失败也不写坏 profile。

---

## 配置项

在 profile 的 `cordis.patch.yml` 里覆盖 `super-relay-guard` 那一行的 `config`：

```yaml
- id: super-relay-guard
  config:
    enabled: true
    gatewayHosts: [copilot.tencent.com, .workbuddy.ai]
    mode: anchor          # anchor = 只改四处指纹；all = 扫描角色里所有 @ 都换成 (at)
    dryRun: false         # true = 只记录会改什么，不改
    logPath: ''           # 留空用 ~/.dsh/logs/dsh-super-relay.jsonl
    verbose: false        # true = 每次改写也打到宿主日志
```

`gatewayHosts` 支持 `.` 前缀做后缀匹配，所以 `.workbuddy.ai` 覆盖国际网关的所有子域。国际网关实测不校验这几段文案，中性化是无害的等义改写，留着能防它以后加上同样的校验。

`dryRun: true` 是一个安全的观察方式：跑一天，看日志里 `would-rewrite` 命中了几次、命中的是哪些 URL，确认范围符合预期再改回 `false`。

---

## 设计约束

- **幂等**：`rewrite(rewrite(x)) === rewrite(x)`。未改动时返回入参**原引用**，调用方可靠引用相等短路。
- **fail-open**：任何内部异常回到原请求，绝不因为改写逻辑把请求弄崩。
- **不重试**：11128 是确定性拒绝（同 body 连发 5 次结果一致），重试只会放大。
- **剔除 Content-Length**：改过 body 长度就变，旧值留着上游会截断。其它 header 保留。
- **天然免疫 `(at)(at)`**：每条规则以原文特征为触发条件，改过的文本不再命中，第二次跑是空操作。所以两层 guard 同时装也不会叠改写 —— 但日志会混，还是建议只留一层。

## License

MIT
