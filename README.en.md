# qq-bridge

[中文](README.md) · [Setup guide](docs/guides/DSH_SETUP.md) · [Issues](https://github.com/qwq2233-Source/qq-bridge/issues)

A local message bridge that forwards message events and AI replies between the **OneBot v11 interfaces provided by SnowLuma** and [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

> [!IMPORTANT]
> **qq-bridge is independently maintained. It is not a SnowLuma subproject and is not affiliated with SnowLuma, DeepSeek, or Tencent / QQ.**
> It communicates through the **OneBot v11 interfaces** exposed by SnowLuma. The bridge and the SnowLuma backend are deployed and maintained independently, without affiliation, partnership, or endorsement. OneBot v11 is a public protocol, not a proprietary SnowLuma protocol.

```text
QQ ↔ SnowLuma ↔ qq-bridge ↔ DeepSeek Harness ↔ Model provider
             OneBot v11
```

> [!NOTE]
> **This repository is a fork, and the line still under maintenance.** The upstream [`Derpyu520/qq-bridge`](https://github.com/Derpyu520/qq-bridge) stopped receiving updates on 2026-11-11; this fork continues it with the same architecture and license. The release line is `v0.2.1-r2`, adapted for DSH `0.2.1-rc.2` and `0.3.0-rc.4`, and `docs/guides/` documents the local additions.
> The **SnowLuma** backend is no longer maintained either. The bridge only depends on the OneBot v11 fields `wsUrl` / `httpUrl` / `accessToken`; switching endpoints and rolling back is covered in [Switching the OneBot endpoint](docs/guides/ENDPOINT_SWITCH.md).

## Features

| Use case | Capability |
| --- | --- |
| Message bridge | Separate sessions for groups and private chats; text, images, stickers, and quoted replies |
| Chat and simulation | Regular chat (`chat`), two generations of social simulation (`reserved` / `reserved2`), and custom roles |
| Personal assistant | `closed-agent` grants full DSH tools in owner-only private chats; enable with care |
| Local management | Console for modes, allowlists, approvals, logs, and model usage |
| Voice | Sends replies as synthesized speech (edge-tts by default; OpenAI / Azure / SiliconFlow providers supported), see [TTS](docs/guides/TTS.md) |
| Video understanding | Turns group videos into a contact sheet plus a Whisper transcript for the model, see [Video](docs/guides/VIDEO.md) |
| Group files | Reads docx / pdf / xlsx / pptx shared in chats, see [Files](docs/guides/FILES.md) |
| Bot memory | Wires meow-memory into the QQ-side DSH, stored per workspace, see [Memory](docs/guides/MEMORY.md) |
| Operations | Health checks plus a supervisor that restarts the stack when it drops, see [Health](docs/guides/HEALTH.md) and [Supervisor](docs/guides/SUPERVISOR.md) |

## Quick start

Use **Windows 10 / 11 and Node.js ≥ 22.13**, with these two services running separately:

- **DSH Web**: validation records cover `0.2.0-rc.2` / `0.2.1-rc.2` / `0.3.0-rc.4`. See [compatibility](docs/guides/DSH_SETUP.md#兼容范围) for other versions. DSH `0.3.0-rc.4` itself requires Node.js `^24.22.3 || >=26.13.1`; prepare the matching Node for the DSH version you choose.
- **SnowLuma**: follow the [upstream instructions](https://github.com/SnowLuma/SnowLuma) to install, start, and sign in. Enable its OneBot **WebSocket server** and **HTTP API**.

### 1. Get the project

Run in PowerShell:

```powershell
git clone https://github.com/qwq2233-Source/qq-bridge.git
cd qq-bridge
npm install
Copy-Item config.example.json config.json
```

`v021r2` is the default and current release branch; `main` / `dev` are historical branches inherited from the upstream.

### 2. Configure

Edit `config.json` and check at least these fields:

| Field | Value |
| --- | --- |
| `dsh.baseUrl` | DSH Web address, default `http://127.0.0.1:3080`; select a provider and model available in DSH |
| `snowluma.wsUrl` / `httpUrl` | OneBot WebSocket / HTTP addresses, for example `ws://127.0.0.1:3001` / `http://127.0.0.1:3000`; keep the ports separate |
| `snowluma.accessToken` / `homeDir` | Your token and SnowLuma installation directory; when HTTP and WS use different tokens, the bridge must be able to discover both from that directory |
| `ownerQQ` | Your administrator QQ ID |
| `allow.private` / `allow.groups` | Allowed QQ IDs / group IDs; empty allowlists accept no conversations by default |

When running on the same machine, normally leave `dsh.authToken` empty so the bridge authenticates using local DSH credentials. See the [setup guide](docs/guides/DSH_SETUP.md) for details and troubleshooting.

### 3. Install DSH plugins

```powershell
node scripts/setup-dsh.mjs
```

This installs the chat presets and MCP tools into DSH, **required for a fresh installation**. It records the current `node` path in the MCP configuration, so run it with a Node you intend to keep. Restart DSH afterwards. For profiles other than `web`, see the [setup guide](docs/guides/DSH_SETUP.md#安装步骤).

### 4. Start and test

```powershell
npm start
```

Open the [local console](http://127.0.0.1:3100) and sign in with the token printed at startup. The generated token lives in the state directory (`state/console-token` by default, or under `paths.stateDir` when configured). New installations default to second-generation simulation (`reserved2`), which speaks selectively; switch to `chat` for an initial message test from an allowed conversation.

On Windows, `start.bat` also runs the bridge with automatic restart. Closing its window stops it.

## Documentation and development

Most detailed documentation is currently in Chinese.

| Task | Documentation |
| --- | --- |
| Install, upgrade, or troubleshoot | [DSH setup](docs/guides/DSH_SETUP.md) |
| Modes, permissions, and commands | [Usage rules](RULES.md) |
| Admin commands (`/recall`, `/role`, `/silent`, …) | [Admin commands](docs/guides/ADMIN_COMMANDS.md) |
| Switch the OneBot endpoint | [Endpoint switch](docs/guides/ENDPOINT_SWITCH.md) |
| Check changes before or after a DSH upgrade | [DSH 0.3.0 notes](docs/guides/DSH_030_ADAPTATION.md) · [DSH 0.2.1 notes](docs/guides/DSH_021_ADAPTATION.md) · [DSH 0.2.0 notes](docs/guides/DSH_020_ADAPTATION.md) |
| Understand the `state/` layout | [State layout](docs/guides/STATE.md) |
| Model usage and cost estimates | [Usage dashboard](docs/guides/TOKEN_USAGE_CONSOLE.md) |
| Contribute | [Contributing](CONTRIBUTING.md) · [Security baseline](docs/guides/SECURITY_BASELINE.md) |
| Report a vulnerability | [Security policy](SECURITY.md) |
| Find other documentation | [Documentation index](docs/README.md) |

Run the offline suite (60 scripts, including the reconnect-backfill and media-cache regressions) before submitting a PR:

```powershell
npm run test:audit
```

For just those two areas, run `npm run test:backfill` / `npm run test:cache`.

## Usage boundaries and license

- Use only in conversations where participants are informed and use is permitted. Follow platform rules; using an unofficial QQ backend may lead to account restrictions.
- DSH sends chat content to your configured model provider. Automatic slang research is enabled by default and may send extracted keywords to search services. See [NOTICE](NOTICE.md#四数据传输) for data flows and controls.
- Protect `config.json`, `state/`, and console tokens. Keep services accessible only locally.
- The bridge does not implement QQ login or its underlying protocol, or install, bundle, start, or stop the SnowLuma backend. It currently uses client packages including `@snowluma/sdk`; third-party terms apply separately.

The current code is available under [PolyForm Noncommercial 1.0.0](LICENSE) for noncommercial use. Releases up to and including `v0.2.1-r1` retain their original MIT license. See [NOTICE](NOTICE.md) for third-party components, project independence, and usage risks.
