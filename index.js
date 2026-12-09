/**
 * dsh-session-hall
 *
 * 跨会话大厅：所有独立会话在 DSH 默认工作区里交流、分工；认领任务后自动回到
 * 各自加入大厅时的工作区。大厅状态默认保存在 $DSH_HOME/session-hall（可用
 * 配置 dataDir 或环境变量 DSH_SESSION_HALL_DATA 改到任意位置），
 * 默认工作区里只保留一份人可读的 会话大厅.md。
 *
 * 本插件不导入任何 @deepseek-ai/* 运行时包：工具定义、投递消息和状态都由
 * 公开的 Host 服务与 Node 内置模块完成，因此在任何 profile 安装位置都能加载。
 */
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFile, copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export const name = 'dsh-session-hall'
export const inject = ['agents', 'tools', 'workingDirectory', 'sessionQuery', 'webServer']

/** 大厅协议标记；出现在唤醒消息首行，供模型识别来源。 */
const WAKE_TAG = 'dsh-session-hall'
const HUB_SUBDIR = '.dsh-hub'
const STATE_FILE = 'hub.json'
const TASK_ACTIONS = ['list', 'create', 'claim', 'done', 'spawn']
const ROOM_ACTIONS = ['status', 'join', 'say', 'home', 'hall', 'role', 'workspaces']

/** DSH 数据根目录：DSH_HOME 优先，否则 ~/.dsh。 */
function defaultDshHome() {
  const env = process.env.DSH_HOME
  return env !== undefined && env.trim() !== '' ? env : join(homedir(), '.dsh')
}

/** 大厅数据的默认可移植位置：$DSH_HOME/session-hall。 */
function defaultDataDir() {
  return join(defaultDshHome(), 'session-hall')
}

/** 默认配置；没有 Config schema 时由 apply 合并。 */
const DEFAULTS = {
  workspace: '',
  wakeOnMention: true,
  wakeOnAssignment: true,
  historyLimit: 300,
  workerWorkspace: '',
  /** 大厅数据（hub.json、会话大厅.md）的存放目录；空字符串表示放回默认工作区的 .dsh-hub。 */
  dataDir: process.env.DSH_SESSION_HALL_DATA ?? process.env.DSH_SESSION_HUB_DATA ?? defaultDataDir(),
}

function now() {
  return new Date().toISOString()
}

/** 面板走 Connection 的 `/api` 路由时回的是 Fetch 响应。 */
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function safeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function normalizeLimit(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULTS.historyLimit
  return Math.min(2000, Math.max(20, Math.trunc(n)))
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function samePath(a, b) {
  if (!a || !b) return false
  return resolve(a).toLowerCase() === resolve(b).toLowerCase()
}

function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value.trim().slice(0, 4000)
}

/** 递归冻结一个消息（消息在会话日志里只读）。 */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** 原生工具定义；与 defineTool 的产物结构一致，但不依赖其编译 helper。 */
function toolDefinition(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: {},
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    execute,
  }
}

