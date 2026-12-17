# dsh-freehand

在 DeepSeek Harness 中使用 [Microsoft FreeHand](https://github.com/microsoft/FreeHand) 风格的极简预设。模型通过 Bash 编辑自己的上下文，原始会话记录仍然保留。非官方实验项目，当前版本 0.1.3。参见[许可](bundle/LICENSE)和[原版提示词署名](bundle/NOTICE)。

## 安装

1. 下载并解压本仓库或克隆到本地，确保 `bash` 可用（Windows 已测试 Git Bash）。
2. 在 DSH 的「插件 → 添加插件」选择仓库中的 **`bundle` 子目录**，不是仓库根目录或压缩包。链接安装后请保留该目录。DSH 可能需要联网校验已有依赖。
3. 如提示需要重启，重启 DSH 后新建会话，选择 **FreeHand**。归档安装请先解压，选择 `package/` 目录。

模型可在用户消息的 `content` 中添加 `{"type":"image","path":"assets/example.png"}`，读取当前本地工作目录内的图片。视觉模型接收原生附件，纯文本模型看到占位说明。状态行分开展示当前估算和上次实测；累计值取自 DSH 主请求统计，不含辅助摘要，不等于账单。

**Windows 仅支持完全访问模式。** Bash 命令以当前用户权限执行，可能修改工作区外的文件。仅在可信环境使用，预设不会自行更改权限。

### 从 0.1.2 或更早版本升级：不迁移旧会话

0.1.3 起系统提示固定写 `$DSH_FREEHAND_TRANSCRIPT`，由 DSH 原生托管 shell 环境在每次 FreeHand Bash 调用时按会话注入真实 transcript 路径。0.1.2 及更早版本把各会话的绝对路径直接写进系统提示；这些旧会话（以及升级前从它们派生的 fork）不做迁移。升级后继续旧会话时，系统提示因文本变化先追加一条原生 reset system 节点，随后 FreeHand 以 `expected stable system head` 拒绝首个新请求。

**升级前请先备份 DSH 用户数据**，至少包括 `$DSH_HOME/freehand/transcripts` 和需要保留的会话记录。升级后请新建 FreeHand 会话；新会话及其 fork 从第一条系统提示开始就使用固定文本，不受影响。旧会话的记录仍留在原处，仅作为资料，不要在旧会话里继续工作。

## 复测

在 DSH PowerShell 工具环境中，从本目录执行；使用桌面版内置模块，不安装依赖、不访问真实模型。每次在本目录创建独立测试目录，运行完成后清理。

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test.cjs --sqlite
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-bash.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-bash.cjs --sqlite
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-preset.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-m4.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-shell-env.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-cua.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-image.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-image.cjs --sqlite
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-status.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-status.cjs --sqlite
```

两种存储后端分别运行路由测试和真实 Bash 文件编辑测试。模型为离线替身，恢复测试重建 Cordis 上下文，不重启桌面应用。

另有三项专项回归：`test-m4.cjs` 覆盖「空白 standard 会话经原生 `select` 切到 freehand」及直接创建 FreeHand 的阳性对照：下游请求前 transcript 已存在、真实 Bash 经 `$DSH_FREEHAND_TRANSCRIPT` 写入的随机记忆到达下一次下游请求、删除后消失，并验证切出、其他会话与从日志恢复；`test-shell-env.cjs` 挂载真实 shellEnv、原生 subagent fork 和持久化，验证新会话提示词恒定而真实 Bash 路径各自正确、并发不串线、Standard 与切出的会话无变量、子会话经真实 Bash 增删重排下游且父不被污染、父被 settlement 回唤时正常完成不报错，以及旧 generation 会话存活时重新注册不冲突、最后一个 generation 释放后贡献者正确注销并可重新注册；`test-cua.cjs` 挂载桌面 CUA 共享提供方（合成后端，不启动原生 helper），验证 standard 仍保留 `cua_run_code`，而直接创建及切换得到的 FreeHand 会话只暴露 `bash`。三者都用隔离临时目录和合成数据。

预设测试还需在仓库同级放置原版 `FreeHand` 源码以比对提示词。启动插件无需原版源码。Bash 默认超时 120 秒，`timeoutMs` 上限 24 小时，不提供后台任务参数。Windows Git Bash 超时或取消后，子进程仍可能运行。

## 打包与交付

源码目录里 `bundle/` 就是包根；`pack.cjs` 按 `package.json` 的 `files` 生成 npm 兼容的 `.tgz`，不依赖 npm/pnpm，也不联网。

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\pack.cjs
rtk bypass "$env:DSH_NODE_EXECUTABLE" .\test-package.cjs
```

- 产物：`dist/local-dsh-freehand-preset-0.1.3.tgz`（17 个文件）。
- 归档用固定 mtime/mode/顺序写入，同一份 `bundle/` 两次构建字节一致；SHA256 只反映内容。
- 当前产物 SHA256：`bb7b5551806abe6cd636ffc135d03f2ff009249d7b38f41406f03b180cd90b5e`（26,805 字节）。改动 `bundle/` 后必须重打包并更新这一行。
- `test-package.cjs` **只读最终 `.tgz`**：解包到临时目录，装进合成 profile，再走真实 `loadProfileDirectory` → `PluginPackages`（宿主自身模块解析）→ Loader 导入 → `@deepseek-ai/dsh-agent-preset` 注册 → 建会话跑 `bash -lc` 并编辑 transcript。两种安装形态都跑：`copy`（tarball 安装，包在 profile 内）和 `link`（本地目录安装，包是链接根）。
- 收到 `.tgz` 后请先解压，在 **Plugins** > **Add plugin** 里选择解压出的 `package/` 目录。

安装形态影响依赖解析，这是实测结论：`copy` 形态下宿主会把裸 `@deepseek-ai/dsh-*` 请求路由到安装目录；`link` 形态下包是链接根，宿主只按 `peerDependencies` 声明过的名字路由。因此 `package.json` 必须声明 `@deepseek-ai/dsh-llm` 和 `@deepseek-ai/dsh-bash-sandbox` 为 peer，`test-package.cjs` 对此有断言。`dsh-require.cjs` 依次尝试裸请求、`DSH_INSTALL_DIR`、自身目录。

预设声明里的本地行名必须是本包子路径（`@local/dsh-freehand-preset/plugin.cjs` 等），不能用 `./plugin.cjs`：补丁解析器只把**顶层**插入行的相对名转成文件 URL，`config.plugins` 里的相对名会被当作相对 profile 目录解析。

## 数据流

1. 模型响应前 `snapshot(session)` 记下历史前缀和版本。测试工具通过 JSON 往返编辑 `{revision, items}`，版本基准保留在宿主内。
2. `applyEdit` 校验前缀和工具配对，只对旧前缀写入一个原生替换事件。版本数据放在自定义消息来源的 `items` 字段。初始系统指令和新追加的工具轮次不参与替换。
3. `llm/stream` 只为当前有效预设是 FreeHand 的会话主请求展开历史（由原生 `agentPresets.presetForSession(session)` 读取，含空白会话经原生 `select` 的切换与日志恢复；不读静态创建 header），沿用当前供应商和模型重新调度，不注册虚拟供应商。原始事件不改写，使用 `isAppendSurfaceEvent` 可取出原始对话。重放不依赖编辑文件。
4. 系统提示固定使用 `{{transcript_path}}` → `$DSH_FREEHAND_TRANSCRIPT`，不再按会话拼绝对路径。`plugin.cjs` 用原生 `ctx.shellEnv.register` 声明这个 `DSH_*` 变量，只在每次本地 Bash 执行时按调用 Agent 的 Session 计算 `store.path(id)/transcript.json`（纯计算，不建目录），不写 `process.env`。FreeHand 的每次预设修订共享宿主根上下文上的同一个贡献者，首个存活修订注册、各修订登记自己的解析器，最后一个修订释放时注销；旧 generation 仍被会话持有时重新注册不会撞名，旧修订释放也不会让新修订失去变量。原生 fork 继承同一 system 节点与历史，但执行时拿到自己的路径值。

## 边界

重建运行时后按消息 ID 对齐未采纳编辑，无法确认时保留冲突副本。撤销候选只依赖宿主日志。窗口溢出时优先撤销候选；没有候选时最多请求一次无工具摘要，保留近期回合，失败则返回原错误。测试用脚本模拟摘要内容，不验证真实模型摘要质量。

原生 `deriveMessages()` 仍看到占位消息，不等于下游展开后的请求。FreeHand 将自行估算上下文、处理溢出。离线测试挂载实际重试和用量模块，核对模拟限流、模型切换和返回用量，不代表真实费用或签名已经验证。重新调度会再次经过流式监听器，完整桌面插件共存、真实认证和附件仍待验证。

离线图片测试验证原生附件引用与请求序列化，不代表真实识图。导出过滤消息来源和供应商回放状态；模拟 API 拒收时仅恢复候选所替换的部分，保留新增消息。并发多进程编辑和本版本真实桌面端到端行为尚未验收。

0.1.3 的变量注入只覆盖本地 shell 执行器；远程 exec-host 路径不传本地 shellEnv，不保证 `$DSH_FREEHAND_TRANSCRIPT` 可用。旧会话不迁移，升级前备份与新会话边界见上文。

## 包内结构

`bundle/` 是包根，只放运行期文件与展示资源；测试、打包脚本和开发文档留在上一级，不进包。

| 文件 | 作用 |
| --- | --- |
| `cordis.patch.yml` | 插入 `preset-freehand` 行：persona、隔离 bash realm、工具掩码、上下文插件。 |
| `plugin.cjs` | 预设的宿主入口：transcript 存储、按当前有效预设绑定会话、展开钩子、两个提示词变量，以及跨预设修订共享的 shellEnv 变量贡献者。 |
| `context.cjs` | 快照/提交/展开与 `llm/stream` 拦截。 |
| `transcript.cjs` | 每会话目录、原子写、拒收文件留存。 |
| `bash-login.cjs` | `bash -lc` 的沙箱执行器子类。 |
| `tools-only.cjs` | 通过 `setHosts()` 限定 FreeHand 的工具列表和调用入口，只放行 `bash`，不改变宿主或其他预设的工具。 |
| `dsh-require.cjs` | 从运行中的宿主解析 DSH 包。 |
| `locale/`、`icon.svg`、`docs/` | 插件管理器的标题、说明、详情页与图标。 |
| `LICENSE`、`NOTICE` | 本包许可，以及原版提示词的署名与许可。 |
