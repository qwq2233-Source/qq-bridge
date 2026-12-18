# DSH 0.3.0 适配记录（qq-bridge，port/dsh-0.3.0-rc.4 分支）

> 适配目标：DSH **0.3.0-rc.4**（npm `latest` / `next` 当前版本）。
> 适配日期：2026-12-18。基线：`v021r2` HEAD `7ee70b8`。
> 本文记录的是"从 0.2.1 迁移到 0.3.0"相对上一版的**增量断裂点**；
> 0.2.0 / 0.2.1 的结论仍见 [DSH_020_ADAPTATION.md](DSH_020_ADAPTATION.md)、[DSH_021_ADAPTATION.md](DSH_021_ADAPTATION.md)。

## 0. 一句话结论

0.3.0 对 qq-bridge 的协议层只打断了一处：**模型目录 RPC 从 `session/modelCatalog` 改名成 `models/catalog`**（`models` 命名空间）。
`session/*` 的创建/选模型/投影/ baseline / stopSessionWork、`$events`、settings 命名空间、Cookie 铸造（`.credentials.yaml` 的 `client-connection/browser-session` v1 记录，仍 32 字节密钥）全部实测可用。
另需处理工具暴露面：0.3 新增了若干"能改工作区/跨会话/读用户终端"的工具名，守卫名单同步扩容；5 个在 0.3 已不存在的旧名字从名单移除。

## 1. 断裂点（P0）：`session/modelCatalog` 被删除 → `models/catalog`

### 1.1 现象

- 0.2.1 及更早：`callUnary('session.modelCatalog', {})` 返回模型目录。
- 0.3.0-rc.4：同一路径 HTTP 404（`transport failure for /api/session/modelCatalog: HTTP 404`）；会话建好后发送消息报 `Select an available model before sending a message.`
- 0.3 安装包内 grep `modelCatalog` 零命中；`dsh-api-settings-controller` 里新增 `ModelController`：
  `super(ctx, 'modelController', { namespace: 'models' })`，`@Remote catalog(): Promise<ModelCatalog>`（`dsh-api-settings-controller/src/models.ts:113` 附近）。

### 1.2 改法

`src/bridge.js` 的 `fetchModelCatalog()`（`main()` 内，约 3056–3081 行）改成按新→旧回落：

1. `api.callUnary('models/catalog', {})` — 0.3+
2. 仅当错误像"方法不存在/404"时回退 `session/modelCatalog` — 0.1.5 ~ 0.2.1
3. 再回退 `session/models` — 更老

