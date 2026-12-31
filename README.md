# dsh-session-task-remover 会话任务删除器

为 DeepSeek Harness（DSH）提供会话与子代理任务的永久删除能力：侧栏会话右键菜单与确认弹窗。默认只支持手动删除，**不会在模型会话里注册任何工具**。

> 删除不可恢复。插件不提供回收站，也不会备份日志。

## 功能

- 在侧栏会话的右键菜单中添加危险项「删除会话」，位于「归档」下方。
- 点击后先向宿主查询目标信息：标题、运行状态、拥有的子代理数量与最深层级，再由用户确认「永久删除」。
- 默认级联删除目标会话拥有的全部子代理任务（含多层嵌套），按由深到浅的顺序执行。
- 运行中的任务会先请求取消并等待空闲，再释放句柄、删除数据；等待超时则中止该项，不删日志。
- 清理范围：会话日志目录（含空的项目目录）、投影缓存、工作区记账（会话归属、归档、置顶）。
- 默认不向会话暴露 `session_delete`，不占用模型上下文，模型也无法调用删除。只有需要让助手代为操作时，才在配置里显式设置 `exposeTool: true` 开启可选的 `session_delete` 工具（说明见下文）。
- 中文、英文界面文案；图标、详情页资源齐全。

## 目录结构

```text
dsh-session-task-remover/
  package.json          插件清单（dsh.bundle.patch / dsh.client）
  cordis.patch.yml      插入 Host 行，默认 deleteSubagents: true、exposeTool: false
  index.js              Host 入口：两条 HTTP 路由；仅 exposeTool: true 时注册可选的 session_delete 工具
  lib/core.js           删除核心：快照、级联树、停止与释放、清理、报告
  client.js             Web 客户端：右键菜单、确认弹窗、界面刷新
  locale/zh.json        中文名称与简介
  locale/en.json        英文名称与简介
  icon.svg              插件图标
  docs/DETAIL.md        插件详情页文档
  test/core.test.mjs    核心删除逻辑测试（模拟宿主）
  test/client.test.mjs  客户端菜单/弹窗/删除流程测试（模拟 React 与 fetch）
  LICENSE               MIT
```

## 已验证环境

- 本机 DSH Desktop：`@deepseek-ai/dsh-desktop` 0.3.0-rc.4（运行时同为 0.3.0-rc.4）。
- 插件为纯 ESM，零运行时依赖，仅使用 Node 内置模块 `node:fs`、`node:os`、`node:path`。
- `package.json` 的 `engines` 只声明 `node: >=22`，有意不声明 `engines.dsh` 上界，也不依赖任何 `@deepseek-ai/*` 包。
- 自动化测试 20 项全部通过（Node v24.22.3：核心 14 项 + 客户端 6 项）。建议用 Node 24 的内置测试运行器执行 `npm test`。

## 安装

GitHub 仓库：<https://github.com/dearpapa98/dsh-session-remover>。npm 包名：`dsh-session-task-remover`（npm 上已有的 `dsh-session-remover` 是另一位作者的回收站版插件，不是本插件）。

当前 DSH Desktop 0.3.0-rc.4 没有独立的 `dsh plugin add` 命令行；官方安装入口是插件管理器的 `install_bundle`，它接受 npm 包名、Git 地址或本地目录。

### 从 GitHub 直接安装

在 DSH 插件管理（`plugin_manager` 的 `install_bundle`）中把 target 填为：

```text
github:dearpapa98/dsh-session-remover
```

不需要先克隆或手动编辑 profile。安装由插件管理器完成包安装与 bundle 选择，重启或重载桌面端后生效。

### 从 npm 安装

npm 包页面：<https://www.npmjs.com/package/dsh-session-task-remover>。

在插件管理的 `install_bundle` 中填 npm 包名：

```text
dsh-session-task-remover
```

也可以直接执行 `npm install dsh-session-task-remover` 安装包本身；要在 DSH 中启用，仍需通过插件管理登记该 bundle。

### 从本地目录安装

```bash
git clone https://github.com/dearpapa98/dsh-session-remover.git
```

把 `install_bundle` 的 target 指向克隆目录的绝对路径。

仓库本身不直接修改你的 profile。安装后在 profile 清单中应能看到：

- `dependencies` 含 `"dsh-session-task-remover"`（GitHub 安装时为对应的 Git 地址）；
- `dsh.profile.bundles` 含 `"dsh-session-task-remover"`。

安装前建议备份 `~/.dsh/profiles/desktop/package.json`。卸载时用插件管理移除该 bundle；已经删除的会话不会因卸载而恢复。

## 使用

### 界面

在侧栏某个会话上打开右键菜单，选择「删除会话」。弹窗会显示：

- 会话标题与 ID、当前是否在运行；
- 将一并删除的子代理数量与最深层级；
- 若目标是子代理，提示父会话历史目录可能仍保留其名字；
- 「从它分叉出来的独立会话不受影响」以及不可恢复提示。

