// QQ 桥接安全硬边界：只允许 QQ MCP 工具与少量无害模型侧工具。
//
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
// 本文件是 qq-agent-presets bundle 里的**唯一权威实现**，由 qq-chat / qq-chat-v2 两个
// agent preset 的 qq-tool-restrict 行共同引用（dsh/agent-presets/<preset>/qq-tool-restrict.mjs
// 只是个 re-export 壳，避免出现两份会漂移的实现）。
//
// 为什么引用方式是「包名/子路径」而不是 `./qq-tool-restrict.mjs`（DSH 0.1.7 的机制变化）：
//   0.1.5 的 preset 是 ~/.dsh/.agent-presets/<preset>/ 目录，相对名按 preset 目录解析；
//   0.1.7 的 preset 变成一条 loader 行，子行 name 按**声明它的 loader 上下文**
//   （= profile 目录 file:///…/.dsh/profiles/<profile>/）解析，因此 `./x.mjs` 会去找
//   profile 根目录下的文件（不存在）。bundle patch 文件只对 insert 行自己的 name 做
//   「相对 patch 文件锚定」（dsh-app-boot 的 anchorInsertedPluginNames），不会走进
//   preset 行的 config.plugins —— 所以守卫只能用**从 profile 目录可解析的裸说明符**。
//   该包以 link: 依赖注册在 profile package.json，node_modules junction 由
//   scripts/setup-dsh.mjs（或 dsh-super-injector 的 dev_heal_links）维护：
//   不写死任何绝对路径，仓库搬家后重建链接即可。
// 作用：
//  1) 用 tools.restrict 把本地执行/文件类工具与开发工具从**工具清单**里隐藏（注册期）；
//  2) 用 tools.guard 白名单兜底：任何不在允许范围内的工具，执行时一律拒绝。
//
// ⚠️ 第 1 条是铁律 L7 的落点，不是"附注"：仿真会话的 preset 永不包含本地工具。
//    `tools.guard` 只能拒绝**执行**，工具名仍会出现在模型的 schema 里——
//    那既不满足"仿真会话不得拥有本地执行能力"的注册期要求，也会诱导模型去调它。
//    所以本地工具必须同时出现在下面的 restrict 名单里。
import { sessionBindingDenial } from './qq-self-key.mjs'

