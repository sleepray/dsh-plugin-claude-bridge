# dsh-plugin-claude-bridge

让 Claude 通过一个文件夹遥控 DeepSeek Harness（DSH）。Claude 往 `inbox/` 写任务文件，插件在
**DSH 进程内**新建会话、建目标并自动多轮续跑；进度和结果写回 `outbox/`，Claude 读文件就能知道跑到了哪一步。

和 `dsh-headless/run.sh` 的区别：

| | headless（run.sh） | 桥接插件 |
|---|---|---|
| 目标多轮 | 每轮结束 headless 退出，需 Claude 手动 `--session-id` 续跑 | goal-round-driver 在同一进程里自动续跑，直到 complete / blocked |
| 桌面端查看 | 用户点开会话会占住写入，Claude 无法续跑 | 会话属于桌面进程，可以随时打开看、暂停、接管 |
| Claude 怎么看进度 | 读 jsonl 事件流 | 读 `status.json` / `result.json` |

设计背景见 [设计.md](设计.md)。

## 安装

### 桌面版（会改常驻配置，由用户决定）

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add link:/Users/chenlei/Documents/deepseek-harness/default-workspace/dsh-plugin-claude-bridge
```

2026-12-01 已装进桌面版：执行 add 之后桌面端**不用重启**就加载了插件（bridge.log 里出现「已启动」，锁的 pid 是桌面 host 进程）。

**改代码后要重启 DSH 才生效**：测试 profile 里编辑 `lib/index.js` 会触发热重载，但 2026-12-02 在桌面版上实测**不会**（status.json 仍按旧代码写）。改完要重启桌面端或在插件页重新加载插件；`running/` 里的任务由重启后的新实例接手（目标会变成 disarmed，`resumeOnRestart` 会自动恢复）。确认新代码已加载：看 bridge.log 里是否出现新加的日志，例如续用会话时的「续用会话，保留原标题」。

卸载：

```bash
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop remove dsh-plugin-claude-bridge
```

如果只想暂时停用、不卸载，可以把配置里的 `enabled` 设为 `false`。

### 测试 profile（已用于验证）

```sh
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
"$DSH" bridge-test --from-default-profile web --dump-config      # 用 web 模板新建 profile（headless 模板没有 session-controller，不能用）
"$DSH" plugin --profile bridge-test add dsh-opencode-go@0.4.5
"$DSH" plugin --profile bridge-test add link:$PWD                 # 在本目录执行
cd /tmp/bridge-test && DSH_PERMISSION_MODE=danger-full-access "$DSH" --profile bridge-test \
  --patch ../dsh-headless/opencode-go.patch.yml --patch samples/bridge-test.patch.yml --no-open --port 0
```

`samples/bridge-test.patch.yml` 把根目录设为 `/tmp/bridge-test/.claude-bridge`，不会碰默认工作区。

## 配置

不写配置也能用，默认值如下（在 profile 用户层或 `--patch` 覆盖层里改 `id: claude-bridge` 这一行的 `config`）：

```yaml
- id: claude-bridge
  config:
    root: ~/Documents/deepseek-harness/default-workspace/.claude-bridge
    allowedRoots: [<root 的上级目录>]   # 任务的 cwd 必须在这些目录之内
    pollMs: 10000                # 扫描 inbox 的间隔（1s–10min）
    tickMs: 3000                 # 检查运行中任务的间隔；目标、Agent 有事件时会立即检查
    maxConcurrent: 2             # 同时执行的任务数，其余排队（1–8）
    defaultMaxGoalRounds: 256    # 任务没写 maxGoalRounds 时使用
    objectiveMaxChars: 4000      # 提示词超过这个长度就不直接当 objective（见下文）
    pausedTimeoutMinutes: 120    # 目标暂停超过这么久，记为 cancelled
    stalledTimeoutMinutes: 30    # 目标 active 但 disarmed 且 Agent 空闲超过这么久，记为 stalled
    lastMessageMaxChars: 20000   # result.json 中最后一条助手消息的截断长度
    resumeOnRestart: true        # 插件或 DSH 重启后，对 active+disarmed 的目标调用 goals.resume 恢复自动续跑
    enabled: true