确认后按钮显示「正在删除…」，完成后提示删除了多少个会话（含多少个子代理任务）。部分失败时保留弹窗并列出未完成项。

### 可选工具 `session_delete`（默认关闭）

1.0.2 起默认不注册该工具：普通会话、PTC 会话和子代理会话的模型工具列表都不会出现 `session_delete`，删除只能由你在右键菜单里手动确认。

只有明确想让助手代为操作时，才在 profile 的插件配置中设置 `exposeTool: true`。开启后该工具以全局作用域注册，会被所有未被预设过滤的会话继承，模型可以删除其他会话（仍拒绝删除当前调用所在的会话及其祖先）；不需要时请保持关闭或改回 `false`。

```json
{"discover": true}
{"discoverTree": "session-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"}
{"sessionId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"}
{"sessionId": "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx", "keepSubagents": true}
```

- `discover: true`：列出根会话及其 `running` / `live` 状态，不删除任何内容。
- `discoverTree`：只读预览指定会话拥有的子代理树（深度、父子关系、模式、运行状态、提示）。
- `sessionId`：精确删除。新旧两种写法（裸 UUID 与 `session-` 前缀）都接受并统一匹配。
- `title`：省略 `sessionId` 时的后备，仅在标题唯一匹配一个根会话时使用，否则拒绝。
- `keepSubagents: true`：只删目标自身，留下它拥有的子代理会话成为孤儿（默认 `false`，即级联删除）。

工具会拒绝删除当前调用所在的会话及其任何祖先。这一保护不能防止模型删除其他会话；这也是它默认关闭的原因。

## 删除范围

- 会删除：目标会话；默认还包括通过 `header.origin === "subagent"` 与 `parentSession` 链归属它的全部子代理，以及 `subagents.listDescendants` 报告、日志快照未覆盖但能由 `persistence.stat` 找到且确认为子代理的后代。catalog 中的 `diagnostic` 只记录为诊断，不当作待删目标；catalog 列出的条目若找不到对应会话或并非子代理，只给出提示并跳过。
- 不会删除：从目标分叉出来的独立根会话（`isSeeded: true` 但 `origin` 不是 `subagent`）；与目标无归属关系的会话；`external` 模式子代理不纳入。
- 只读或只预览的操作（`preview`，以及开启工具后的 `discover`、`discoverTree`）不会改动日志、缓存或工作区。

每个目标的处理顺序：定位日志目录 → 取活动会话/代理 → 取消并等待空闲 → flush → 释放活动句柄 → 等待异步监听落盘 → 删除日志目录 → 删除投影缓存文件 → 清理工作区记账 → 广播 `api-session/removed`。

## 兼容性设计

目标是在当前版本可用，并尽量平滑跨越以后的小版本升级；任何依赖宿主内部实现的插件都无法承诺未来版本零改动。具体做法：

1. **不设版本号硬门槛**：不写 `engines.dsh`、不声明宿主包的 `peerDependencies`，未来版本不会因为版本区间检查被直接拒绝加载。
2. **零内部导入**：不 `import` 任何 `@deepseek-ai/*` 模块，宿主结构变化不会导致模块解析失败。
3. **运行时能力探测**：所有服务通过 `ctx.get(...)` 或属性访问取得；释放活动会话/代理时按候选方法名依次探测（如 `sessions.disposeSession`、`removeSession`、`detachSession`、`detach` 等，代理侧类似），命中哪个用哪个。
4. **公开接口优先，当前版本内部结构仅作回退**：定位日志目录优先使用 `sessionPersistence.stat(id).location.path`（公开返回值）并辅以磁盘扫描；释放活动句柄在公开释放方法都不存在时，才回退到当前版本的 `entry.detach`、`agents.detachEntered(entry)`、`entry.detach()`。
5. **可选依赖降级**：投影缓存目录、工作区服务缺失时跳过对应清理并继续；`subagents` 不可用时仍能根据会话 header 构树；HTTP 路由或可选工具任一注册失败不影响另一半。
6. **失败可诊断**：无法释放、等待超时、未知存储后端、日志删除失败都进入 `incomplete` / `failed` 明细并附步骤名，不会静默当作成功。

需要如实说明的边界：DSH 当前没有公开的会话删除接口，核心流程仍依赖会话存储、代理注册表和投影缓存的当前行为。如果未来版本更换存储后端（例如改用 SQLite 作为唯一后端）、改变活动句柄的释放方式或移除 `api-session/removed` 事件，插件可能返回未完成项或需要适配；升级 DSH 后建议先运行自动化测试（若已开启 `exposeTool`，可先用 `discoverTree` 只读预演），再在可恢复的数据上验证删除。

## 已知限制