export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 本地执行 / 文件访问 / 进程控制类工具：仿真会话**不得**拥有。
 *
 * 名字**逐个核对过** DSH 0.1.7-rc.2 实际注册的工具名（来源包见每条注释），
 * 不是凭印象列举。教训：本名单初版把 `pwsh_persistent`/`bash_persistent`/
 * `cordis`/`goal_write`/`goal_read` 当成工具名，这五个**根本不存在**——
 * 而 `tools.restrict()` 对未知名字会抛错、被下面的 try/catch 逐个吞掉，
 * 于是坏名字**静默失效**。`test-preset-local-tools.mjs` 现在会把本数组与
 * DSH 真实工具名集合求差，专门防这类拼写假名。
 *
 * 2026-09-27 针对 0.1.7-rc.2 重新对账（不是逐个打补丁）：`dsh-tool-cordis` 仍在，
 * 但 `cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop` 四个名字**已被删除**，
 * 现在只注册 `cordis_inspect_list`/`cordis_inspect_query`——旧名字留在名单里
 * 只会换来四条静默失效的 restrict（正是本名单最怕的失败模式），
 * 而新名字能读宿主运行期状态，属于必须隐藏的那一类，所以是**替换**不是删除。
 * 同一轮对账还补上了 0.1.7 新增的两个能力：
 *   - `load_workspace_dependencies`（自带 Python/Node/pnpm 的绝对路径 ⇒ 等于递上执行能力）
 *   - `list_subagent_models`（派生 agent 家族，暴露宿主模型路由配置）
 *
 * 来源包（0.1.7-rc.2）：
 *   dsh-tool-pwsh / -pwsh-persistent   → pwsh（persistent 变体注册的就是 "pwsh"）
 *   dsh-tool-bash / -bash-persistent   → bash（同上）
 *   dsh-tool-fs                        → read / read_image / write / edit
 *   dsh-tool-fs-search                 → glob / grep
 *   dsh-tool-str-replace-editor        → str_replace_editor
 *   dsh-tool-workspace-dependencies    → load_workspace_dependencies
 *                                        （返回内置 Python/Node/pnpm 的绝对路径）
 *   dsh-tool-subagent                  → subagent / subagent_fork / list_subagent_models
 *   dsh-tool-subagent-control          → send_message / interrupt_agent / list_agents
 *   dsh-tool-workflow / -ralph         → workflow / ralph
 *   dsh-tool-jobs                      → job_list / job_output / job_kill
 *   dsh-tool-todo / -skill / -present  → todo_write / skill / present
 *   dsh-tool-goal                      → get_goal / create_goal / update_goal
 *   dsh-tool-cordis                    → cordis_inspect_list / cordis_inspect_query
 *                                        （读宿主运行期状态；0.1.7 已无装载类工具名）
 *   dsh-plugin-guard（web profile bundle）→ dsh_snapshot / dsh_rollback / incident_resolved
 *                                        （读写 package.json/lockfile/patch 并 **spawn pnpm**）
 *   dsh-mode-boost（已装插件，当前未进 bundles）→ dev_mode_set / _status / _subagent
 *                                        （dev_mode_subagent 会派生 agent）
 *
 * ⚠️ 硬证据：2026-08-29 的一次 **qq-chat-v2 仿真会话**记录下来的工具清单里，
 * 除了 MCP 工具就只有 `ask_user_question`、`todo_write`、`dev_mode_*`、
 * `dsh_rollback`、`dsh_snapshot`、`incident_resolved`。也就是说
 * **`dsh_snapshot`/`dsh_rollback` 真的进过仿真会话的 schema**——本名单初版漏了它们。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（同样不是逐个打补丁，而是拿安装包重扫）。
 * 对账工具：`node scripts/scan-dsh-tool-names.mjs`（可重复运行；它从已安装的
 * `@deepseek-ai/dsh-*` 里抽真实工具名，与本名单求双向差）。
 * 该轮结论：**旧名字全部还在**（0 个假名，0.1.7 那次替换后没有再次改名），
 * 但 0.2.0 的包里多出 13 个「危险语义」名字是名单没覆盖的，逐条判定如下：
 *
 *   ① 真的会进仿真会话、必须隐藏的（它们在**全局层**，所有 preset 都继承）：
 *      · `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`
 *        —— `dsh-base` 的 `mcp-resources` 行**默认启用**（cordis.patch.yml 里没有
 *        disabled），所以每个 QQ 会话都会继承这三个工具。`read_mcp_resource` 的
 *        `server` 参数可以指向**任意已配置的 MCP server**：用户一旦挂了
 *        filesystem 之类的能力型 MCP，QQ 群就通过它拿到了文件读取权。
 *        这正是 L7 要挡的那类越权路径，因此必须从 schema 里隐藏。
 *   ② 会派生 agent / 执行外部代码（当前只在 DSH 自带 preset 里挂载，QQ preset 不挂；
 *      列进来是**回归网**：别的 composition 一旦把它们推进全局层就被挡住）：
 *      · `subagent_codex` / `subagent_claude_code`（Codex / Claude Code 子智能体）
 *      · `spawn_teammate` / `team_task_create|get|list|update`（实验性 Team 模式）
 *   ③ 等于把插件装载权交出去 ⇒ 任意代码执行：
 *      · `plugin_manager`（安装/卸载/启停插件，内部会 spawn pnpm）
 *   ④ 无人值守的自我调度（`dsh-schedule`，0.2.0 起是可选 bundle）：
 *      · `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`
 *
 * 2026-10-22 针对 DSH 0.2.1-rc.2 重新对账（`node scripts/scan-dsh-tool-names.mjs`）。
 * DSH 这轮把不少能力从「实验组合包」转正，工具面因此变了三处：
 *   ① **新增一个真的会进仿真会话的全局工具**：`dsh-base` 现在默认挂
 *      `working-directory` + `tool-working-directory` 两行，于是 `working_directory`
 *      和 `list_mcp_resources` 一样属于**全局层继承**——QQ 会话一定拿得到，
 *      必须从 schema 隐藏（`state/tool-restrict.log` 的 known global tools 实测可见）。
 *   ② 新增终端能力 `dsh-tool-terminal`（`terminal_open|send|read|signal|close|list`）：
 *      终端 = 直接 shell，是本名单第一优先级要挡的东西；当前 composition 没启用，
 *      列进来是**回归网**（一旦被插件市场/组合包装上就自动挡）。
 *   ③ 新增会话历史检索 `dsh-tool-session-query`
 *      （`session_search|trace`、`session_event_read|search|trace`）：
 *      能跨会话读事件正文 ⇒ 等于把别的聊天记录递给 QQ 群，列进来。
 *   另有两个「装载权」入口同轮补上：`plugin_market`（插件市场，等价 plugin_manager）
 *   与 `create_worktree`（写盘 + 起 git 进程）、`wait_agent`（team 家族同族）。
 *
 * ⚠️ 0.2.1 把 Codex / Claude Code 从内置 preset 改成**按需安装的可选插件**，
 *    因此 `subagent_codex` / `subagent_claude_code` 在默认安装里**不存在**——
 *    restrict 对它们必然抛错。但用户一旦装上那两个组合包，名字就会回到全局层，
 *    所以仍然保留为**可选项名单**（{@link OPTIONAL_BUNDLE_TOOL_NAMES}）而不是删掉；
 *    扫描器/测试把这一组排除在「拼错假名」判定之外，其余名字照旧逐个对账。
 *
 * 2026-12-18 针对 DSH 0.3.0-rc.4 重新对账（`node scripts/scan-dsh-tool-names.mjs`，
 * 扫描 377 个包 / 70 个工具名候选）：
 *   ① **0.3 已删除 / 改名的 5 个旧名字**（restrict 会静默失效，是上次对账最大的教训）：
 *      · `cordis_inspect_list` / `cordis_inspect_query` → 0.3 合并为 `cordis_inspect`
 *      · `spawn_teammate` → Team 模式改为共享任务板（`team_task_*` 仍在）
 *      · `working_directory` → dsh-base 不再挂这个工具（扫遍安装包无此名）
 *      · `create_worktree` → 0.3 改为 `enter_worktree` / `exit_worktree`
 *   ② **0.3 新增、必须隐藏的危险面**（扫描器「危险语义未覆盖」6 个 + 同族补齐）：
 *      · `apply_patch`（dsh-tool-fs，写盘）
 *      · `cordis_inspect`（读宿主运行期状态）
 *      · `session_send_message`（dsh-tool-session-control，跨会话发消息）
 *      · `timeline_read`（dsh-timeline，读任务树/进度汇报；同包其余 4 个 *_ 一并列回归网）
 *      · `user_terminal_list` / `user_terminal_read`（dsh-terminal-panel，读用户自己的终端）
 *      · `list_host`（dsh-tool-exec-host，切换执行主机）
 *      · `enter_worktree` / `exit_worktree`（写盘 + 起 git 进程）
 *   ③ 0.3 Web 组合默认不再全局挂 `web_search` / `web_fetch`（改由各 preset 自己挂 tool-web），
 *      因此守卫仍**不**额外放行它们；QQ 的联网搜索走 `mcp__web-search-safe__` 前缀
 *      （verify 脚本有一条断言：守卫源码里不得出现这两个字面量）。
 */