export function apply(ctx, config) {
  const agents = ctx.agents
  const wd = ctx.workingDirectory
  const query = ctx.sessionQuery
  const raw = isRecord(config) ? config : {}
  const settings = {
    workspace: String(raw.workspace ?? DEFAULTS.workspace).trim(),
    wakeOnMention: raw.wakeOnMention !== false,
    wakeOnAssignment: raw.wakeOnAssignment !== false,
    historyLimit: normalizeLimit(raw.historyLimit),
    workerWorkspace: String(raw.workerWorkspace ?? DEFAULTS.workerWorkspace).trim(),
    dataDir: String(raw.dataDir ?? DEFAULTS.dataDir).trim(),
  }

  /** 大厅状态（派生缓存，磁盘 hub.json 是持久层）。 */
  const state = { seq: 0, taskSeq: 0, members: {}, tasks: {}, messages: [], hallSession: null, hallIntroSent: null }
  /** 本次宿主实例的标识；变化时页面会自己重载，改完插件不用重启 DSH。 */
  const buildId = randomUUID()
  let hubDir = ''
  /** 大厅数据目录；与大厅会话所在的工作区可以分开，方便放到别的磁盘。 */
  let dataDir = ''
  let loaded
  /** 独立端口上的只读大厅页面地址；侧栏浏览器不能访问 DSH 同端口，必须另起端口。 */
  let dashboardUrl = ''
  let dashboardServer
  /** 串行化所有写操作，避免并发工具调用互相覆盖。 */
  let writeChain = Promise.resolve()
  /** 为离线唤醒恢复的 Agent handle，保留到插件卸载。 */
  const resumed = new Map()

  ctx.effect(() => async () => {
    const handles = [...resumed.values()]
    resumed.clear()
    const settled = await Promise.allSettled(handles.map(async (pending) => (await pending).dispose()))
    for (const result of settled) {
      if (result.status === 'rejected') ctx.logger?.warn?.('释放大厅恢复会话失败：' + String(result.reason))
    }
  }, 'dsh-session-hall: resumed agent handles')

  ctx.on('agent/disposed', ({ agent }) => {
    const key = String(agent.id)
    const pending = resumed.get(key)
    if (pending === undefined) return
    pending.then((handle) => {
      if (handle.agent === agent && resumed.get(key) === pending) resumed.delete(key)
    }, () => {})
  })

  function dshHome() {
    return defaultDshHome()
  }

  /** 解析大厅目录：配置 > DSH 默认工作区 > 工作区注册表 > 部署默认目录。 */
  async function resolveHubDir() {
    if (settings.workspace !== '') return resolve(settings.workspace)
    try {
      const payload = await readFile(join(dshHome(), 'storages', 'workspace.json'), 'utf8')
      const data = JSON.parse(payload)
      const id = data?.global?.defaultWorkspaceId
      const workspace = id === undefined ? undefined : data?.tables?.workspaces?.[id]
      if (workspace !== undefined && typeof workspace.path === 'string' && workspace.path.trim() !== '') {
        return resolve(workspace.path)
      }
    } catch {}
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined && typeof registry.list === 'function') {
      try {
        const list = registry.list()
        const preferred = list.find((w) => w.title === 'default-workspace') ?? list[0]
        if (preferred !== undefined && typeof preferred.path === 'string' && preferred.path.trim() !== '') {
          return resolve(preferred.path)
        }
      } catch {}
    }
    const fallback = wd.defaultDirectory
    if (typeof fallback === 'string' && fallback.trim() !== '') return resolve(fallback)
    return dshHome()
  }

  function stateFile() {
    return join(dataDir, STATE_FILE)
  }

  /** 解析数据目录：配置 > 默认工作区的 .dsh-hub。 */
  function resolveDataDir() {
    if (settings.dataDir !== '') return resolve(settings.dataDir)
    return join(hubDir, HUB_SUBDIR)
  }

  /** 从旧的默认工作区 .dsh-hub 迁移数据到新目录（只在新目录还没有数据时）。 */
  async function migrateLegacyData() {
    if (dataDir === join(hubDir, HUB_SUBDIR)) return
    try {
      await readFile(stateFile())
      return
    } catch (error) {
      if (error?.code !== 'ENOENT') return
    }
    try {
      await mkdir(dataDir, { recursive: true })
      await copyFile(join(hubDir, HUB_SUBDIR, STATE_FILE), stateFile())
      try {
        await copyFile(join(hubDir, '会话大厅.md'), join(dataDir, '会话大厅.md'))
      } catch {}
    } catch (error) {
      ctx.logger?.warn?.('迁移大厅数据失败：' + String(error))
    }
  }

  async function persist() {
    if (hubDir === '') return
    const file = stateFile()
    await mkdir(dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    const payload = JSON.stringify({
      version: 1,
      seq: state.seq,
      taskSeq: state.taskSeq,
      members: state.members,
      tasks: state.tasks,
      messages: state.messages,
      hallSession: state.hallSession,
      hallIntroSent: state.hallIntroSent,
    }, null, 2)
    await writeFile(tmp, payload, 'utf8')
    await rename(tmp, file)
    await writeBoard()
  }

  /** 应用自身来源（通常就是 http://127.0.0.1:<端口>），仅在独立端口还没起来时兜底。 */
  function appOrigin() {
    try {
      const server = ctx.get('webServer')
      if (server !== undefined && typeof server.getOrigin === 'function') return server.getOrigin()
    } catch {}
    return ''
  }

  /** 大厅独立页面的地址；独立端口起来之前先退回应用自身地址。 */
  function pageUrl() {
    if (dashboardUrl !== '') return dashboardUrl
    const origin = appOrigin()
    return origin === '' ? '/session-hub' : origin + '/session-hub'
  }

  /** 给「默认工作区」里的 会话大厅.md 生成一份人可读的看板。 */
  function boardMarkdown() {
    const lines = []
    const members = Object.values(state.members)
    lines.push('# 会话大厅', '')
    lines.push('- 实时页面：[' + pageUrl() + '](' + pageUrl() + ')')
    lines.push('- 说明：这个页面用独立端口，系统浏览器和 DSH 右侧栏浏览器都能打开')
    lines.push('- 更新时间：' + now())
    lines.push('- 大厅目录：`' + hubDir + '`')
    lines.push('- 存储目录：`' + dataDir + '`（大厅状态数据放在这里，可以换磁盘）')
    lines.push('')
    lines.push('## 成员（' + members.length + '）', '')
    if (members.length === 0) {
      lines.push('还没有成员。对任意会话说「进大厅」。')
    } else {
      lines.push('| 会话 | 职责 | 工作区 | 状态 |')
      lines.push('| --- | --- | --- | --- |')
      for (const member of members) {
        const workspace = (member.workspace || '').replace(/\|/g, '\\|')
        const responsibility = (member.responsibility || '').replace(/\|/g, '\\|')
        lines.push('| ' + member.title.replace(/\|/g, '\\|') + ' | ' + responsibility + ' | `' + workspace + '` | '
          + (agents.get(member.id) !== undefined ? '在线' : '离线') + ' |')
      }
    }
    lines.push('', '## 任务', '')
    const groups = [['open', '待认领'], ['claimed', '进行中'], ['done', '已完成']]
    let anyTask = false
    for (const [status, label] of groups) {
      const rows = Object.values(state.tasks).filter((task) => task.status === status)
      if (rows.length === 0) continue
      anyTask = true
      lines.push('### ' + label + '（' + rows.length + '）', '')
      for (const task of rows) {
        const who = task.assignee !== null ? ' · 指派：' + task.assignee : task.claimedBy !== null ? ' · 认领：' + task.claimedBy : ''
        lines.push('- **' + task.id + '** ' + task.title + who
          + (task.workspace !== null ? ' · 目标：`' + task.workspace + '`' : ''))
        if (task.detail) lines.push('  - ' + task.detail.replace(/\n/g, ' '))
        if (task.result) lines.push('  - 结果：' + task.result.replace(/\n/g, ' '))
      }
      lines.push('')
    }
    if (!anyTask) lines.push('任务板是空的。', '')
    lines.push('## 最近消息（' + state.messages.length + '）', '')
    if (state.messages.length === 0) {
      lines.push('还没有消息。对会话说「在大厅说：…」。')
    } else {
      for (const message of state.messages.slice(-30).reverse()) {
        lines.push('- `' + message.at + '` **' + message.fromTitle + '**：' + message.text.replace(/\n/g, ' '))
      }
    }
    lines.push('')
    return lines.join('\n')
  }

  async function writeBoard() {
    if (hubDir === '') return
    const text = boardMarkdown()
    const targets = dataDir !== '' && dataDir !== hubDir
      ? [join(hubDir, '会话大厅.md'), join(dataDir, '会话大厅.md')]
      : [join(hubDir, '会话大厅.md')]
    for (const file of targets) {
      try {
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, text, 'utf8')
      } catch (error) {
        ctx.logger?.warn?.('写入 会话大厅.md 失败：' + String(error))
      }
    }
  }

  function ensureLoaded() {
    if (loaded === undefined) {
      loaded = (async () => {
        hubDir = await resolveHubDir()
        dataDir = resolveDataDir()
        await migrateLegacyData()
        let exists = true
        try {
          const payload = await readFile(stateFile(), 'utf8')
          const parsed = JSON.parse(payload)
          if (isRecord(parsed)) {
            state.seq = safeInt(parsed.seq)
            state.taskSeq = safeInt(parsed.taskSeq)
            state.members = isRecord(parsed.members) ? parsed.members : {}
            state.tasks = isRecord(parsed.tasks) ? parsed.tasks : {}
            state.messages = Array.isArray(parsed.messages) ? parsed.messages : []
            state.hallSession = typeof parsed.hallSession === 'string' ? parsed.hallSession : null
            state.hallIntroSent = typeof parsed.hallIntroSent === 'string' ? parsed.hallIntroSent : null
          }
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          exists = false
        }
        if (!exists) await persist()
        else await writeBoard()
      })().catch((error) => {
        loaded = undefined
        throw error
      })
    }
    return loaded
  }

  function withLock(task) {
    const run = writeChain.then(task)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  function memberId(agent) {
    return String(agent.id)
  }

  function titleOf(agent) {
    try {
      const service = ctx.get('sessionTitle')
      const snapshot = service?.get?.(agent.session)
      if (snapshot !== undefined && typeof snapshot.title === 'string' && snapshot.title.trim() !== '') {
        return snapshot.title.trim()
      }
    } catch {}
    const id = String(agent.id)
    return '会话 ' + id.replace(/^session-/, '').slice(0, 8)
  }

  function safeCwd(agent) {
    try {
      return wd.get(agent.session)
    } catch {
      const cwd = agent.session?.header?.cwd
      return typeof cwd === 'string' ? cwd : ''
    }
  }

  function ensureMember(agent) {
    const id = memberId(agent)
    const existing = state.members[id]
    if (existing !== undefined) {
      existing.title = titleOf(agent) || existing.title
      if (typeof existing.responsibility !== 'string') existing.responsibility = ''
      existing.lastSeen = now()
      return existing
    }
    const member = {
      id,
      title: titleOf(agent),
      workspace: safeCwd(agent),
      responsibility: '',
      joinedAt: now(),
      lastSeen: now(),
    }
    state.members[id] = member
    return member
  }

  function caller(exec) {
    const agent = exec?.agent
    if (agent === undefined) throw new Error('大厅工具需要在会话里调用')
    if (agent.session?.header?.origin === 'subagent') {
      throw new Error('子代理会话不能使用大厅；请改用独立会话')
    }
    return agent
  }

  function archivedIds() {
    const registry = ctx.get('workspaceRegistry')
    const ids = registry?.archivedSessionIds
    return new Set(Array.isArray(ids) ? ids.map(String) : [])
  }

  async function listPeerSessions() {
    const archived = archivedIds()
    const records = await query.listSessions()
    const rows = []
    for (const record of records) {
      const header = record.header
      const id = String(header.id)
      if (archived.has(id)) continue
      if (header.origin === 'subagent') continue
      rows.push({ id, title: '', cwd: header.cwd ?? '' })
    }
    try {
      const snapshots = await query.readTitleSnapshots(rows.map((row) => row.id))
      const titles = new Map()
      for (const snapshot of snapshots) {
        if (snapshot.status === 'fulfilled'
          && snapshot.value !== undefined
          && typeof snapshot.value.title?.title === 'string') {
          titles.set(String(snapshot.sessionId), snapshot.value.title.title)
        }
      }
      for (const row of rows) row.title = titles.get(row.id) ?? ''
    } catch {}
    for (const row of rows) if (row.title === '') row.title = '会话 ' + row.id.replace(/^session-/, '').slice(0, 8)
    return rows
  }

  /** 把「会话 ID / 标题」解析为可投递的目标；歧义或找不到都报错。 */
  async function resolveTargets(agent, refs) {
    const self = memberId(agent)
    const found = new Map()
    const live = new Map(agents.list().map((item) => [String(item.id), item]))
    let peers
    for (const rawRef of refs) {
      const ref = typeof rawRef === 'string' ? rawRef.trim() : ''
      if (ref === '') continue
      if (ref === self) throw new Error('不能 @ 自己')
      const matches = new Map()
      const member = state.members[ref]
      if (member !== undefined) matches.set(member.id, member.title)
      const direct = live.get(ref)
      if (direct !== undefined) matches.set(ref, titleOf(direct))
      for (const item of Object.values(state.members)) {
        if (item.title === ref) matches.set(item.id, item.title)
      }
      if (matches.size === 0) {
        if (peers === undefined) peers = await listPeerSessions()
        for (const peer of peers) {
          if (peer.id === ref || peer.title === ref) matches.set(peer.id, peer.title)
        }
      }
      if (matches.size === 0) throw new Error('找不到要 @ 的会话：' + ref)
      if (matches.has(self)) throw new Error('不能 @ 自己')
      if (matches.size > 1) {
        throw new Error('「' + ref + '」匹配到多个会话（' + [...matches.keys()].join(', ') + '），请改用会话 ID')
      }
      const [id, title] = [...matches.entries()][0]
      found.set(id, { id, title })
    }
    return [...found.values()]
  }

  /** 所有在线独立会话（不含自己、子代理、归档会话），用于 @全部。 */
  async function onlinePeerTargets(excludeId) {
    const archived = archivedIds()
    const targets = []
    for (const agent of agents.list()) {
      const id = String(agent.id)
      if (id === excludeId || archived.has(id)) continue
      if (agent.session?.header?.origin === 'subagent') continue
      targets.push({ id, title: titleOf(agent) })
      if (targets.length >= 20) break
    }
    return targets
  }

  /**
   * @全部的目标：默认只取在线会话；includeOffline 时连离线会话一起。
   * 离线会通过 resume 恢复后投递，因此上限 20 个，避免一次叫醒太多会话。
   */
  async function allPeerTargets(excludeId, includeOffline) {
    if (!includeOffline) return onlinePeerTargets(excludeId)
    const peers = await listPeerSessions()
    const targets = []
    for (const peer of peers) {
      if (peer.id === excludeId) continue
      targets.push({ id: peer.id, title: peer.title })
      if (targets.length >= 20) break
    }
    return targets
  }

  function isBroadcastRef(value) {
    return /^(all|@all|所有人|全体|全部|所有工作区)$/i.test(String(value).trim())
  }

  function appendMessage(member, text, mentions, taskId) {
    state.seq += 1
    const message = {
      seq: state.seq,
      id: 'm-' + state.seq,
      at: now(),
      from: member.id,
      fromTitle: member.title,
      text: text.slice(0, 4000),
      mentions,
      taskId: taskId ?? null,
    }
    state.messages.push(message)
    if (state.messages.length > settings.historyLimit) {
      state.messages.splice(0, state.messages.length - settings.historyLimit)
    }
    return message
  }

  function taskView(task) {
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      assignee: task.assignee ?? null,
      claimedBy: task.claimedBy ?? null,
      workspace: task.workspace ?? null,
      createdBy: task.createdBy,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      detail: task.detail ?? '',
      result: task.result ?? null,
    }
  }

  /** 任务摘要：status 用，避免把完整交付说明一次性带进来。 */
  function taskSummary(task) {
    return {
      id: task.id,
      title: task.title,
      status: task.status,
      assignee: task.assignee ?? null,
      claimedBy: task.claimedBy ?? null,
      workspace: task.workspace ?? null,
      detail: typeof task.detail === 'string' ? task.detail.slice(0, 300) : '',
    }
  }

  function snapshot(agent, args) {
    const me = state.members[memberId(agent)]
    const since = Number.isSafeInteger(args.since) ? args.since : 0
    const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 100) : 20
    const total = state.messages.length
    let messages = state.messages
    if (since > 0) messages = messages.filter((message) => message.seq > since)
    const available = messages.length
    messages = messages.slice(-limit)
    return {
      hub: hubDir,
      hubData: dataDir,
      seq: state.seq,
      messageTotal: total,
      hasMore: available > messages.length,
      nextSince: state.seq,
      me: me === undefined ? null : { id: me.id, title: me.title, workspace: me.workspace },
      members: Object.values(state.members).map((member) => ({
        id: member.id,
        title: member.title,
        workspace: member.workspace,
        responsibility: member.responsibility ?? '',
        online: agents.get(member.id) !== undefined,
      })),
      tasks: Object.values(state.tasks).map(taskSummary),
      messages,
    }
  }

  /** 给可视化页面用的全局快照（无调用者身份）。 */
  async function publicSnapshot() {
    await ensureLoaded()
    await writeChain
    return {
      hub: hubDir,
      hubData: dataDir,
      buildId,
      updatedAt: now(),
      messageTotal: state.messages.length,
      members: Object.values(state.members).map((member) => ({
        id: member.id,
        title: member.title,
        workspace: member.workspace,
        responsibility: member.responsibility ?? '',
        online: agents.get(member.id) !== undefined,
      })),
      tasks: Object.values(state.tasks).map(taskView),
      messages: state.messages.slice(-100),
    }
  }

  async function readLogicalSession(id) {
    try {
      if (typeof query.observeSession === 'function') {
        const observation = await query.observeSession(id, { projectionMode: 'none' })
        try {
          const events = Array.isArray(observation.events) ? observation.events.slice() : observation.events
          return { session: observation.header, inheritedEventCount: observation.inheritedEventCount, events }
        } finally {
          observation[Symbol.dispose]?.()
        }
      }
      return await query.readSession(id)
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return undefined
      throw error
    }
  }

  async function resumeSession(id, inspected) {
    const key = String(id)
    let pending = resumed.get(key)
    if (pending === undefined) {
      let presetId = inspected.session.agentPreset
      for (const event of inspected.events ?? []) {
        if (event?.type === 'agent-preset/selected') presetId = event.data.agentPreset
      }
      const presets = ctx.get('agentPresets')
      const defaultModel = ctx.get('agentDefaultModel')
      const selection = defaultModel !== undefined
        ? defaultModel.currentSelection()
        : { provider: '', model: '' }
      pending = agents.resume({
        resumeSessionId: id,
        agentOptions: { provider: selection.provider ?? '', model: selection.model ?? '' },
        ...(presets !== undefined && presetId !== undefined
          ? { setup: async (agentCtx) => { await presets.mount(agentCtx, presetId) } }
          : {}),
      })
      resumed.set(key, pending)
      pending.catch(() => {
        if (resumed.get(key) === pending) resumed.delete(key)
      })
    }
    return pending
  }

  function relayMessage(from, toId, text) {
    const source = {
      kind: name,
      form: 'relay',
      protocolVersion: 1,
      senderSessionId: String(from.id),
      targetSessionId: String(toId),
      senderTitle: titleOf(from),
    }
    const header = JSON.stringify({ hub: hubDir, senderSessionId: source.senderSessionId })
    const body = text.replace(/(dsh-session-hub|dsh-session-hall)/g, '')
    return deepFreeze({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: '<' + WAKE_TAG + '>' + header + '</' + WAKE_TAG + '>\n\n' + body }],
      source,
    })
  }

  async function deliver(from, toId, text) {
    if (archivedIds().has(String(toId))) throw new Error('目标会话已归档，无法唤醒')
    const message = relayMessage(from, toId, text)
    const target = agents.get(toId)
    if (target !== undefined) {
      target.followup(message)
      return target.status
    }
    const inspected = await readLogicalSession(toId)
    if (inspected === undefined) throw new Error('目标会话不存在或不可读')
    if (inspected.session?.origin === 'subagent') throw new Error('目标是子代理会话')
    const handle = await resumeSession(toId, inspected)
    handle.agent.followup(message)
    return handle.agent.status
  }

  async function wakeAll(from, targets, body) {
    const results = []
    for (const target of targets) {
      try {
        const status = await deliver(from, target.id, body(target))
        results.push({ id: target.id, ok: true, status })
      } catch (error) {
        results.push({ id: target.id, ok: false, error: String(error?.message ?? error) })
      }
    }
    return results
  }

  function mentionBody(fromTitle, message) {
    return '[会话大厅] ' + fromTitle + ' 在大厅 @ 了你：\n' + message.text +
      '\n\n（大厅在 ' + hubDir + '。用 hub 工具 action=status 查看成员、任务和完整消息；用 hub_task action=claim 认领任务。）'
  }

  function assignmentBody(fromTitle, task) {
    return '[会话大厅] ' + fromTitle + ' 给你派了任务 ' + task.id + '：' + task.title +
      (task.detail ? '\n详情：' + task.detail : '') +
      '\n\n（用 hub_task action=claim, task_id=' + task.id + ' 认领；认领后会自动切到你自己的工作区。）'
  }

  function announceBody(fromTitle, task) {
    return '[会话大厅] ' + fromTitle + ' 在大厅发布了一个新任务 ' + task.id + '：' + task.title +
      (task.detail ? '\n详情：' + task.detail : '') +
      (task.workspace !== null ? '\n目标工作区：' + task.workspace : '') +
      '\n\n（如果这是你或你所在工作区职责范围内的工作，请用 hub_task action=claim, task_id=' + task.id
      + ' 认领；不是就忽略。先到先得。）'
  }

  function spawnBody(fromTitle, task) {
    return '[会话大厅] ' + fromTitle + ' 让你接手任务 ' + task.id + '：' + task.title +
      (task.detail ? '\n详情：' + task.detail : '') +
      (task.workspace !== null ? '\n目标工作区：' + task.workspace : '') +
      '\n\n（完成后用 hub_task action=done, task_id=' + task.id + ', result=<交付说明> 提交。）'
  }

  async function actionStatus(agent, args) {
    await ensureLoaded()
    return withLock(async () => {
      ensureMember(agent)
      await persist()
      return snapshot(agent, args)
    })
  }

  /** 记录一个会话的职责；大厅也可以替成员记录。 */
  async function actionRole(agent, args) {
    await ensureLoaded()
    return withLock(async () => {
      const text = cleanText(args.text)
      if (text === '') throw new Error('职责说明不能为空')
      let targetId = memberId(agent)
      const target = typeof args.target === 'string' ? args.target.trim() : ''
      if (target !== '' && target !== targetId && target !== titleOf(agent)) {
        const targets = await resolveTargets(agent, [target])
        if (targets.length !== 1) throw new Error('请指定一个会话')
        targetId = targets[0].id
      }
      const member = state.members[targetId]
      if (member === undefined) throw new Error('目标还不是大厅成员：先让它用一次 hub（例如 hub status）再记录职责')
      member.responsibility = text
      member.lastSeen = now()
      await persist()
      return { id: member.id, title: member.title, responsibility: member.responsibility }
    })
  }

  /** 把会话挂到它的工作区，这样侧栏能看见（新建会话不会自动挂载）。 */
  async function attachToWorkspace(sessionId, dir) {
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry === undefined || typeof registry.resolveByPath !== 'function') return
      const workspace = await registry.resolveByPath(dir)
      if (workspace !== undefined && typeof workspace.attachSession === 'function') {
        await workspace.attachSession(sessionId)
      }
    } catch {}
  }

  /** 恢复一个持久化但没有加载的会话。 */
  async function resumeHall(existingId) {
    const presets = ctx.get('agentPresets')
    const defaultModel = ctx.get('agentDefaultModel')
    const selection = defaultModel !== undefined
      ? defaultModel.currentSelection()
      : { provider: '', model: '' }
    const inspected = await readLogicalSession(existingId)
    if (inspected === undefined) return undefined
    let presetId = inspected.session.agentPreset
    for (const event of inspected.events ?? []) {
      if (event?.type === 'agent-preset/selected') presetId = event.data.agentPreset
    }
    return agents.resume({
      resumeSessionId: existingId,
      agentOptions: { provider: selection.provider ?? '', model: selection.model ?? '' },
      ...(presets !== undefined
        ? { setup: async (agentCtx) => { await presets.mount(agentCtx, presetId) } }
        : {}),
    })
  }

  /** 确保默认工作区里有一个名为「大厅」的会话；没有就创建。 */
  async function ensureHall(agent) {
    await ensureLoaded()
    return withLock(async () => {
      const fromId = agent === undefined ? '' : memberId(agent)
      const existingId = state.hallSession
      if (typeof existingId === 'string' && existingId !== '') {
        await attachToWorkspace(existingId, hubDir)
        const live = agents.get(existingId)
        if (live !== undefined) {
          if (state.hallIntroSent !== existingId) {
            try {
              live.inject(hallIntroMessage(fromId))
              state.hallIntroSent = existingId
              await persist()
            } catch {}
          }
          return {
            sessionId: existingId,
            title: titleOf(live),
            workspace: safeCwd(live),
            live: true,
            created: false,
          }
        }
        const inspected = await readLogicalSession(existingId)
        if (inspected !== undefined) {
          try {
            const handle = await resumeHall(existingId)
            if (handle !== undefined) {
              await attachToWorkspace(existingId, hubDir)
              if (state.hallIntroSent !== existingId) {
                try {
                  handle.agent.inject(hallIntroMessage(fromId))
                  state.hallIntroSent = existingId
                  await persist()
                } catch {}
              }
              return {
                sessionId: existingId,
                title: titleOf(handle.agent),
                workspace: safeCwd(handle.agent),
                live: true,
                created: false,
              }
            }
          } catch (error) {
            ctx.logger?.warn?.('恢复大厅会话失败：' + String(error))
          }
          return {
            sessionId: existingId,
            title: '大厅',
            workspace: inspected.session.cwd ?? hubDir,
            live: false,
            created: false,
          }
        }
      }
      // 先写职责文件，再建会话，保证新会话启动时能读到。
      await writeHallInstructions()
      const presets = ctx.get('agentPresets')
      const defaultModel = ctx.get('agentDefaultModel')
      const selection = defaultModel !== undefined
        ? defaultModel.currentSelection()
        : { provider: '', model: '' }
      const handle = await agents.create({
        sessionId: 'session-' + randomUUID(),
        meta: { cwd: hubDir },
        agentOptions: { provider: selection.provider ?? '', model: selection.model ?? '' },
        ...(presets !== undefined
          ? { setup: async (agentCtx) => { await presets.mount(agentCtx) } }
          : {}),
      })
      const sessionId = String(handle.agent.id)
      state.hallSession = sessionId
      await attachToWorkspace(sessionId, hubDir)
      state.members[sessionId] = {
        id: sessionId,
        title: '大厅',
        workspace: hubDir,
        joinedAt: now(),
        lastSeen: now(),
      }
      try {
        handle.agent.inject(hallIntroMessage(fromId))
        state.hallIntroSent = sessionId
      } catch {}
      await persist()
      try {
        const titleService = ctx.get('sessionTitle')
        if (titleService !== undefined && typeof titleService.rename === 'function') {
          titleService.rename(handle.agent.session, '大厅')
        }
      } catch {}
      return { sessionId, title: '大厅', workspace: hubDir, live: true, created: true }
    })
  }

  /** 大厅会话的第一条收件箱说明：让它在用户发话前就知道自己的职责。 */
  function hallIntroMessage(fromId) {
    const text = [
      '[会话大厅] 你是「大厅」会话的主持人。',
      '用户会在这里发布任务，由你负责：',
      '1. 用 hub_task create 建卡（标题 + 交付标准）；要通知大家就加 announce: true。',
      '2. 用 hub_task list 跟踪认领；用 hub say 可以 @ 相关会话。',
      '3. 没人接、或用户说“没人接”，用 hub_task spawn task_id=<ID> workspace=<目标目录> 新建一个会话来接手；目标目录不明时先问用户。',
      '4. 你只负责发布、通知、跟踪和升级，不替别人执行被认领的任务。',
    ].join('\n')
    return deepFreeze({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: '<' + WAKE_TAG + '>{"role":"hall"}</' + WAKE_TAG + '>\n\n' + text }],
      source: {
        kind: name,
        form: 'relay',
        protocolVersion: 1,
        senderSessionId: fromId,
        senderTitle: '大厅',
      },
    })
  }

  /** 把大厅会话的职责写进默认工作区的 AGENTS.md，供「大厅」会话读取。 */
  async function writeHallInstructions() {
    if (hubDir === '') return
    const file = join(hubDir, 'AGENTS.md')
    const section = [
      '## 会话大厅（本工作区）',
      '',
      '这个工作区是 DSH 的会话大厅。用户会在「大厅」会话里发布任务和分工。',
      '',
      '- 用户发布任务时，用 `hub_task create` 建卡（标题 + 交付标准），并尽量把目标目录写进 `workspace`。',
      '- 用户点名找谁（工作区/会话标题）时，把名字放进 `notify: ["标题", ...]`，只通知这些会话；离线成员也会被恢复。',
      '- 成员报职责时，用 `hub action=role target=<会话标题> text=<职责>` 记录；用户问“谁负责什么”时先 `hub status` 看职责。',
      '- 发布任务前先按职责匹配：把匹配的会话放进 `notify`；一个都不匹配时，再用 `spawn` 新建会话。',
      '- 用户说“@所有工作区/通知大家”时，`hub_task create` 加 `announce: true`，或用 `hub say mentions: ["all"]` 通知所有**在线**会话；用户明确说“连离线也要”时再加 `includeOffline: true`（最多 20 个会话，消耗大）。离线会话默认只看到大厅留言，不会被强行唤醒。',
      '- 用 `hub_task list` 跟踪认领与提交；用 `hub say` 可以 @ 相关会话。',
      '- 没人接、或用户说“没人接”，用 `hub_task spawn task_id=<ID> workspace=<目标目录>` 新建一个会话来接手；目标目录不明时先问用户。',
      '- 会话提交后核对结果；需要时用 `hub say` 通知发布者。',
      '- 不要替别人执行被认领的任务；大厅只负责发布、通知、跟踪和升级。',
      '',
    ].join('\n')
    try {
      const existing = await readFile(file, 'utf8')
      if (existing.includes('会话大厅')) return
      await writeFile(file, existing.trimEnd() + '\n\n' + section, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        await writeFile(file, '# 默认工作区\n\n' + section, 'utf8')
      }
    }
  }

  async function actionJoin(agent, args) {
    await ensureLoaded()
    return withLock(async () => {
      const me = ensureMember(agent)
      const current = safeCwd(agent)
      if (hubDir !== '' && !samePath(current, hubDir)) {
        // 每次 join 都以「进入大厅前的工作目录」作为这个会话的工作区，
        // 这样会话换过项目后再进大厅，home 能回到最新的位置。
        me.workspace = current
        await wd.set(agent, hubDir)
      }
      await persist()
      return { joined: true, workspace: safeCwd(agent), ...snapshot(agent, args) }
    })
  }

  async function actionHome(agent) {
    await ensureLoaded()
    return withLock(async () => {
      const me = state.members[memberId(agent)]
      if (me === undefined || me.workspace === '') {
        throw new Error('还没有记录你的工作区：先用 hub action=join 进入大厅')
      }
      const dir = await wd.set(agent, me.workspace)
      await persist()
      return { workspace: dir, note: '已切回你加入大厅时的工作区。' }
    })
  }

  async function actionSay(agent, args) {
    await ensureLoaded()
    let message
    let targets = []
    let broadcast = false
    await withLock(async () => {
      const me = ensureMember(agent)
      const text = cleanText(args.text)
      if (text === '') throw new Error('大厅消息正文不能为空')
      const refs = args.mentions ?? []
      broadcast = refs.some((ref) => isBroadcastRef(ref))
      targets = broadcast
        ? await allPeerTargets(memberId(agent), args.includeOffline === true)
        : await resolveTargets(agent, refs)
      message = appendMessage(me, text, broadcast ? ['all'] : targets.map((target) => target.id), null)
      await persist()
    })
    const wake = settings.wakeOnMention && targets.length > 0
      ? await wakeAll(agent, targets, () => mentionBody(message.fromTitle, message))
      : []
    return {
      messageId: message.id,
      seq: message.seq,
      mentioned: broadcast ? ['all'] : targets.map((target) => target.id),
      broadcast,
      woke: targets.length,
      wake,
      ...(broadcast ? {
        note: (targets.length === 0
          ? '@所有工作区：现在没有其他在线会话；消息已留在大厅，离线会话下次打开能看到。'
          : '@所有工作区：已通知 ' + targets.length + ' 个会话'
            + (args.includeOffline === true ? '（含离线，已恢复）' : '（仅在线）')
            + '；离线会话的消息也会留在大厅。'),
      } : {}),
    }
  }

  async function runRoom(agent, args) {
    switch (args.action) {
      case 'join': return actionJoin(agent, args)
      case 'home': return actionHome(agent)
      case 'say': return actionSay(agent, args)
      case 'hall': return ensureHall(agent)
      case 'role': return actionRole(agent, args)
      case 'workspaces': {
        const registry = ctx.get('workspaceRegistry')
        if (registry === undefined) return { workspaces: [], note: '没有 workspaceRegistry' }
        return {
          hallSession: state.hallSession,
          workspaces: registry.list().map((workspace) => ({
            id: String(workspace.id),
            title: workspace.title,
            path: workspace.path,
            sessionIds: workspace.sessionIds.map(String),
          })),
        }
      }
      case 'status': return actionStatus(agent, args)
      default: throw new Error('未知 action：' + args.action + '；可用：' + ROOM_ACTIONS.join(' / '))
    }
  }

  async function runTask(agent, args) {
    await ensureLoaded()
    switch (args.action) {
      case 'create': {
        let task
        let assignee = null
        let notifyTargets = []
        await withLock(async () => {
          const me = ensureMember(agent)
          const title = cleanText(args.title)
          if (title === '') throw new Error('任务标题不能为空')
          const detail = cleanText(args.detail)
          let workspace = null
          if (typeof args.workspace === 'string' && args.workspace.trim() !== '') {
            workspace = resolve(args.workspace.trim())
            try {
              const info = await stat(workspace)
              if (!info.isDirectory()) throw new Error('not a directory')
            } catch {
              throw new Error('任务目标工作区不存在或不是目录：' + workspace)
            }
          }
          if (typeof args.assignee === 'string' && args.assignee.trim() !== '') {
            assignee = (await resolveTargets(agent, [args.assignee]))[0] ?? null
          }
          if (assignee === null && Array.isArray(args.notify) && args.notify.length > 0) {
            notifyTargets = await resolveTargets(agent, args.notify)
          }
          state.taskSeq += 1
          task = {
            id: 't-' + state.taskSeq,
            title,
            detail,
            status: 'open',
            assignee: assignee?.id ?? null,
            claimedBy: null,
            claimedAt: null,
            workspace,
            createdBy: me.id,
            createdAt: now(),
            updatedAt: now(),
            result: null,
            doneAt: null,
          }
          state.tasks[task.id] = task
          await persist()
        })
        const wake = settings.wakeOnAssignment && assignee !== null
          ? await wakeAll(agent, [assignee], () => assignmentBody(titleOf(agent), task))
          : []
        let announce = []
        let notify = []
        if (assignee === null && notifyTargets.length > 0) {
          notify = await wakeAll(agent, notifyTargets, () => announceBody(titleOf(agent), task))
        } else if (assignee === null && args.announce === true) {
          const online = await allPeerTargets(memberId(agent), args.includeOffline === true)
          if (online.length > 0) {
            announce = await wakeAll(agent, online, () => announceBody(titleOf(agent), task))
          }
        }
        return {
          task: taskView(task),
          wake,
          announce,
          notify,
          note: assignee === null
            ? (notify.length > 0 || announce.length > 0
              ? '任务已建，并通知了相关会话来抢单。'
              : '任务已建，但没有通知任何人；可以 notify 指定会话，或用 hub_task spawn 新建一个会话接手。')
            : '任务已建并唤醒了指派对象；对方认领后会自动回到自己的工作区。',
        }
      }
      case 'spawn': {
        let task
        let session
        let target = ''
        let title = ''
        await withLock(async () => {
          const me = ensureMember(agent)
          const id = cleanText(args.task_id)
          if (id === '') throw new Error('task_id 不能为空')
          task = state.tasks[id]
          if (task === undefined) throw new Error('任务不存在：' + id)
          if (task.status !== 'open') throw new Error('只有待认领的任务可以新建会话来接手')
          target = (typeof args.workspace === 'string' && args.workspace.trim() !== '')
            ? resolve(args.workspace.trim())
            : (task.workspace !== null
              ? task.workspace
              : (settings.workerWorkspace === '' ? '' : resolve(settings.workerWorkspace)))
          if (target === '') {
            throw new Error('需要目标工作区：给任务加 workspace，或在 spawn 时传 workspace')
          }
          try {
            const info = await stat(target)
            if (!info.isDirectory()) throw new Error('not a directory')
          } catch {
            throw new Error('目标工作区不存在或不是目录：' + target)
          }
          if (typeof agents.create !== 'function') throw new Error('当前 Host 不支持新建会话')
          const presets = ctx.get('agentPresets')
          const defaultModel = ctx.get('agentDefaultModel')
          const selection = defaultModel !== undefined
            ? defaultModel.currentSelection()
            : { provider: '', model: '' }
          const handle = await agents.create({
            sessionId: 'session-' + randomUUID(),
            meta: { cwd: target },
            agentOptions: { provider: selection.provider ?? '', model: selection.model ?? '' },
            ...(presets !== undefined
              ? { setup: async (agentCtx) => { await presets.mount(agentCtx) } }
              : {}),
          })
          session = handle.agent
          const sessionId = String(session.id)
          await attachToWorkspace(sessionId, target)
          title = '任务 ' + task.id + ' · ' + task.title
          task.status = 'claimed'
          task.claimedBy = sessionId
          task.assignee = sessionId
          task.workspace = target
          task.claimedAt = now()
          task.updatedAt = now()
          state.members[sessionId] = {
            id: sessionId,
            title,
            workspace: target,
            joinedAt: now(),
            lastSeen: now(),
          }
          await persist()
        })
        try {
          const titleService = ctx.get('sessionTitle')
          if (titleService !== undefined && typeof titleService.rename === 'function') {
            titleService.rename(session.session, title)
          }
        } catch {}
        let wakeStatus = ''
        let wakeError = ''
        try {
          wakeStatus = await deliver(agent, String(session.id), spawnBody(titleOf(agent), task))
        } catch (error) {
          wakeError = String(error?.message ?? error)
        }
        return {
          task: taskView(task),
          session: {
            id: String(session.id),
            title,
            workspace: target,
            status: wakeStatus,
            ...(wakeError === '' ? {} : { wakeError }),
          },
          note: wakeError === ''
            ? '已新建会话并把任务交给它；它完成后会在任务板提交结果。'
            : '会话已建好并认领了任务，但唤醒失败：' + wakeError,
        }
      }
      case 'claim': {
        let task
        await withLock(async () => {
          const me = ensureMember(agent)
          const id = cleanText(args.task_id)
          if (id === '') throw new Error('task_id 不能为空')
          task = state.tasks[id]
          if (task === undefined) throw new Error('任务不存在：' + id)
          if (task.status === 'done') throw new Error('任务已完成')
          if (task.status === 'claimed' && task.claimedBy !== me.id) {
            const owner = state.members[task.claimedBy]
            throw new Error('任务已被 ' + (owner?.title ?? task.claimedBy) + ' 认领')
          }
          if (task.assignee !== null && task.assignee !== me.id) {
            const assigned = state.members[task.assignee]
            throw new Error('任务已指派给 ' + (assigned?.title ?? task.assignee) + '，不能认领')
          }
          const target = task.workspace ?? me.workspace
          if (target !== '') await wd.set(agent, target)
          task.status = 'claimed'
          task.claimedBy = me.id
          task.claimedAt = now()
          task.updatedAt = now()
          await persist()
        })
        const current = safeCwd(agent)
        return {
          task: taskView(task),
          workspace: current,
          note: '已认领，工作目录切到 ' + current
            + (task.workspace === null ? '（你加入大厅时的工作区）。' : '（任务指定的目标工作区）。'),
        }
      }
      case 'done': {
        let task
        await withLock(async () => {
          const me = ensureMember(agent)
          const id = cleanText(args.task_id)
          if (id === '') throw new Error('task_id 不能为空')
          task = state.tasks[id]
          if (task === undefined) throw new Error('任务不存在：' + id)
          if (task.claimedBy !== me.id) throw new Error('只有认领者能提交任务')
          if (task.status !== 'claimed') throw new Error('任务当前状态是 ' + task.status + '，不能提交')
          task.status = 'done'
          task.result = cleanText(args.result) || null
          task.doneAt = now()
          task.updatedAt = now()
          await persist()
        })
        return { task: taskView(task), note: '已提交。需要通知相关会话时，用 hub say 并 @ 对方。' }
      }
      case 'list': {
        return withLock(async () => {
          ensureMember(agent)
          await persist()
          return {
            hub: hubDir,
            tasks: Object.values(state.tasks).map(taskView),
            note: '认领用 hub_task action=claim, task_id=<ID>。',
          }
        })
      }
      default:
        throw new Error('未知 action：' + args.action + '；可用：' + TASK_ACTIONS.join(' / '))
    }
  }

  ctx.tools.register(toolDefinition(
    'hub',
    '共享大厅（默认工作区）：所有独立会话在这里交流、分工。'
      + 'hall 确保默认工作区里有名为「大厅」的会话（没有就创建），用户可在其中发布任务；'
      + 'role 把职责报给大厅（大厅也可替成员记录，用 target 指定会话）；'
      + 'join 把本会话工作目录切到默认工作区并记住原工作区；status 看成员、职责、任务和最近发言；'
      + 'say 发言，mentions 填会话 ID 或标题即 @ 对方，填 all/@all 通知所有在线会话；home 回到自己加入时的工作区。子代理会话不能使用。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ROOM_ACTIONS, description: '要执行的大厅操作。' },
        text: { type: 'string', description: 'say：大厅发言正文；role：职责说明。' },
        target: { type: 'string', description: 'role：要记录职责的会话（ID 或标题）；省略则记录自己的职责。' },
        mentions: {
          type: 'array',
          items: { type: 'string' },
          description: 'say：要 @ 的会话，填会话 ID 或标题；填 all 或 @all 通知所有在线会话（加 includeOffline 连离线也唤醒）。',
        },
        since: { type: 'integer', description: 'status：只返回序号大于它的消息。' },
        limit: { type: 'integer', description: 'status：最多返回多少条最近消息，默认 20，最大 100。' },
        includeOffline: { type: 'boolean', description: 'say：@all 时连离线会话也唤醒（会恢复它们，最多 20 个，token 消耗大）。' },
      },
      required: ['action'],
    },
    async (args, exec) => runRoom(caller(exec), args),
  ))

  ctx.tools.register(toolDefinition(
    'hub_task',
    '大厅任务板：list 找活；create 建卡（announce:true 通知大厅在线成员来抢单；assignee 指派并唤醒对方）；'
      + 'claim 认领并切到任务目标/你自己的工作区；done 提交结果；'
      + 'spawn 在没有合适会话时新建一个会话来接手任务（需要目标工作区）。',
    {
      type: 'object',
      properties: {
        action: { type: 'string', enum: TASK_ACTIONS, description: '任务板操作。' },
        task_id: { type: 'string', description: 'claim / done / spawn：任务 ID。' },
        title: { type: 'string', description: 'create：任务标题。' },
        detail: { type: 'string', description: 'create：任务详情与交付标准。' },
        assignee: { type: 'string', description: 'create：指派给某个会话（会话 ID 或标题）；对方会被唤醒。' },
        announce: { type: 'boolean', description: 'create：为 true 且未指派时，唤醒所有在线会话来抢单（不限大厅成员）；配合 includeOffline 连离线也唤醒。' },
        notify: {
          type: 'array',
          items: { type: 'string' },
          description: 'create：只通知这些会话（会话 ID 或标题）；离线成员也会被恢复并唤醒。',
        },
        workspace: { type: 'string', description: 'create / spawn：目标工作区（绝对路径）；认领或新建会话时切到这里。' },
        result: { type: 'string', description: 'done：交付说明。' },
        includeOffline: { type: 'boolean', description: 'create：announce 时连离线会话也唤醒（最多 20 个，token 消耗大）。' },
      },
      required: ['action'],
    },
    async (args, exec) => runTask(caller(exec), args),
  ))

  // 侧栏「会话大厅」页面在应用自身端口上取同一份状态：同源请求，不受 CSP 限制。
  const webServer = ctx.get('webServer')
  if (webServer !== undefined && typeof webServer.register === 'function') {
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/session-hub/state.json',
      handler: handleAppState,
    }), 'dsh-session-hall: state route')
    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/session-hub/event',
      handler: handleClientEvent,
    }), 'dsh-session-hall: client event route')
  }

  // 侧栏底部的「重启 Harness」。桌面壳把 Host 当子进程跑（stdio 里带 ipc），
  // 面板和菜单里都没有公开的重启入口——开发版菜单里的「重启应用与 Host」在正式
  // 版被裁掉了。所以这里自己写一个独立的 PowerShell 助手：先把响应发回去，助手
  // 再按镜像名结束整个应用进程树（含本 Host 自己），最后重新拉起同一个 exe。
  // 按镜像名而不是按进程树，是因为助手本身也在树上：taskkill /T 会把它一起杀掉。
  const RESTART_ROUTE = '/api/session-hall/restart'
  /** 计划任务名：固定，重复触发时覆盖。脚本跑完会把自己删掉。 */
  const RESTART_TASK = 'DSHHarnessRestart'

  /** 只有桌面版 Host 才有可重启的应用；dsh web / headless 一律拒绝。 */
  function desktopRelaunchable() {
    return process.connected === true
      && typeof process.send === 'function'
      && /deepseek harness\.exe$/i.test(process.execPath)
  }

  /** 重启助手的日志：写在大厅数据目录里，起不来看这里。 */
  function restartLogFile() {
    const dir = settings.dataDir !== '' ? resolve(settings.dataDir) : defaultDataDir()
    return join(dir, 'restart.log')
  }

  /** PowerShell 单引号字面量。 */
  function psString(value) {
    return "'" + String(value).replace(/'/g, "''") + "'"
  }

  /** 跑一个短命令并收齐输出（schtasks 用）。 */
  function runTool(file, args) {
    return new Promise((done) => {
      const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      child.once('error', (error) => done({ code: -1, stdout, stderr: String(error?.message ?? error) }))
      child.once('exit', (code) => done({ code: code === null ? -1 : code, stdout, stderr }))
    })
  }

  /**
   * 安排一次重启：写一个 PS 助手脚本，交给 Windows 计划任务去跑。
   *
   * 为什么不用「Host 直接 spawn 一个 PowerShell」：桌面版所有进程都在同一个
   * Windows Job 里（实测 `IsProcessInJob` 全部 in-job），Host 被结束的同时它的
   * 整个进程树——包括那个助手——都会被带走，所以「先杀自己再拉起」永远走不到
   * 拉起那一步（20:16 那次就是关得掉、起不来）。计划任务由 Task Scheduler 服务
   * 启动，天然在这个 Job 之外，能活过整轮结束再拉起应用。
   */
  async function launchRestartHelper() {
    const exe = process.execPath
    const log = restartLogFile()
    await mkdir(dirname(log), { recursive: true })
    const image = basename(exe).replace(/\.exe$/i, '')
    const script = join(tmpdir(), 'dsh-harness-restart-' + Date.now() + '.ps1')
    const lines = [
      '$ErrorActionPreference = "SilentlyContinue"',
      'function Write-RestartLog($text) { "$(Get-Date -Format o)`t$text" | Out-File -FilePath ' + psString(log) + ' -Append -Encoding utf8 }',
      'Write-RestartLog "helper start pid=$PID"',
      // 先让面板收到 HTTP 响应，再动手结束应用。
      'Start-Sleep -Milliseconds 1500',
      'Get-Process -Name ' + psString(image) + ' | Where-Object { $_.Id -ne $PID } | Stop-Process -Force',
      'Write-RestartLog "stopped"',
      // 等旧进程彻底退出，免得新实例撞上单实例锁。
      '$deadline = (Get-Date).AddSeconds(20)',
      'while ($null -ne (Get-Process -Name ' + psString(image) + ' -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 200 }',
      'Start-Sleep -Milliseconds 800',
      'Write-RestartLog "relaunching"',
      'Start-Process -FilePath ' + psString(exe) + ' -WorkingDirectory ' + psString(dirname(exe)),
      'Write-RestartLog "relaunched"',
      'schtasks.exe /delete /f /tn ' + RESTART_TASK + ' | Out-Null',
    ]
    await writeFile(script, lines.join('\r\n'), 'utf8')
    // 计划任务直接跑 powershell.exe 会闪一下黑窗口（console 子系统的进程天生要
    // 建控制台，-WindowStyle Hidden 只是建完再藏）。改由 wscript.exe 中转：
    // wscript 是 GUI 子系统，没有控制台窗口，再用 Run(..., 0, False) 把
    // PowerShell 也以隐藏方式拉起来，整条链一次窗口都不会出现。
    const launcher = join(tmpdir(), 'dsh-harness-restart-' + Date.now() + '.vbs')
    const vbs = [
      'Set sh = CreateObject("WScript.Shell")',
      'sh.Run "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""' + script + '""", 0, False',
    ].join('\r\n')
    const plainAscii = (value) => !/[^\x00-\x7F]/.test(value)
    const useLauncher = plainAscii(launcher) && plainAscii(script) && plainAscii(exe)
    if (useLauncher) await writeFile(launcher, vbs, 'utf8')
    const command = useLauncher
      ? 'wscript.exe "' + launcher + '"'
      : 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + script + '"'
    const created = await runTool('schtasks.exe', [
      '/create', '/f', '/tn', RESTART_TASK, '/tr', command, '/sc', 'once', '/st', '00:00', '/rl', 'limited',
    ])
    await appendFile(log, now() + '\tschtasks create exit=' + String(created.code) + ' launcher=' + (useLauncher ? 'wscript' : 'powershell') + '\n', 'utf8')
    if (created.code !== 0) {
      throw new Error('创建重启计划任务失败：' + (created.stdout + created.stderr).trim().slice(0, 160))
    }
    const started = await runTool('schtasks.exe', ['/run', '/tn', RESTART_TASK])
    await appendFile(log, now() + '\tschtasks run exit=' + String(started.code) + '\n', 'utf8')
    if (started.code !== 0) {
      throw new Error('启动重启计划任务失败：' + (started.stdout + started.stderr).trim().slice(0, 160))
    }
    return { exe, image, log, script, launcher: useLauncher ? launcher : '', task: RESTART_TASK }
  }

  ctx.inject(['connection'], (scope) => {
    const connection = scope.get('connection')
    if (connection === undefined) return
    scope.effect(() => connection.fetch.register({
      path: RESTART_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch() {
        if (!desktopRelaunchable()) {
          return jsonResponse({ ok: false, error: '当前 Host 不是桌面版（没有可重启的应用）' })
        }
        try {
          const facts = await launchRestartHelper()
          ctx.logger?.info?.('会话大厅：已安排重启 Harness，日志 ' + facts.log)
          return jsonResponse({ ok: true, at: now(), ...facts })
        } catch (error) {
          ctx.logger?.warn?.('会话大厅：安排重启失败：' + String(error?.message ?? error))
          return jsonResponse({ ok: false, error: String(error?.message ?? error) })
        }
      },
    }), 'dsh-session-hall: restart route')
  })

  // 看得见的大厅：独立端口上的只读页面 + 状态 JSON。
  // DSH 右侧栏浏览器会拒绝访问应用自身端口（isApplicationHost 按端口判断），
  // 所以页面必须另起一个端口，才能同时被系统浏览器和侧栏浏览器打开。
  /** 应用端口上的状态接口：只读 JSON，给侧栏页面用。 */
  function handleAppState(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }
    publicSnapshot().then((snap) => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(snap))
    }, (error) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: String(error?.message ?? error) }))
    })
  }

  /** 前端上报的事件（页面加载、重载请求）落到文件，用来确认刷新到底有没有发生。 */
  function handleClientEvent(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const event = cleanText(url.searchParams.get('e') ?? '') || 'unknown'
    const version = cleanText(url.searchParams.get('v') ?? '') || '?'
    const line = new Date().toISOString() + '\t' + event + '\t' + version + '\n'
    ensureLoaded().then(async () => {
      const file = join(dataDir, 'client-events.log')
      try {
        const info = await stat(file)
        if (info.size > 256 * 1024) return
      } catch {}
      await appendFile(file, line, 'utf8')
    }).catch(() => {})
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end('{"ok":true}')
  }

  function handleDashboard(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }
    if (url.pathname === '/session-hub' || url.pathname === '/session-hub/' || url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(req.method === 'HEAD' ? undefined : dashboardHtml())
      return
    }
    if (url.pathname === '/session-hub/state') {
      publicSnapshot().then((snap) => {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        })
        res.end(JSON.stringify(snap))
      }, (error) => {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: String(error?.message ?? error) }))
      })
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  }

  const dashboardStarted = (async () => {
    for (const port of [49671, 49672, 49673, 49674, 49675, 0]) {
      const server = createServer(handleDashboard)
      try {
        await new Promise((resolveListen, rejectListen) => {
          const onError = (error) => { server.off('listening', onListening); rejectListen(error) }
          const onListening = () => { server.off('error', onError); resolveListen() }
          server.once('error', onError)
          server.once('listening', onListening)
          server.listen(port, '127.0.0.1')
        })
        dashboardServer = server
        const address = server.address()
        const actual = address !== null && typeof address === 'object' ? address.port : port
        dashboardUrl = 'http://127.0.0.1:' + actual + '/session-hub'
        ctx.logger?.info?.('会话大厅页面：' + dashboardUrl)
        // 记下实际地址，方便做桌面快捷方式/脚本时读取。
        ensureLoaded()
          .then(() => writeFile(join(dataDir, 'url.txt'), dashboardUrl + '\n', 'utf8'))
          .catch(() => {})
        await writeBoard().catch(() => {})
        return
      } catch {
        try { server.close() } catch {}
      }
    }
    ctx.logger?.warn?.('会话大厅页面服务启动失败：没有可用端口')
  })()

  ctx.effect(() => () => {
    dashboardStarted.catch(() => {})
    try { dashboardServer?.close() } catch {}
  }, 'dsh-session-hall: dashboard server')

  // 启动时把「大厅」会话恢复起来（首次则创建），让它始终出现在默认工作区里。
  ensureLoaded()
    .then(() => ensureHall(undefined))
    .catch((error) => ctx.logger?.warn?.('准备大厅会话失败：' + String(error)))
}