- **不可恢复**：删除日志目录、投影缓存文件后无法从插件内找回。
- **单独删除子代理**：DSH 的子代理目录由父会话日志中只增的 `subagent/catalog` 事件折叠而来，本插件不改写父会话日志，也不给宿主打补丁，因此父会话的历史目录可能仍显示该子代理的名字。删除根会话时父会话本身也被删除，不存在此残留。
- **`keepSubagents: true`**：开启可选工具后传入该参数，留下的子代理成为孤儿，可能继续出现在列表或占用磁盘，由调用者自行负责。
- **外部子代理**：`mode: external` 不由本插件删除。
- **非 JSONL 后端**：若既没有 `location.path` 又不是活动会话，无法安全确定落盘位置，会拒绝并报告 `log-directory` 未完成，而不是盲删。
- **等待超时**：代理在 `stopTimeoutMs`（默认 10 秒）内未空闲时保留文件并报告未完成，可稍后重试。
- 不提供批量选择、回收站、撤销或导出功能。

## 配置

`cordis.patch.yml` 默认设置 `deleteSubagents: true`、`exposeTool: false`（只保留手动右键删除）。其余为可选调优，通常无需修改：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `deleteSubagents` | `true` | 默认级联删除拥有的子代理 |
| `exposeTool` | `false` | 是否注册可选的 `session_delete` 模型工具；只有布尔值 `true` 才开启，开启后全局生效并进入未被过滤的模型会话 |
| `sessionsRoot` | `<DSH_HOME>/sessions` | 会话日志根目录 |
| `projectionRoot` | `<DSH_HOME>/storages/session_projcache/sessions` | 投影缓存目录 |
| `stopTimeoutMs` | `10000` | 等待代理空闲的上限 |
| `releaseDelayMs` | `120` | 释放活动句柄后等待异步监听的时间 |
| `removeRetries` / `removeRetryDelayMs` | `12` / `120` | 删除日志目录的重试次数与间隔 |
| `cacheRetries` / `cacheRetryDelayMs` | `10` / `80` | 活动会话释放后等待缓存落盘并清理的重试 |

`DSH_HOME` 环境变量会被识别，默认 `~/.dsh`。

## 安全

- 两条 HTTP 路由只接受 `POST`，JSON 请求体上限 64 KiB；`sessionId` 必须通过严格字符校验，禁止路径分隔符与 `..`。
- 路由要求宿主鉴权；浏览器跨站 `Origin` 与 `Host` 不一致时返回 403。
- 删除前由界面展示影响范围并要求二次确认；默认不注册任何模型工具，模型无法调用删除接口。只有在用户显式设置 `exposeTool: true` 时才会开放可选工具。
- 所有文件删除仅限已解析出的会话目录、对应缓存文件与工作区记账，不做通配符递归清理。

## 开发与测试

```bash
npm test
node --check index.js
node --check client.js
```

测试覆盖：ID 归一化、级联由深到浅且不删 fork 与无关会话、保留子代理、以子代理为目标只删其子树、根 fork 隔离、裸 UUID 根清理工作区的 `session-` 前缀记账、代理永不空闲时保留文件并报告、未知后端拒绝、非法或未知 ID、只读操作不产生副作用、磁盘扫描、HTTP 路由鉴权与 Origin 校验、默认不注册模型工具、非布尔 `exposeTool` 不生效、显式 `exposeTool: true` 才注册、可选工具的调用者保护；客户端覆盖模块注册、右键菜单贡献、预览弹窗渲染、确认删除与请求载荷、取消不删除、失败提示与关闭行为。

## 更新记录

### 1.0.2

- 会话里不再出现删除工具：`session_delete` 改为默认关闭，只有配置中 `exposeTool: true` 才注册。默认只保留侧栏右键菜单、确认弹窗与两条受鉴权的 HTTP 路由，模型会话不再拿到任何删除工具。
- `cordis.patch.yml` 默认写入 `exposeTool: false`；补充测试确认默认不调用 `tools.register`、非布尔值不生效、只有显式 `true` 才注册。

### 1.0.1

- 修复点击右键菜单「删除会话」后没有弹窗的问题：`client.js` 的弹窗组件运行在模块闭包里，但 `React` 之前只在懒加载工厂内用 `var` 声明，组件渲染时解析到未定义标识符并抛出 `ReferenceError: React is not defined`。现在工厂会把 `require('react')` 的结果（含 default 包装的互操作形式）赋给模块级绑定，弹窗可以正常渲染。
- 新增 `test/client.test.mjs` 回归测试，覆盖菜单、弹窗、确认删除与失败路径。

## 参考与许可

实现思路参考了社区插件 `liuyu-f/dsh-plugin-session-cascade-delete` 与 `DDDMUC/dsh-delete-session`（均为 MIT），源码未随本插件分发。本插件为独立重写，采用 MIT 许可，见 `LICENSE`。