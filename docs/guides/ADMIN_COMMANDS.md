# 管理员命令（QQ 里直接发）

在群里或私聊**直接发**以 `/` 开头的消息即可，命令只对名单里的账号生效（见下面「权限分级」）。

- **主管理**：全部命令都能用，命令执行后回一条消息（部分命令只写日志）。
- **普通管理**：只能用 `/help` `/pause` `/resume`；其它命令**静默**（不回、不解释，只写一行日志+审计）。
- **非管理员**：默认静默——不回、不解释，只在桥接日志留一行 `忽略非管理员命令`（`config.json`
  的 `commands.rejectNonOwner` 设为 `true` 才会回一句「管理命令仅管理员可用」）。
- 群友发 `#sl` / `#st` 之类**不是命令**，桥接不会理它（`#sl` 由 SnowLuma 自己的 statusCommand
  处理，与桥接无关；关闭见 `C:\SnowLuma\config\onebot_<uin>.json` 的 `statusCommand.enabled`）。

## 权限分级

`config.json`：

```json
"admins": {
  "owners": [10001],
  "managers": [],
  "audit": true
}
```

- `owners`：主管理，可以多个。**全部命令** + 进控制台 + 改名单 + 签发/吊销令牌。为空时自动回落到
  旧的 `ownerQQ`（老配置不用改）。
- `managers`：普通管理，可以多个。**只能 `/pause` `/resume`**，其它命令一律静默；**不能进控制台**。
  他在群里暂停时，桥接会私聊通知所有主管理（`[管理通知] 谁在哪个群执行了 /pause`），
  免得停了没人知道。
- `audit`：是否写审计（`state/admin-audit.log`），默认 `true`。审计只记「时间 · 角色 · QQ · 动作 · 结果」，
  **不记消息正文、不记令牌**。
- 同一个 QQ 同时写在两边 → 按主管理算（权限只升不降）。
- 名单改了 **3 秒内热生效**（比 `config.json` 的 mtime），不用重启桥接。
- 改动方式两种：直接编辑 `config.json`；或者在控制台「白名单 / 管理员 → 管理员名单」里改
  （控制台那条会顺手做安全校验：至少留一个主管理、不许把当前登录者踢出名单）。

`/pause` `/resume` 对管理员有闸门：**10 秒冷却 + 每小时 20 次**，防止两个管理把 AI 停/开成拨浪鼓。

## 命令一览

| 命令 | 作用 | 备注 |
| --- | --- | --- |
| `/help` | 列出全部可用命令 | 不看当前配置，纯静态清单 |
| `/status` | 状态总览：DSH/桥接/模式/角色/白名单/语音/TTS/缓存 | 字段多了以后建议先看这条 |
| `/reset` | 清掉当前会话上下文 | 会新开一个 DSH 会话 |
| `/compact` | 提前压缩当前会话上下文（直接调 DSH 的 `/compact`） | 与自动压缩（`config.compact`）共用一套；压缩中会提示忙，稍后再试 |
| `/model` / `/model 默认` | 查看或切换本会话模型与思考强度 | 只影响当前会话，写入 `state/models.json`；`/model 默认` 清除 |
| `/log` | 看桥接日志最后 30 行 | 可选行数：`/log 50`（最多 200，整条压到 3000 字） |
| `/pause` | 暂停自动回复（群里灌水停噪用） | 私聊仍可用命令 |
| `/resume` | 恢复自动回复 | |
| `/role <名>` / `/role off` / `/role list` | 切换角色卡 | 名字见 `roles/` 目录 |
| `/silent` / `/active` | 只回 @ 我 / 恢复主动接话 | |
| `/recall` / `/recall N` / `/recall <message_id>` | 撤回机器人自己发的消息 | 别名 `/undo`；QQ 撤回窗口约 2 分钟 |
| `/语音 ...` | 语音开关、换音色语种、念指定文字 | 详见 [TTS.md](TTS.md) |

## 命令有冷却，别指望连发

同一类命令 3 秒冷却（`/recall` 也是 3 秒），避免刷屏和被误触。

**分级之后**：`/pause` `/resume` 各 10 秒冷却 + 每人每小时 20 次上限，超了会明确回一句
「操作太频繁」或「最近一小时内操作次数已达上限」。普通管理与主管理共用同一份额度（按 QQ 算）。

## 控制台令牌：一人一个

主管理可能不止一个，共享一个 `consoleToken` 就没法追责。所以：

- 每个主管理在控制台点「签发令牌」→ 得到一串**只显示一次**的明文令牌，直接贴到那台机器上用；
- 注册表在 `state/admin-tokens.json`，**只存 sha256**，重启也拿不回明文；
- 吊销某个人的令牌不影响别人；旧 `consoleToken` 依然可用（映射到名单里第一个主管理，老书签不用改）；
- 控制台「管理员名单」只有主管理能看/能改；普通管理根本进不了控制台。

## `/log` 会脱敏

`/log` 返回的是桥接日志原文，但会先做替换：

- `token` / `key` / `secret` / `password` 等词后面的值 → `***`
- 图片 URL 里的哈希会被压成 `…`
- 单行超过 160 字符截断，避免一条消息刷屏

**日志里请不要出现的东西**：OneBot accessToken、DSH launch token、控制台 token、
API Key。代码里已经尽量不打印，新增功能时也请照这个口径。

## 日志落在哪、怎么控

改日志行为前先看这三条（详细实现见 `src/bridge.js` 顶部的 `log()` / `logThrottled()`）：

1. **权威记录是文件，不是窗口**：`state/bridge.log`（保留最后 2000 行）写入所有 `log()` 输出，
   `/log` 命令读的就是它。窗口里能不能看到取决于有没有真终端：双击 `start.bat`/守护窗口能看到
   实时回显；把 stdout 重定向到文件时窗口是空的，但文件照样有。
2. **另外两份文件日志**：
   - `state/bridge-out.log` —— 桥接自己的 warn/error 明细，超过 5 MB 轮转，保留 3 份；
   - `state/ipc.log` —— DSH/MCP 交互流水，超过 20 MB 轮转。
3. **等级与去重**：`LOG_LEVEL=debug|info|warn|error`（默认 `info`），`DEBUG=1` 强制 debug；
   同一条 warn 30 秒内只打一次（`logThrottled`）。

第 54 号问题是反面教材：`qq-tool-restrict` 插件曾在每次 preset 装载时把 78 个
`unknown global tool` 全名塞进一行 7 KB 的错误日志，刷满 stderr。现在改成

```
[qq-tool-restrict] 已隐藏 4 个全局工具；78 个名字在本版本不存在（预期，见名单注释）；真正失败 0 个
```

（真失败才会逐个列出名字。）

## 改了代码之后

1. `node --check src/bridge.js`（和改到的文件）
2. 重启桥接（**配置只在启动时读一次**）
3. `health.cmd`（Windows）或 `npm run health` —— 五条断言全绿再收工
4. QQ 里发 `/help`、`/status`、`/log 5` 各验一次

## 排错

| 现象 | 先看 |
| --- | --- |
| 发命令没反应 | 是不是 `ownerQQ` 本人？日志有没有 `忽略非管理员命令` |
| `/log` 返回「日志为空」 | 桥接是后台跑的，`state/bridge-out.log` 只记 warn/error，正常无内容 |
| `/reset` 后还是旧上下文 | `/status` 看 DSH 是否 `dshReady`；桥接没连上 DSH 时 `/reset` 也会报错 |
| 命令回两条 | 检查是不是 `start-all.cmd` 与手动各起了一个桥接实例（`state/bridge.lock`） |