const LOCAL_EXECUTION_TOOLS = [
  // shell / 进程
  'pwsh', 'bash',
  // 文件读写
  'read', 'read_image', 'write', 'edit', 'apply_patch', 'str_replace_editor',
  // 文件检索
  'glob', 'grep',
  // 自带运行时（Python/Node/pnpm 的绝对路径）⇒ 等于把"跑代码"递给模型
  'load_workspace_dependencies',
  // 派生 agent 与编排（都能间接拿到 shell）
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  // 插件/cordis 运行期检查：能读宿主状态（0.3 起合并为这一个名字）
  'cordis_inspect',
  // 本机文件 + 进程：plugin-guard 会改写配置并 spawn pnpm
  // 注（本机 2026-10-11）：这三个名字来自 `dsh-plugin-guard` bundle，本 profile 没装它，
  // 因此启动日志会有三行 `skip restrict <name>: unknown global tool`。这是**预期噪音**：
  // apply() 是逐个名字 restrict 的（见下方循环注释），未知名字单独跳过、不影响其余名字；
  // 而上游 test-preset-local-tools.mjs 又要求这三个名字**必须**在名单里，所以不要删。
  'dsh_snapshot', 'dsh_rollback', 'incident_resolved',
  // 会话/交付/任务面
  // 注意：`todo_write` 与 `ask_user_question` **故意不在**此名单——它们是下面
  // SAFE_EXACT 允许的无害模型侧工具，两边不能自相矛盾。
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  // 0.2.0 新增对账（见上方长注释的 4 类判定）：
  //   ① 全局层默认启用 ⇒ 真的会进仿真会话
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  //   ② 派生 agent / 执行外部代码
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  //   ③ 插件装载权（= 任意代码执行）
  'plugin_manager',
  //   ④ 无人值守的自我调度
  //   名字随 DSH 版本变：0.2.0 及更早是 update/delete，0.2.1 起改名 view/edit。
  //   四种都挡，但都归入 OPTIONAL_BUNDLE_TOOL_NAMES —— 一次安装只可能存在其中一对，
  //   另一对 restrict 会抛错（被 apply() 逐个 try/catch 吞掉），扫描器也不该把它
  //   判成假名（否则在 0.2.0 和 0.2.1 两种机器上会各报一次假红）。
  'schedule_create', 'schedule_list',
  // 0.2.1 新增对账（2026-10-22，见上方长注释）：
  //   ①（working_directory 在 0.3.0 已不存在，见 0.3 注释）
  //   ② 终端（= shell）
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  //   ③ 会话历史检索（能读别的会话的事件正文）
  'session_search', 'session_trace', 'session_event_read', 'session_event_search', 'session_event_trace',
  //   ④ 装载权（create_worktree 在 0.3.0 已改名 enter_worktree/exit_worktree，见 0.3 注释）
  'plugin_market',
  //   ⑤ team 家族同族补齐
  'wait_agent',
  // 0.3.0 新增对账（2026-12-18，见上方长注释）：
  //   ① 跨会话发消息 / 切换执行主机
  'session_send_message', 'list_host',
  //   ② 任务树/进度汇报（读本身无害，但 QQ 会话用不到，列进来当回归网）
  'timeline_read', 'timeline_pull', 'timeline_reply', 'timeline_tasks', 'timeline_tree',
  //   ③ 用户自己的终端（只读，但也是宿主机信息）
  'user_terminal_list', 'user_terminal_read',
  //   ④ 工作树写盘 + 起 git 进程
  'enter_worktree', 'exit_worktree',
  //   ⑤ Office skill 激活后才注册的文档工具（dsh-tool-document）：能读/转文档；
  //      QQ preset 不挂 skill，列进来是回归网
  'document_render', 'document_convert', 'document_recalculate',
  // 已装但当前未进 bundles 的插件（一旦加回就是新口子）
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
]