仍直接走桥接自己覆写的 `callUnary`（钉住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2` 门面里没有这些方法）。
返回结构兼容：`{ default, routableProviders, groups: [{ id, name, models: [{ id, name, reasoning: { efforts, defaultEffort } }] }], failures }`，下游 `/api/dsh/model`、`/model` 列表与切换、思考强度档位都不用改。

### 1.3 顺带确认没变的协议面（隔离 0.3.0-rc.4 实例实测）

- `settings/describe`：34 个命名空间；`qq-mode` 可读（`{ mode }` + `revision`）；`settings/update` 仍收平铺多参数。
- `agentPresets/list` 返回 `standard, chat, ptc, minimal, cordis, qq-chat, qq-chat-v2`。
- `session/create` 挂 `qq-chat-v2` 成功；`session/selectModel` 接受 `deepseek-flash`。
- `session/projections` 一元 RPC 可用；`session/control` baseline 仍是 `value.projections`（无 0.1.7 的 `queues`）；`stopSessionWork` 正常。
- `$events` 下发 `ready` 帧并带 clientId。
- 点号 endpoint `/api/session.list` 仍 404（旧协议维持废弃）。
- 鉴权：读 `.credentials.yaml` 的 `client-connection/browser-session`（`kind: grant`, `payload.version: 1`）可取 32 字节密钥，铸造 Cookie 实测 224 字节可登录（0.3 的 `decodeCookie` 仍接受 v1；新的 `client-remote-connection/*` 是远程登录用的另一条链，桥接不走）。

## 2. 工具暴露面对账（P1）

用 `npm run scan:tool-names`（377 个 DSH 包、70 个候选名）对 0.3.0-rc.4 求差：

- 名单里但安装包中已不存在（restrict 会因未知名抛错，曾导致守卫静默失效）：
  `cordis_inspect_list`、`cordis_inspect_query`、`spawn_teammate`、`working_directory`、`create_worktree`。
- 安装包新增、需要进守卫名单的工具（共 16 个，全部并入 `LOCAL_EXECUTION_TOOLS`）：
  `apply_patch`、`cordis_inspect`、`session_send_message`、`list_host`、`timeline_read`、`timeline_pull`、`timeline_reply`、`timeline_tasks`、`timeline_tree`、`user_terminal_list`、`user_terminal_read`、`enter_worktree`、`exit_worktree`、`document_render`、`document_convert`、`document_recalculate`。
  其中 `timeline_*` 与 `document_*` 在 QQ preset 下通常根本不会被挂出，列入名单是当回归网（一旦被组合包挂上立即被挡）。
  （名单以 `plugins/qq-agent-presets/qq-tool-restrict.mjs` 为准；测试 `scripts/test-preset-local-tools.mjs` 与守卫名单双向校验防漂移。）

改后：守卫名单 84 → 95 个名字；扫描结果"悬空 0 个；候选里未覆盖的危险名 0 个"。
`compose` 下的合法工具（`web_search` / `web_fetch` 由 `tool-web` 按 preset 自己挂）维持不管，`test` 断言守卫代码不含这两个字面量。

## 3. 兼容性

- 0.3 优先、0.2.1 兜底：桥上模型目录请求对两类服务端都能工作；其余 RPC 两版路径一致。
- 守卫名单去掉了 0.3 不存在的 5 个名字，因此对 0.2.1 实例跑 restrict 时这 5 个会出现在"本版本不存在"的 expected-missing 列表（日志口径为"预期，见名单注释"），不影响 0.2.1 使用。若后续要同时支持两代实例且不产生该日志，可再按 `describe` 结果动态过滤——目前不做。

## 4. 验证记录（2026-12-18）

隔离实例：DSH 0.3.0-rc.4（独立 `DSH_HOME`，端口 3083），Node v24.24.0（DSH 0.3 要求 ≥24.22.3）。

- `node scripts/verify-dsh-030-adaptation.mjs`（`npm run verify:adaptation`）：**79 通过，0 失败**。
  含：先铸 Cookie；settings 默认模型 `deepseek-flash`；preset 注册表；qq-mode 读写；建会话 `qq-chat-v2`；selectModel；projections；baseline 形状；stopSessionWork；$events ready；`models/catalog` 2 组且带 default/routableProviders；preset 真跑一回合 `text="收到"`；点号 endpoint 404。
- `node scripts/test-preset-local-tools.mjs`：7/7 通过。
- `node scripts/test-tool-restrict-guard.mjs`：7/7 通过（日志"已隐藏 95 个全局工具；0 个不存在；真正失败 0 个"）。
- `node scripts/scan-dsh-tool-names.mjs`：假名 0、未覆盖 0。

### 4.1 基线既有问题（本次一并修复）

- `test:audit` 原有 **39/58 脚本通过**：多数子脚本在 `scripts/audit-bridge-harness.mjs` 的 vm 上下文里报 `ReferenceError`（harness 注入了 `bridge.js` 的 import 名，但漏了后加的 `voice-inbound` / `prompt-blocks` / `backfill` / `history-index` / `wal-checkpoint`、`yaml`、`execFile` 与 `process.*` 方法）；`test-issue-followup-runtime.mjs` 的切片在 `ensureChatModel` 后多切了压缩相关代码报 `SyntaxError`；两条 #104 用例未计入 2026-12-12 新增的 owner 私聊告警（管理通道）。
- 修复后 `npm run test:audit` **58/58 脚本通过**。另修复 `npm audit --omit=dev --audit-level=high` 的 3 个传递依赖漏洞（`cross-spawn` → 7.1.2、`hono` → 4.13.27、`@hono/node-server` → 2.1.13，仅 `package-lock.json` 变化）。

## 5. 下次 DSH 升级的操作清单

1. `npm run verify:adaptation`（先看红在哪；活 DSH 段是主要信号）。
2. `npm run scan:tool-names` —— 每次升级必跑：假名静默失效、新能力漏隐藏。
3. `node scripts/probe-020-protocol.mjs` 采样 control/follow/$events/cancel 原始帧对账。
4. `node scripts/probe-020-settings.mjs` 看命名空间与可写性。
5. `node scripts/test-preset-local-tools.mjs`、`node scripts/test-tool-restrict-guard.mjs`。
6. `node scripts/setup-dsh.mjs --profile <p>` 重挂 preset/MCP；重启后看 err 日志 `[qq-tool-restrict] ... 真正失败 0 个`。
7. 重点看 `dsh-host-apiproxy` 是否被移除（0.3 起安装包已无此包；桥接依赖钉在 0.1.1-rc.2 但只用 `AbstractApiClient` 基类与自覆写 `callUnary`，暂未受影响）。