/** 自包含的只读大厅页面：每 2 秒拉一次 /session-hub/state。 */
function dashboardHtml() {
  return '<!doctype html>\n'
    + '<html lang="zh-CN">\n'
    + '<head>\n'
    + '<meta charset="utf-8">\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">\n'
    + '<title>会话大厅</title>\n'
    + '<style>\n'
    + ':root { color-scheme: light dark; --bg:#f5f6f8; --fg:#1c1f24; --muted:#6b7280; --line:#e2e5ea; --card:#ffffff; --accent:#247bbf; }\n'
    + '@media (prefers-color-scheme: dark) { :root { --bg:#14161a; --fg:#e7e9ec; --muted:#9aa1aa; --line:#2a2f37; --card:#1c1f25; --accent:#5aa9e6; } }\n'
    + '* { box-sizing: border-box; }\n'
    + 'body { margin:0; background:var(--bg); color:var(--fg); font:14px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }\n'
    + '.wrap { max-width: 860px; margin: 0 auto; padding: 24px 20px 64px; }\n'
    + 'header { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom: 8px; }\n'
    + 'h1 { font-size: 20px; margin: 0; }\n'
    + '.meta { color:var(--muted); font-size:12px; margin-top:2px; word-break: break-all; }\n'
    + 'h2 { font-size:13px; color:var(--muted); font-weight:600; margin: 26px 0 10px; letter-spacing: .04em; }\n'
    + 'h3 { font-size:12px; color:var(--muted); font-weight:600; margin: 14px 0 8px; }\n'
    + '.grid { display:grid; grid-template-columns: repeat(auto-fill, minmax(200px,1fr)); gap:8px; }\n'
    + '.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 12px; }\n'
    + '.card b { font-weight:600; }\n'
    + '.sub { color:var(--muted); font-size:12px; margin-top:3px; word-break: break-all; white-space: pre-wrap; }\n'
    + '.badge { display:inline-block; font-size:11px; padding:0 7px; border-radius:999px; border:1px solid var(--line); color:var(--muted); margin-left:6px; vertical-align: 1px; }\n'
    + '.msg { padding:8px 0; border-bottom:1px solid var(--line); }\n'
    + '.msg:last-child { border-bottom:0; }\n'
    + '.msg .who { font-weight:600; }\n'
    + '.msg .at { color:var(--muted); font-size:12px; margin-left:8px; }\n'
    + '.msg .text { white-space: pre-wrap; margin-top:2px; }\n'
    + '.empty { color:var(--muted); padding: 10px 0; }\n'
    + 'button { font:inherit; color:var(--fg); background:var(--card); border:1px solid var(--line); border-radius:8px; padding:5px 12px; cursor:pointer; }\n'
    + 'button:hover { border-color:var(--accent); color:var(--accent); }\n'
    + '</style>\n'
    + '</head>\n'
    + '<body>\n'
    + '<div class="wrap">\n'
    + '  <header>\n'
    + '    <div><h1>会话大厅</h1><div class="meta" id="meta">加载中…</div></div>\n'
    + '    <button id="refresh" type="button">刷新</button>\n'
    + '  </header>\n'
    + '  <h2>成员</h2>\n'
    + '  <div class="grid" id="members"><div class="empty">加载中…</div></div>\n'
    + '  <h2>任务</h2>\n'
    + '  <div id="tasks"><div class="empty">加载中…</div></div>\n'
    + '  <h2>最近消息</h2>\n'
    + '  <div id="messages"><div class="empty">加载中…</div></div>\n'
    + '</div>\n'
    + '<script>\n'
    + '(function () {\n'
    + "  'use strict'\n"
    + '  function $(id) { return document.getElementById(id) }\n'
    + "  function esc(value) { var text = String(value == null ? '' : value); return text.split('&').join('&amp;').split('<').join('&lt;').split('>').join('&gt;').split(String.fromCharCode(34)).join('&quot;') }\n"
    + '  function fmt(value) { var date = new Date(value); return isNaN(date.getTime()) ? String(value) : date.toLocaleString("zh-CN", { hour12: false }) }\n'
    + "  function card(html) { return '<div class=\"card\">' + html + '</div>' }\n"
    + '  function load() {\n'
    + "    fetch('/session-hub/state', { cache: 'no-store' }).then(function (response) {\n"
    + "      if (!response.ok) throw new Error('HTTP ' + response.status)\n"
    + '      return response.json()\n'
    + '    }).then(function (snap) {\n'
    + "      $('meta').textContent = '更新于 ' + fmt(snap.updatedAt) + ' · 共 ' + snap.messageTotal + ' 条消息 · ' + snap.hub\n"
    + "      $('members').innerHTML = snap.members.length === 0\n"
    + "        ? '<div class=\"empty\">还没有成员。对任意会话说「进大厅」。</div>'\n"
    + '        : snap.members.map(function (member) {\n'
    + "          return card('<b>' + esc(member.title) + '</b>' + '<span class=\"badge\">' + (member.online ? '在线' : '离线') + '</span>' + '<div class=\"sub\">' + esc(member.workspace || '未记录工作区') + '</div>' + (member.responsibility ? '<div class=\"sub\">职责：' + esc(member.responsibility) + '</div>' : ''))\n"
    + '        }).join(\'\')\n'
    + "      var groups = [['open', '待认领'], ['claimed', '进行中'], ['done', '已完成']]\n"
    + "      var tasksHtml = ''\n"
    + '      var anyTask = false\n'
    + '      groups.forEach(function (group) {\n'
    + "        var rows = snap.tasks.filter(function (task) { return task.status === group[0] })\n"
    + '        if (rows.length === 0) return\n'
    + '        anyTask = true\n'
    + "        tasksHtml += '<h3>' + group[1] + '（' + rows.length + '）</h3>'\n"
    + '        rows.forEach(function (task) {\n'
    + "          var who = task.assignee ? '指派：' + task.assignee : (task.claimedBy ? '认领：' + task.claimedBy : '未指派')\n"
    + "          tasksHtml += card('<b>' + esc(task.id) + ' · ' + esc(task.title) + '</b>' + '<div class=\"sub\">' + esc(who) + (task.workspace ? ' · 目标：' + esc(task.workspace) : '') + '</div>' + (task.detail ? '<div class=\"sub\">' + esc(task.detail) + '</div>' : '') + (task.result ? '<div class=\"sub\">结果：' + esc(task.result) + '</div>' : ''))\n"
    + '        })\n'
    + '      })\n'
    + "      $('tasks').innerHTML = anyTask ? tasksHtml : '<div class=\"empty\">任务板是空的。对会话说「建个任务：…」。</div>'\n"
    + '      var messages = snap.messages.slice().reverse()\n'
    + "      $('messages').innerHTML = messages.length === 0\n"
    + "        ? '<div class=\"empty\">还没有消息。对会话说「在大厅说：…」。</div>'\n"
    + '        : messages.map(function (message) {\n'
    + "          return '<div class=\"msg\"><span class=\"who\">' + esc(message.fromTitle) + '</span>' + '<span class=\"at\">' + esc(fmt(message.at)) + '</span>' + '<div class=\"text\">' + esc(message.text) + '</div></div>'\n"
    + '        }).join(\'\')\n'
    + '    }).catch(function (error) {\n'
    + "      $('meta').textContent = '读取大厅失败：' + String(error && error.message ? error.message : error)\n"
    + '    })\n'
    + '  }\n'
    + "  $('refresh').addEventListener('click', load)\n"
    + '  load()\n'
    + '  setInterval(load, 2000)\n'
    + '})()\n'
    + '</script>\n'
    + '</body>\n'
    + '</html>\n'
}