```

## 文件夹协议

```
.claude-bridge/
  inbox/      Claude 写 <id>.task.json；要取消时写 <id>.cancel（内容任意）
  running/    插件领取后移到这里（原子 rename，防止重复执行）
  outbox/     <id>.status.json（持续覆盖写）、<id>.result.json（结束时写一次）
  archive/    结束后的任务文件、处理过的 .cancel、重复或非法的任务文件
  bridge.log  插件日志（追加写）
  bridge.lock 根目录锁（pid + 心跳），避免桌面端和测试 profile 同时处理同一个根目录
```

### task.json（Claude 写）

文件名就是任务 id：`<id>.task.json`。id 只能包含字母、数字、`.`、`_`、`-`，最长 120 字符。

```json
{
  "id": "sgs-1.1.0-finish1",
  "title": "sgs 1.1.0 收尾1",
  "promptFile": "sgs-1.1.0-收尾1提示词.md",
  "cwd": "/Users/chenlei/Documents/deepseek-harness/default-workspace",
  "mode": "goal",
  "maxGoalRounds": 256,
  "expectReport": "sgs-offline/docs/1.1.0-收尾1报告.md",
  "createdAt": "2026-12-01T12:00:00+08:00"
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `cwd` | 是 | 绝对路径，必须在 `allowedRoots` 内；新会话的工作目录。如果它正好是某个已注册工作区的目录，会话会挂到该工作区下，否则出现在侧栏「未分组」 |
| `promptFile` / `prompt` | 二选一 | `promptFile` 相对 `cwd`，且不能逃出 `cwd`；`prompt` 是内联文本 |
| `mode` | 否 | `goal`（默认，建目标自动多轮）或 `prompt`（只发一条消息，跑完一轮就结束） |
| `id` | 否 | 如果写了，必须和文件名一致 |
| `title` | 否 | 会话标题（侧栏显示），缺省用 id；只用于新建的会话，续用会话时不改名 |
| `maxGoalRounds` | 否 | 目标轮数上限，缺省用 `defaultMaxGoalRounds`；达到上限后 round-driver 把目标置为 blocked（`round-limit`） |
| `objective` | 否 | 显式指定目标 objective；和提示词不同时，提示词全文会先作为首条消息发出 |
| `agentPreset` | 否 | Agent 预设 id，缺省用 profile 默认（测试中为 `standard`） |
| `model` | 否 | `{ "provider": "dsh-opencode-go", "model": "deepseek-v4.1-flash", "reasoningEffort"?: "..." }`，通过 `sessionController.selectModel` 设置；缺省用 profile 默认模型 |
| `continueFrom` / `sessionId` | 否 | 续用已有会话，二选一：`continueFrom` 写上一轮任务 id（从它的 `outbox/<id>.result.json` 取 `sessionId`），或直接写 `session-xxxx`。不新建会话、不重新挂工作区，**保留会话原标题**（不按本任务 `title` 改名）。旧目标已完成就直接被新目标替换；未完成且没在自动续行（paused / blocked / disarmed）的先 `goals.clear`；仍在自动续行的、上一轮任务还在跑的、会话被别的任务占用的，都记 `error`（`blocker.code=launch-failed`）。status/result 的 token、轮数、最后一条消息只统计本任务开始后的事件（`eventOffset` 记跳过的条数，`reusedSession: true`） |
| `agentTeam` | 否 | 布尔，缺省 `true`：建会话后在根会话上打开「使用智能体团队」（`agentTeams.setEnabled`），DSH 新会话默认是关的；写 `false` 不开。结果写进 status.json 的 `agentTeam`：`true` 已打开、`false` 读回仍关、`"unavailable"` 宿主没有该服务、`"error"` 调用失败（详见 bridge.log），`null` 未处理。插件重启接手任务时也会再打开一次 |
| `expectReport` | 否 | 相对 `cwd` 的报告路径；结束时检查是否存在、是否在任务开始后更新过 |
| `createdAt` | 否 | 排队顺序；缺省按文件修改时间 |

**objective 的处理**：goal-round-driver 每一轮都会把 objective 原样放进续行提示（`<goal_round> Objective: ...`）。
提示词不超过 `objectiveMaxChars` 时直接作为 objective；超过时先把全文作为首条用户消息发出，objective
改成一句「完成 <提示词文件路径> 中的全部任务（完整提示词已作为本会话第一条消息发送）……」，避免每轮都重复整份长提示词。
这时首条消息先跑一轮普通对话，结束后自动进入第 1 个目标轮。

### status.json（插件持续覆盖写）

目标、Agent 状态、token 等有变化时重写（只比较内容，`updatedAt` 变化不算）。下面是运行中的一个例子（字段与实测一致）：

```json
{
  "id": "bridge-g3",
  "title": "桥接测试 三轮追加 g.txt",
  "mode": "goal",
  "state": "running",
  "sessionId": "session-e836c8b5-…",
  "cwd": "/private/tmp/bridge-test",
  "phase": "active",
  "activation": "armed",
  "goalId": "goal-3f831c1c-…",
  "roundsStarted": 2,
  "maxGoalRounds": 6,
  "blocker": null,
  "agentStatus": "running",
  "turnsEnded": 1,
  "lastTurnEnd": { "kind": "completed" },
  "tokens": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
  "lastAssistantPreview": "（最后一条助手消息前 300 字）",
  "note": null,
  "ownerPid": 99666,
  "startedAt": "2026-12-01T15:28:17.296+08:00",
  "updatedAt": "2026-12-01T15:28:40.000+08:00"
}
```

- `state`：`running` / `finished`
- `phase`：目标阶段 `active` / `paused` / `blocked` / `complete`（prompt 模式为 null）
- `activation`：`armed` 表示 round-driver 会自动续下一轮；`disarmed` 时不会自动续（Agent 报错、DSH 重启、用户或模型暂停都会变成 disarmed）
- `agentStatus`：`running` / `idle` / `unloaded`（会话不在内存）
- `note`：插件对当前状态的说明，例如「自动续行已解除（disarmed，… 起），上一轮结束原因 …；可在桌面端恢复目标」

### result.json（结束时写一次）

完整样例见 [samples/goal.result.json](samples/goal.result.json)。

| `outcome` | 何时 |
|---|---|
| `complete` | 目标 phase 变为 complete 且本轮收尾、Agent 空闲；prompt 模式下一轮正常结束（turn/end = completed） |
| `blocked` | 目标被置为 blocked（模型报告阻塞，或达到 maxGoalRounds 被 round-driver 置为 `round-limit`），`blocker` 里有 code / message |
| `cancelled` | Claude 写了 `.cancel`；或目标被清除、替换；或暂停超过 `pausedTimeoutMinutes` |
| `stalled` | 目标 active 但 disarmed、Agent 空闲超过 `stalledTimeoutMinutes`（多见于模型调用报错）；会话被卸载太久；prompt 模式消息一直没开始执行 |
| `error` | 任务文件非法（`invalid-task`）、建会话失败（`launch-failed`）、重启后接手失败（`recover-failed`）、DSH 在建好会话前退出（`interrupted`） |

其余字段：`sessionId`、`goalId`、`phase`、`roundsStarted`、`maxGoalRounds`、`turnsEnded`、`lastTurnEnd`、
`startedAt` / `finishedAt` / `durationSec`、`report`（`path` / `exists` / `mtime` / `updatedSinceStart` / `bytes`）、
`tokens`（会话内所有助手消息 usage 之和）、`lastAssistantMessage`（最后一条有文字的助手消息，截断到 `lastMessageMaxChars`）。

### 取消

写一个 `inbox/<id>.cancel` 文件：

- 运行中的 goal 任务：插件调用 `goals.pause`，round-driver 会中止正在跑的那一轮，然后记为 `cancelled`；
- 运行中的 prompt 任务：中止当前轮；
- 还没开始的任务：直接记为 `cancelled`，不建会话。

### 追加消息

写一个 `inbox/<id>.message.md` 文件（先写到别处再 `mv` 进来，避免读到半截），内容原样作为用户消息发进该任务的会话：
Agent 正在跑时用 `steer` 插进当前这一轮（模型下一步就能看到；DeepSeek 常常整个任务只跑一轮，排队要等几小时），插队被拒（这一轮恰好结束）时退回 `queue`；Agent 空闲时用 `queue` 立即开一轮。status.json 的 `lastMessageMode` 记实际用的方式。

- 发送成功：文件归档为 `archive/<id>.message-<毫秒时间戳>.md`，status.json 的 `messagesSent` 加 1、`lastMessageAt` 更新，bridge.log 记一条 info；
- 任务还在 inbox 排队或会话还没建好：先不处理，等任务开始后再发；
- 任务不存在、已结束、内容为空或超过 20000 字符：归档为 `archive/<id>.message-<时间戳>.rejected.md`，bridge.log 记 warn；
- 发送调用失败：文件留在 inbox，下次轮询重试。

插件不会改目标的 objective，也不会恢复已 disarmed 的目标；追加消息只是一条普通对话。

## Claude 侧怎么用

1. 写提示词 md，在 `inbox/` 写 `<id>.task.json`；
2. 隔一段时间读 `outbox/<id>.status.json` 看进度（`roundsStarted`、`phase`、`activation`、`note`），出现 `<id>.result.json` 就表示结束了；
3. 同一项目的下一轮，task.json 写 `continueFrom`（上一轮任务 id）或 `sessionId`，在同一个会话里接着跑，会话原标题保留不变；跑的途中要补充指令就写 `inbox/<id>.message.md`；
4. 有 result 后按 `outcome` 处理：`complete` 就读报告和截图做审查；`blocked`、`stalled`、`error` 先读 `blocker`、`note`、`lastAssistantMessage`，再决定改提示词重投（换一个新 id），还是请用户介入；
5. 用户可以随时在桌面端打开会话查看、暂停、恢复目标或继续对话；插件会跟着目标状态更新 status。

## 已验证的行为（2026-12-01，`bridge-test` profile，OpenCode Go / deepseek-v4.1-flash）

完整记录见 [测试记录-2026-12-01.md](测试记录-2026-12-01.md)。

- **目标自动多轮**：`goals.create` 之后不用补发消息，round-driver 在 Agent 空闲时自动开第 1 轮，之后一轮接一轮，3 轮后模型把目标标记为 complete，`g.txt` 正好写出 line1–line3，全程 44 秒，Claude 没有介入；
- **status / result**：内容和时序都正确（roundsStarted 1→2→3，result 里 `report.updatedSinceStart: true`，tokens 与最后一条消息都有）；
- **侧栏可见**：新建的会话立刻出现在侧栏「未分组」下，标题就是 task 的 `title`（在测试 profile 的 Web 界面里确认过，它和桌面端共用同一个会话存储）；
- **prompt 模式 + `model` 字段**：3 秒内完成，`selectModel` 生效；
- **取消**：写 `.cancel` 后目标变为 paused，正在跑的轮次被中止（`lastTurnEnd: aborted/user`），outcome 为 `cancelled`；
- **插件热重载**（仅测试 profile）：运行中编辑 `lib/index.js` 触发热重载，新实例从 `running/` 接手任务并正常写出 result；桌面版不会热重载，见「安装」；
- **DSH 进程重启**：第 1 轮运行中杀掉 DSH，重启后插件接手任务，目标是 active+disarmed，于是调用 `goals.resume` 恢复自动续跑，最终 complete（3 轮）；
- **单元测试**：`npm test`（即 `node --test test/host.test.mjs`，假宿主，6 条：配置默认值、objective 规划、校验、goal 多轮 + 追加消息、prompt / 非法任务 / 取消、续用会话不新建且不改名）。

## 之后新增的功能（2026-12-02 ～ 12-07，桌面版实际使用中验证）

| 功能 | 说明 |
|---|---|
| 智能体团队 | task.json `agentTeam`（缺省 `true`），建会话后打开「使用智能体团队」，DeepSeek 可以开子 agent；结果见 status.json `agentTeam` |
| 追加消息 | `inbox/<id>.message.md`；Agent 正在跑时 `steer` 插进当前轮，空闲时 `queue`；见「追加消息」 |
| 续用会话 | `continueFrom` / `sessionId`，各轮在同一个会话里接着跑，token 只算本轮（`eventOffset`） |
| 续用保留标题 | 2026-12-07：续用会话时不再按 task `title` 改名，保留用户原来给会话起的名字；`title` 只用于新建的会话 |
| 并发 | `maxConcurrent` 默认改为 2，可以两个项目的任务同时跑 |

## 限制与注意

- **工具审批**：会话沿用 profile 的权限模式。桌面端如果是「需要审批」，目标轮次会停下来等你在界面里批准，status 里看起来就是 `agentStatus: running` 一直不变。测试时用的是 `DSH_PERMISSION_MODE=danger-full-access`；
- **桌面端侧栏只在测试 profile 的 Web 界面里确认过**：这次没截到桌面端窗口（没有屏幕录制权限）。装进桌面版后，会话由桌面进程自己创建，和你手动新建的会话是同一种；
- **一个根目录同一时间只由一个 DSH 进程处理**（靠 `bridge.lock` 心跳）。桌面版和测试 profile 同时装了插件、又指向同一个根目录时，后启动的那个只等待、不领取任务；
- **重复 id**：outbox 里已经有同 id 的 result、或同 id 任务正在执行时，新任务文件会被归档为 `<id>.duplicate-<时间戳>.task.json`，不执行，outbox 里也不会有记录（只记在 bridge.log 里）。重投请换新 id；
- **objective 不会被插件修改**：模型可以通过 `update_goal` 工具自己改目标，插件只跟踪同一个 goalId；目标被清除或替换时记为 `cancelled`；
- **暂停**：你在桌面端手动暂停目标后，插件会等 `pausedTimeoutMinutes`（默认 120 分钟），期间恢复就继续跟踪；
- **会话日志读取**：DSH 重启后接手时，用 `session.ownEvents()` 补算 token 和最后一条消息。宿主已把这个接口标为 deprecated，以后如果移除，接手后的 token 只会从接手时刻开始累计；
- `.claude-bridge/` 位于默认工作区的 git 仓库里，目前是未跟踪状态；需要的话可以加进 `.gitignore`；
- 第二期（未做）：DSH 界面里的队列面板和按钮、`/api/claude-bridge` 状态接口。

## 结构

| 文件 | 作用 |
|---|---|
| `package.json` | bundle 声明（`dsh.bundle.patch`），仅 Host 半 |
| `cordis.patch.yml` | 向 profile 插入 `claude-bridge` 一行 |
| `lib/index.js` | 插件全部逻辑：轮询、校验、建会话 / 目标、跟踪、回写、接手、锁 |
| `test/host.test.mjs` | `node --test`，假宿主冒烟测试 |
| `samples/` | 实测时的 task / status / result / 日志样例和测试用 patch |
| `locale/{zh,en}.json`、`icon.svg` | Plugins 页面上的标题、描述和图标 |