/**
 * 0.2.1 起改为「按需安装」的可选能力包里才会注册的全局工具名。
 *
 * 它们默认**不存在**于安装树里（0.2.0 时写在 `dsh-web-app/presets/*.patch.yml`），
 * `tools.restrict()` 对它们必然抛错——守卫逐个 try/catch 正是为这种名字设计的。
 * 保留的收益：用户装上 Codex / Claude Code 组合包后，名字回到全局层时**立刻**被挡，
 * 不必等下一次对账。
 *
 * 扫描器与测试用这一组把「可选项」和「拼错的假名」区分开：只有不在本组、又扫不到的
 * 名字才判成假名。
 */
export const OPTIONAL_BUNDLE_TOOL_NAMES = Object.freeze([
  'subagent_codex',
  'subagent_claude_code',
  // dsh-tool-schedule 的两代名字：0.2.0 及更早用 update/delete，0.2.1 起改名 view/edit。
  // 一次安装只可能存在其中一对，另一对 restrict 会抛错（apply() 逐个 try/catch 吞掉，
  // 计入「本版本不存在」）。放本组是为了让扫描器/测试把「版本差异」与「拼错假名」分开，
  // 否则 0.2.0 机器会把 view/edit 报假红、0.2.1 机器会把 update/delete 报假红。
  'schedule_update',
  'schedule_delete',
  'schedule_view',
  'schedule_edit',
  // dsh-plugin-guard 提供（可选 bundle，本机 profile 没装）。上游要求这三个名字
  // 必须在守卫名单里，所以不能删；本机启动日志里那三行
  // `skip restrict <name>: unknown global tool` 是预期噪音，不是 bug。
  'dsh_snapshot',
  'dsh_rollback',
  'incident_resolved',
])

