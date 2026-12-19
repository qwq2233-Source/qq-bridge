# qq-bridge

[English](README.en.md) · [安装指南](docs/guides/DSH_SETUP.md) · [问题反馈](https://github.com/qwq2233-Source/qq-bridge/issues)

qq-bridge 是一个本地消息桥接工具，在 SnowLuma 提供的 **OneBot v11 接口**与 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 之间转发消息事件和 AI 回复。

> [!IMPORTANT]
> **qq-bridge 是独立维护的第三方工具，不是 SnowLuma 的子项目，也不隶属于 SnowLuma、DeepSeek 或腾讯 / QQ。**
> 本项目通过 SnowLuma 提供的 **OneBot v11 接口**互通；桥接与 SnowLuma 后端分别部署、独立维护，无隶属、合作或背书关系。OneBot v11 是公开协议，并非 SnowLuma 专有协议。

```text
QQ ↔ SnowLuma ↔ qq-bridge ↔ DeepSeek Harness ↔ 模型服务
             OneBot v11
```

> [!NOTE]
> **本仓库是 Fork，也是当前仍在维护的版本线。** 上游 [`Derpyu520/qq-bridge`](https://github.com/Derpyu520/qq-bridge) 自 2026-11-11 起停止更新。架构与许可和上游一致，发布线为 `v0.2.1-r2`，已适配 DSH `0.2.1-rc.2` 与 `0.3.0-rc.4`，本地增强的设计说明放在 `docs/guides/`。
> 协议端 **SnowLuma 已停止维护**。桥接本身只依赖 OneBot v11 的 `wsUrl` / `httpUrl` / `accessToken` 三个字段，换端与回滚步骤见[换协议端](docs/guides/ENDPOINT_SWITCH.md)。

## 能做什么

| 场景 | 功能 |
| --- | --- |
| 消息桥接 | 按群聊 / 私聊维护独立会话，支持文本、图片、表情与引用回复 |
| 聊天与仿真 | 普通聊天（`chat`）、两代群友仿真（`reserved` / `reserved2`）、自定义角色 |
| 个人助手 | `closed-agent` 仅限管理员私聊，可使用完整 DSH 工具；请谨慎开启 |
| 本地管理 | 控制台切换模式、管理白名单与审批、查看日志和模型用量 |
| 语音 | 把回复合成语音发出（默认 edge-tts 免费，可切 OpenAI / Azure / 硅基流动），见 [TTS](docs/guides/TTS.md) |
| 视频理解 | 群里的视频转成「联系表截图 + Whisper 转写」再喂给模型，见 [视频理解](docs/guides/VIDEO.md) |
| 群文件 | 直接读取群文件里的 docx / pdf / xlsx / pptx，见 [群文件与文档](docs/guides/FILES.md) |
| 机器人记忆 | 接入 meow-memory，记忆按工作区落库、跨会话复用，见 [机器人记忆](docs/guides/MEMORY.md) |
| 运维自愈 | 一键健康检查 + 守护进程掉线自愈，见 [健康检查](docs/guides/HEALTH.md) 与 [守护进程](docs/guides/SUPERVISOR.md) |

## 快速开始

准备好 **Windows 10 / 11、Node.js ≥ 22.13**，以及以下两个独立运行的服务：

- **DSH Web**：当前有 `0.2.0-rc.2` / `0.2.1-rc.2` / `0.3.0-rc.4` 的验证记录，其他版本见[兼容范围](docs/guides/DSH_SETUP.md#兼容范围)。DSH `0.3.0-rc.4` 本身要求 Node.js `^24.22.3 || >=26.13.1`，需按所选 DSH 版本准备对应的 Node。
- **SnowLuma**：请自行按[上游文档](https://github.com/SnowLuma/SnowLuma)安装、启动并登录，开启 OneBot **WebSocket 服务端**和 **HTTP API**。

### 1. 获取项目

在 PowerShell 中运行：

```powershell
git clone https://github.com/qwq2233-Source/qq-bridge.git
cd qq-bridge
npm install
Copy-Item config.example.json config.json
```

默认分支 `v021r2` 为当前发布线；`main` / `dev` 是上游留下的历史分支。

### 2. 填写配置

编辑 `config.json`，至少核对这些字段：

| 字段 | 填写内容 |
| --- | --- |
| `dsh.baseUrl` | DSH Web 地址，默认 `http://127.0.0.1:3080`；模型选择需与 DSH 中可用的配置一致 |
| `snowluma.wsUrl` / `httpUrl` | OneBot WebSocket / HTTP 地址，示例分别为 `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`，不要混用端口 |
| `snowluma.accessToken` / `homeDir` | 按实际配置填写令牌与 SnowLuma 安装目录；HTTP、WS 令牌不同时，需能从该目录发现各自令牌 |
| `ownerQQ` | 你的管理员 QQ 号 |
| `allow.private` / `allow.groups` | 允许接入的 QQ 号 / 群号；默认空白名单不响应任何会话 |

同机运行时，`dsh.authToken` 通常留空，由桥接使用本机 DSH 凭据完成鉴权。完整配置与连接排查见[安装指南](docs/guides/DSH_SETUP.md)。

### 3. 安装 DSH 插件

```powershell
node scripts/setup-dsh.mjs
```

这一步会把聊天预设和 MCP 工具接入 DSH，**首次安装也必须执行**，且会用当前 `node` 的路径写入 MCP 配置，请使用计划长期保留的 Node。完成后重启 DSH；使用非 `web` profile 时见[安装指南](docs/guides/DSH_SETUP.md#安装步骤)。

### 4. 启动并测试

```powershell
npm start
```

打开 [本地控制台](http://127.0.0.1:3100)，用启动日志中的令牌登录；自动生成的令牌保存在状态目录的 `console-token`（默认 `state/console-token`，配置了 `paths.stateDir` 时在其目录下）。新装默认使用二代仿真模式（`reserved2`），会选择性发言；测试收发时可先切到 `chat`，再从白名单会话发送消息。

Windows 也可双击 `start.bat` 以守护模式运行，关闭窗口即停止。

## 文档与开发

| 我想…… | 入口 |
| --- | --- |
| 安装、升级或排查连接 | [DSH 安装指南](docs/guides/DSH_SETUP.md) |
| 了解模式、权限与管理命令 | [使用规则](RULES.md) |
| 用管理员命令（`/recall` `/role` `/silent` …） | [管理员命令](docs/guides/ADMIN_COMMANDS.md) |
| 换协议端，或 SnowLuma 不可用 | [换协议端](docs/guides/ENDPOINT_SWITCH.md) |
| 升级 DSH 前后核对改动 | [DSH 0.3.0 适配记录](docs/guides/DSH_030_ADAPTATION.md) · [0.2.1 适配记录](docs/guides/DSH_021_ADAPTATION.md) · [0.2.0 适配记录](docs/guides/DSH_020_ADAPTATION.md) |
| 了解 `state/` 目录与数据落地位置 | [state 目录](docs/guides/STATE.md) |
| 查看模型用量与费用口径 | [用量看板](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| 参与开发 | [贡献指南](CONTRIBUTING.md) · [安全基线](docs/guides/SECURITY_BASELINE.md) |
| 报告安全漏洞 | [安全报告](SECURITY.md) |
| 查找其他说明 | [文档索引](docs/README.md) |

提交 PR 前运行离线回归（共 60 个脚本，包含断线补收落盘与媒体缓存的回归）：

```powershell
npm run test:audit
```

只验证这两块时可单独运行 `npm run test:backfill` / `npm run test:cache`。

## 使用边界与许可

- 仅在知情并获准的会话中使用，遵守平台规则；使用非官方 QQ 后端可能导致账号受限。
- 聊天内容会经 DSH 发送给所配置的模型服务；黑话自动研究默认开启，可能将提取的关键词发送给搜索服务。数据流与关闭方式见 [NOTICE](NOTICE.md#四数据传输)。
- 保护 `config.json`、`state/` 与控制台令牌，保持服务仅在本机可访问。
- 本工具不实现 QQ 登录或底层协议，不安装、打包或启停 SnowLuma 后端；当前客户端仍依赖 `@snowluma/sdk` 等包，第三方组件适用各自条款。

当前代码按 [PolyForm Noncommercial 1.0.0](LICENSE) 提供，限非商业用途；`v0.2.1-r1` 及更早已发布版本沿用其发布时的 MIT 许可。第三方组件、独立关系与使用风险见 [NOTICE](NOTICE.md)。
