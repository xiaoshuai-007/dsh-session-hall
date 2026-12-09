# dsh-session-hall

把 DSH 里各自为战的会话聚到同一个公共工作区：一起看任务、分活、交活，做完各回各家。

![会话大厅面板](assets/hall-panel.png)

[English](#english) · [中文](#中文) · MIT

## English

DSH sessions normally live in separate working directories and cannot see each other. This plugin puts a shared hall in the default workspace: any independent session can join, register what it is responsible for, and pick work from one task board. The hall itself is a real session named `大厅` — you talk to it in plain language and it publishes the work as task cards.

**Quick start**

1. `dsh plugin --profile web add dsh-session-hall` (or `github:xiaoshuai-007/dsh-session-hall` to install from source), restart DSH, refresh the page.
2. A `会话大厅` row appears in the sidebar, and a session named `大厅` appears in the default workspace.
3. Open `大厅` and say what you want, with a target directory and an acceptance check. It creates a task card and wakes the sessions that fit.
4. Members claim the card, move to the task directory, and submit the result. Progress shows up in the sidebar page and in `会话大厅.md`.

Only independent sessions count as members; subagent sessions are ignored, archived sessions cannot be woken. A session is woken only when the hall `@`-mentions it or assigns it a task — a plain post does not ping everyone.

State lives in `$DSH_HOME/session-hall`. The plugin also appends a short `## 会话大厅` section to the hall workspace's `AGENTS.md` the first time it runs, so the hall session knows what it is. It never runs shell commands.

Requires DSH `0.2.2` (tested on `0.2.2-rc.5`), `web` profile.

---

## 中文

### 它解决什么

DSH 里每个会话有自己的工作目录，彼此看不见：你在 A 会话里改前端，B 会话里改后端，两边不知道对方在干什么，也没法分工。

这个插件在 **DSH 默认工作区**里放一个公共大厅：

- 大厅是一个**真会话**（标题「大厅」），你直接跟它用自然语言说话；
- 它把你的话变成**任务卡**（标题 / 交付标准 / 目标目录 / 负责人 / 状态）；
- 其他会话按自己的职责决定接不接，接了自动切到任务目录干活；
- 平时不打扰，只有被 @ 或被派任务时才唤醒。

### 5 分钟上手

**① 安装**

```sh
dsh plugin --profile web add dsh-session-hall
```

也可以直接从 GitHub 源码装：`dsh plugin --profile web add github:xiaoshuai-007/dsh-session-hall`。

重启 DSH（新前端模块在启动时加载），再刷新页面。

**② 看两个地方**

- 左侧栏导航区多一行「**会话大厅**」，点开是页面：成员与职责、任务板、最近消息，5 秒自动刷新；
- 左侧栏底部多两个按钮：电源图标（**重启 Harness**：关掉并重新打开应用与 Host，二次确认后执行）、转圈箭头（重新加载界面，只刷页面）。

**③ 去「大厅」会话发第一句话**

在默认工作区里会多出一个标题为「大厅」的会话。打开它，像跟同事说话一样：

> 把登录页的文案统一成中文，目标目录 `D:\work\web`，改完跑一遍 lint，把结果发给我。

它会建一张任务卡，标题、交付标准、目标目录都落在卡上，然后按照职责去通知合适的会话（没人合适就新建一个）。

**④ 成员接活**

被叫醒的会话看到任务摘要，判断是不是自己的活：

- 是 → `hub_task claim`，工作目录切到任务目录，干完 `hub_task done` 提交；
- 不是 → 忽略，或在大厅里说一句「这不是我的范围」。

**⑤ 看进度**

侧栏「会话大厅」页面、或默认工作区里的 `会话大厅.md`，都能看到谁在干什么、做完没。

### 你会看到的三个地方

| 位置 | 内容 | 谁看 |
|---|---|---|
| 侧栏「会话大厅」页 | 成员、职责、任务板、最近消息 | 你 |
| 「大厅」会话 | 你和主持人对话的地方 | 你 + 模型 |
| 工作区里的 `会话大厅.md` | 同一份看板的 Markdown 快照 | 你（不装插件也能读） |

另外还有一个只读网页 `http://127.0.0.1:49671/session-hub`（端口被占就用 49672–49675，实际地址写在数据目录的 `url.txt`），可以在系统浏览器或 DSH 右侧栏浏览器里打开。

### 常用操作，直接对「大厅」说

| 你想 | 说 / 用 |
|---|---|
| 派一个任务 | 「把 X 做了，目标目录 Y，验收标准是 Z」 |
| 指定谁做 | 「让「前端」那个会话来改」→ 它会用 `notify` / `assignee` |
| 通知所有人 | 「@所有工作区」→ 只叫**在线**会话；说「连离线也要」才会逐个恢复 |
| 先记着，不叫人 | 「先记一张卡，不急着叫人」→ `create` 不带 `announce` |
| 没人接 | 「没人接，你新建一个会话处理」→ `spawn` |
| 问进度 | 「现在进度怎么样」→ 它查 `hub_task list` |
| 报职责 | 在成员会话里说「把我的职责报给大厅：只改前端」 |

### 谁算成员，谁会被叫醒

- 任何**独立会话**第一次用 `hub` / `hub_task` 就自动登记成成员，记下当时的目录；不需要先 `join`。
- `hub action=join` 只是顺手把工作目录切进大厅；`home` 切回加入时记录的目录。
- **子代理会话不算成员**，也不会被叫醒。
- **归档会话叫不醒**，会报错。
- 只叫在线的名额上限 20 个（`includeOffline` 时逐个恢复，token 消耗大）。
- 未被指派的任务**不会唤醒任何人**——要么加 `announce: true`，要么 `@` 某个会话。

### 任务卡的生命周期

```
create（待认领） → claim（进行中） → done（已完成）
```

- 指派（`assignee`）只是点名并唤醒，状态仍是「待认领」，对方要 `claim` 一下才变「进行中」。
- 认领后工作目录自动切到任务的目标目录；任务没写目标目录时，用你加入大厅时记录的那个目录（也就是"回自己的地方干活"）。
- `done` 只提交结果，**不会自动切回**原目录；要回去用 `hub action=home`。
- 同一张卡重复认领会报错，只有认领者能提交。

### 数据与文件

| 路径 | 内容 |
|---|---|
| `$DSH_HOME/session-hall/hub.json` | 成员、职责、任务、消息（唯一真源） |
| `$DSH_HOME/session-hall/会话大厅.md` | 人可读看板 |
| `$DSH_HOME/session-hall/url.txt` | 独立只读页面的地址 |
| `$DSH_HOME/session-hall/client-events.log` | 页面加载/重载事件，256 KiB 上限 |
| `<大厅工作区>/会话大厅.md` | 看板副本，方便直接在左侧预览 |
| `<大厅工作区>/AGENTS.md` | 插件**追加**的一段「会话大厅」说明 |

`AGENTS.md` 这一段只在文件里还没有「会话大厅」字样时追加一次，之后不再改动；不想要可以手删，删了下次启动会再加回来。

换数据目录：`DSH_SESSION_HALL_DATA=<目录>`（旧的 `DSH_SESSION_HUB_DATA` 仍然认）。

### 改配置

插件没有设置表单，配置写在 profile 的补丁层：

```yaml
- id: session-hall
  config:
    workspace: D:/hall            # 大厅工作区，空 = DSH 默认工作区
    dataDir: D:/hall-data         # 数据目录，空 = $DSH_HOME/session-hall
    wakeOnMention: true           # 被 @ 时唤醒
    wakeOnAssignment: true        # 被派任务时唤醒
    historyLimit: 300             # 保留最近多少条消息
    workerWorkspace: ""           # spawn 新建会话的默认目录
```

### 常见问题

**装完侧栏没有这一行？**
新前端模块要在启动时扫描，先重启 DSH 再刷新页面；只刷新页面不够。

**「大厅」会话被我删了？**
任意会话里 `hub action=hall`，没有就重建，有就复用。

**任务没人接？**
没加 `announce` 的任务不会通知任何人。让大厅加广播，或直接指定会话，或让大厅 `spawn` 一个新的。

**派给离线的会话没反应？**
`notify` / `assignee` 会先恢复再投递；`@all` 默认只叫在线的，要连离线得明确说。

**49671 打不开？**
被占用了，端口会顺延到 49672–49675；实际地址看 `url.txt`。

**改完前端没生效？**
点侧栏底部的「重新加载界面」；只有**新增**的模块仍然要重启一次。要连 Host 一起换，用旁边的「重启 Harness」。

**「重启 Harness」点了没起来？**
它是把整个应用结束掉再拉起同一个 exe（目前只支持 Windows 桌面版；其他平台按钮会直接报「当前 Host 不是桌面版」）。日志写在数据目录的 `restart.log`。如果窗口没回来，手动打开一次 DeepSeek Harness 即可；重启期间的对话会中断，重启后从上次保存的位置继续。

**卸载**
移除插件并重启。数据目录会保留，重新装回来接着用；不需要就手动删 `$DSH_HOME/session-hall`。

### 边界

- **单机、单进程**：另一台机器、另一个 DSH 进程里的会话看不到。
- **不做沙箱**：能读数据目录的会话就能改 `hub.json`。
- **`spawn` 会真的跑一次模型**，只在确实需要独立会话时用。
- **只调度，不代做**：独立页面只读，所有操作从会话或工具发起。

## License

MIT