const KNOWN_DANGEROUS_GLOBAL_TOOLS = [
  // 本地执行面（见上）
  ...LOCAL_EXECUTION_TOOLS,
  // 按需安装的可选能力包（0.2.1 起默认不存在；装上就要挡）
  ...OPTIONAL_BUNDLE_TOOL_NAMES,
  // dsh-super-injector / 开发注入器（0.1.7-rc.2 实测注册的全局工具）
  // 说明：这些名字是**运行时**才出现的（注入即注册、卸载即消失），所以只能尽力 restrict；
  // 真正的边界是下面的执行期白名单。
  'dev_build_plugin',
  'dev_clear_routes',
  'dev_fix_patch',
  'dev_heal_links',
  'dev_inject_plugin',
  'dev_injected_list',
  'dev_install_package',
  'dev_plugin_status',
  'dev_release_plugin',
  'dev_reload_package',
  'dev_scaffold_plugin',
  'dev_self_test',
  'dev_stage_add',
  'dev_stage_call',
  'dev_stage_demote',
  'dev_stage_list',
  'dev_stage_promote',
  'dev_uninject_plugin',
]

// 去重后才是真正要 restrict 的集合：名单里有 3 个名字同时出现在 OPTIONAL_BUNDLE_TOOL_NAMES
// （dsh_snapshot / dsh_rollback / incident_resolved），重复 restrict 没有意义，也会让
// 「调用了几次 / 藏了几个」这类计数对不上。
const DENY_NAMES = Object.freeze([...new Set(KNOWN_DANGEROUS_GLOBAL_TOOLS)])

// 供 test-preset-local-tools.mjs 导入并与 DSH 真实工具名对账，避免两份名单漂移。
export const RESTRICTED_TOOL_NAMES = DENY_NAMES

// 执行期白名单：不在这些范围内的工具一律拒绝。
// 前缀覆盖 DSH MCP client 暴露的命名空间工具。
const SAFE_PREFIXES = [
  'mcp__snowluma__',
  'mcp__snowluma-host__',
  'mcp__web-search-safe__',
]

// 无害模型侧工具：ask_user_question 用于把问题转给管理员/用户，
// todo_write 仅维护任务列表。若后续 preset 不再挂载这些工具，保留无害。
//
// meow-memory（记忆插件）的六个读写工具：QQ 群里要让机器人记住人和事，
// 就必须放行这几个。故意**不放行**的两个：
//   memory_home —— 会改实例级数据目录（跨 profile 的全局副作用）；
//   memory_dream —— 会另起一轮后台反思，等于让群友间接烧模型调用。
const SAFE_EXACT = new Set([
  'ask_user_question',
  'todo_write',
  'memory_search',
  'memory_remember',
  'memory_read',
  'memory_update',
  'memory_find_similar',
  'memory_project',
])

// ── 诊断落盘：restrict 失败时到底为什么 ────────────────────────────────────
//
// 为什么必须落盘（2026-10-18 实测）：重启之后新建的 QQ 会话 schema 里，
// `dev_*` **仍然是 18 个**——说明 `ctx.tools.restrict({deny})` 根本没生效，
// 而失败被下面的 per-name try/catch 吞掉了。DSH 的 stderr 不落日志文件（只有启动失败
// 才会写 ~/.dsh/logs），所以「为什么失败」在现网完全不可观测。
//
// 这里把失败原因写到 <repo>/state/tool-restrict.log（有界、只写最近 20 行），
// 并把失败的名字在 3 秒后重试一次：如果只是「注入器比 preset 晚注册」的时序问题，
// 重试就能把工具真正藏掉；如果重试也失败，日志里会留下 DSH 的原始报错，
// 下次排查不用再猜。
const DIAG_FILE = (() => {
  // 测试可用 QQ_TOOL_RESTRICT_LOG 改到临时文件，避免污染真实 state/
  if (process.env.QQ_TOOL_RESTRICT_LOG) return path.resolve(process.env.QQ_TOOL_RESTRICT_LOG)
  try {
    // 本文件位于 <repo>/plugins/qq-agent-presets/，往上两层就是仓库根
    return fileURLToPath(new URL('../../state/tool-restrict.log', import.meta.url))
  } catch { return '' }
})()

function writeDiagnostics(lines) {
  if (!DIAG_FILE || !lines.length) return
  // 单行截断：DSH 的报错里会把**整份** known global tools 清单拼进去（实测单行 2KB+），
  // 不截就等于把日志变成噪声。保留开头足够定位的信息即可。
  const trim = (line) => (line.length > 240 ? `${line.slice(0, 240)}…` : line)
  try {
    const previous = (() => {
      try { return fs.readFileSync(DIAG_FILE, 'utf8').split('\n').filter(Boolean) } catch { return [] }
    })()
    // 有界：只保留最近 20 条（每次 agent 创建都会写一轮，别让文件无限长）
    const next = [...previous, ...lines.map(trim)].slice(-20)
    fs.mkdirSync(path.dirname(DIAG_FILE), { recursive: true })
    fs.writeFileSync(DIAG_FILE, next.join('\n') + '\n', 'utf8')
  } catch {}
}

// 拒绝诊断：每个会话只记一次，避免模型反复试错刷屏。日志里只出现 sessionId 与工具名
// （sessionId 形如 qqb-g-<群号>-<hex>，本来就是本机会话文件的名字）。这条日志是「升级后
// QQ 工具突然全被拒」时唯一能快速定位的东西 —— 否则只能看到模型说「该会话不可用」。
const loggedBindingDenials = new Set()

function noteBindingDenial(exec, name) {
  try {
    const id = String(exec?.agent?.id ?? '') || '(无 agent)'
    if (loggedBindingDenials.has(id)) return
    if (loggedBindingDenials.size > 200) loggedBindingDenials.clear()
    loggedBindingDenials.add(id)
    console.error(`[qq-tool-restrict] 拒绝 ${name}：会话绑定校验未通过（agent.id=${id}；` +
      '这通常意味着该会话不是桥接创建的，或 exec 上没有 agent 字段）')
  } catch {}
}

export function apply(ctx) {
  // 注意：**不能**用「全局只跑一次」去重。实测（2026-10-31，DSH 0.2.1-rc.2）
  // 两个 preset 行各自实例化这个插件，拿到的是**不同的 ctx.tools**，restrict/guard
  // 也是各自 ctx 上生效的 —— 跳过第二次会让另一个 preset 完全没受保护。
  // 所以这里每次都注册；日志里出现两行「已隐藏 4 个」是预期行为，不是重复刷屏
  // （真正让日志爆掉的当年那条 7KB 报错，已在下面改成解析 known-globals 后的短摘要）。

  // 1) 把已知危险全局工具从 schema 隐藏（restrict 只影响继承的全局层，
  //    不会误删 preset 自己注册的 scoped 工具）。
  //
  // 口径（2026-10-31 实测）：DSH 0.2.1-rc.2 的全局层**只有 4 个**工具
  // （list_mcp_resources / list_mcp_resource_templates / read_mcp_resource /
  // working_directory）；本名单里其余 80 多个名字是「回归网」——它们要么在别的
  // composition 里、要么是运行期才注册的 dev_*，当前 DSH 版本根本不存在。
  //
  // 旧写法是逐个名字 restrict：85 次调用、81 次抛错，每次抛错都带一份完整的
  // known-globals 清单（单条 ≈7KB），于是 stderr 里刷出一行 7KB 的报错、还刷两遍。
  // 现在改成两步：
  //   ① 先整批 restrict 一次（全存在时最快，1 次调用）；
  //   ② 失败就**从报错里解析宿主给的 known globals 清单**，与名单求交集后整批再 restrict
  //      （原子语义下交集必然全部存在）；解析不到才退回逐个尝试。
  // 这样日志从 7KB 变成一行，也把「哪些名字本该存在却没有」明确记录下来。
  const stamp = new Date().toISOString()
  const knownGlobalsFromError = (message) => {
    const matched = /known global tools:\s*([\s\S]+)$/i.exec(String(message ?? ''))
    if (!matched) return null
    const names = matched[1].split(',').map((s) => s.trim()).filter(Boolean)
    return names.length ? new Set(names) : null
  }

  let firstOk = 0
  let absent = [] // 本版本不存在（预期：回归网 / 运行期才注册的 dev_*）
  let failed = [] // 真的失败（存在却藏不掉）——这才需要人看
  try {
    ctx.tools.restrict({ deny: DENY_NAMES })
    firstOk = DENY_NAMES.length
  } catch (error) {
    const known = knownGlobalsFromError(error?.message)
    if (known) {
      const present = DENY_NAMES.filter((name) => known.has(name))
      absent = DENY_NAMES.filter((name) => !known.has(name))
      try {
        if (present.length) ctx.tools.restrict({ deny: present })
        firstOk = present.length
      } catch (error2) {
        // 交集都失败说明不是「名字不存在」的问题，退回逐个尝试并如实记录。
        for (const name of present) {
          try { ctx.tools.restrict({ deny: [name] }); firstOk += 1 } catch (e) { failed.push(`${name}: ${e?.message ?? e}`) }
        }
      }
    } else {
      for (const name of DENY_NAMES) {
        try { ctx.tools.restrict({ deny: [name] }); firstOk += 1 } catch (e) { failed.push(`${name}: ${e?.message ?? e}`) }
      }
    }
  }

  console.error(
    `[qq-tool-restrict] 已隐藏 ${firstOk} 个全局工具；${absent.length} 个名字在本版本不存在（预期，见名单注释）；真正失败 ${failed.length} 个`
  )
  // 诊断文件只在**真的失败**时写：`absent` 是常态（名单里绝大多数是回归网名字，
  // 当前 DSH 版本本来就没有），写进文件只会变成噪声——旧版正是这样把日志刷成 7KB 的。
  if (failed.length > 0) {
    writeDiagnostics([
      `${stamp} restrict ok=${firstOk} absent=${absent.length} failed=${failed.length}`,
      `${stamp} 失败: ${failed.slice(0, 3).join(' | ').slice(0, 400)}`,
    ])
  }

  // 时序兜底：两类名字 3 秒后再试一次
  //   ① dev_*：注入器在 preset apply 之后才注册；
  //   ② 真正失败的名字：可能是「恰好在这一刻还没注册」，重试比直接放弃更接近事实。
  const retryNames = [...new Set([
    ...absent.filter((name) => name.startsWith('dev_')),
    ...failed.map((entry) => String(entry).split(':')[0].trim()),
  ])]
  if (retryNames.length) {
    const timer = setTimeout(() => {
      let ok = 0
      const still = []
      for (const name of retryNames) {
        try { ctx.tools.restrict({ deny: [name] }); ok += 1 } catch (error) { still.push(name) }
      }
      if (ok > 0) console.error(`[qq-tool-restrict] 延迟重试补藏 ${ok} 个工具`)
      writeDiagnostics([`${new Date().toISOString()} 延迟重试 ok=${ok} 仍失败=${still.length}${still.length ? `（${still.slice(0, 5).join(', ')}）` : ''}`])
    }, 3000)
    timer?.unref?.()
  }

  // 2) 执行期白名单：任何不在允许范围内的工具调用都会被拒绝。
  //
  // 同时做**会话绑定**校验：QQ MCP 工具里凡带 `key` 参数的，都必须指向当前会话。
  // 判据是「参数表**声明**了 key」而不是「运行时 arguments 里有 key」—— 声明才是工具的
  // 身份，运行时 arguments 是模型可控的；用它来判断「该不该校验」等于让攻击者自己选考卷。
  //
  // 可信身份取自 exec.agent.id（DSH 里 Agent.id 就是 SessionId，由桥接在 session/create
  // 时预分配、把 QQ 会话 key 编码进去），模型既看不到也改不了。
  ctx.tools.guard((exec) => {
    const name = exec?.name
    if (typeof name !== 'string' || name.length === 0) return '工具名无效，已拒绝'
    if (SAFE_EXACT.has(name)) return
    if (SAFE_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      // 会话绑定：凡带 key 的 QQ MCP 工具都必须是**当前会话**。未绑定会话（解不出身份）
      // 同样拒绝 —— 放行它等于给出跨会话读取的后门（见 qq-self-key.mjs 的注释）。
      const denial = sessionBindingDenial(exec, exec?.arguments)
      if (denial) {
        noteBindingDenial(exec, name)
        return denial
      }
      return
    }
    return `工具 "${name}" 不在 QQ 桥接白名单内，已拒绝（仅允许 QQ MCP 工具与无害模型侧工具）`
  })
}
