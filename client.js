/**
 * 侧栏「会话大厅」页面。
 *
 * 只在 DSH 页面里渲染：侧栏底部有打开大厅和重载界面的按钮，导航区有一行
 * 「会话大厅」，中间列显示成员、职责、任务板和最近消息。
 *
 * 数据走同源的 GET /session-hub/state.json（DSH 应用端口，由宿主插件注册）；
 * 取不到时退回插件独立端口上的 GET /session-hub/state。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-hall',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 前端版本号：每改一次这个文件就换一个，宿主日志里能看到加载的是哪一版。 */
    const CLIENT_VERSION = 'v0.1.2-1'

    const ZH = {
      title: '会话大厅',
      subtitle: '默认工作区里的跨会话大厅：谁在、谁负责什么、有哪些任务、大家在说什么。',
      refresh: '刷新',
      updated: '更新于',
      loading: '正在读取大厅…',
      failed: '读取大厅失败',
      members: '成员',
      tasks: '任务',
      messages: '最近消息',
      noMembers: '还没有成员。对任意会话说「进大厅」。',
      noTasks: '任务板是空的。',
      noMessages: '还没有消息。',
      online: '在线',
      offline: '离线',
      noDuty: '未登记职责',
      open: '待认领',
      claimed: '进行中',
      done: '已完成',
      assignee: '指派',
      claimedBy: '认领',
      target: '目标',
      result: '结果',
    }

    const EN = {
      title: 'Session hall',
      subtitle: 'Cross-session hall in the default workspace: who is here, what they own, open tasks, and the latest talk.',
      refresh: 'Refresh',
      updated: 'Updated',
      loading: 'Loading the hall…',
      failed: 'Could not load the hall',
      members: 'Members',
      tasks: 'Tasks',
      messages: 'Recent messages',
      noMembers: 'No members yet. Say “join the hall” in any session.',
      noTasks: 'The task board is empty.',
      noMessages: 'No messages yet.',
      online: 'online',
      offline: 'offline',
      noDuty: 'No stated responsibility',
      open: 'Open',
      claimed: 'In progress',
      done: 'Done',
      assignee: 'Assigned to',
      claimedBy: 'Claimed by',
      target: 'Target',
      result: 'Result',
    }

    const STATE_PATHS = ['/session-hub/state.json', 'http://127.0.0.1:49671/session-hub/state']
    const BUILD_KEY = 'dsh-session-hall:build'
    const RELOAD_KEY = 'dsh-session-hall:reloadedAt'
    const TOAST_KEY = 'dsh-session-hall:toastAt'
    const DEFAULT_LABEL = '会话大厅'
    /** 这次页面加载的时间：重载后它会变，用来自证「确实刷新了」。 */
    const LOADED_AT = new Date()

    /** 重载进行中的订阅者：先显示「正在重新加载…」再真的刷新。 */
    const reloadWatchers = new Set()
    let reloadRequested = false

    /** 把前端事件报给宿主插件（写成日志文件），用来确认刷新有没有真的发生。 */
    function reportClientEvent(event) {
      try {
        const url = '/session-hub/event?e=' + encodeURIComponent(event) + '&v=' + encodeURIComponent(CLIENT_VERSION)
        fetch(url, { cache: 'no-store' }).catch(() => {})
      } catch {}
    }

    /** 重载页面：改完插件前端不用重启 DSH。 */
    function reloadUi(source) {
      if (reloadRequested) return
      reloadRequested = true
      reportClientEvent('reload-request:' + String(source ?? 'unknown'))
      for (const watcher of reloadWatchers) {
        try { watcher() } catch {}
      }
      try {
        window.sessionStorage.setItem(RELOAD_KEY, String(Date.now()))
        window.sessionStorage.setItem(TOAST_KEY, String(Date.now()))
      } catch {}
      // 留一点时间让提示画出来，不然刷新太快看不出来。
      window.setTimeout(() => {
        reportClientEvent('reload-go')
        try {
          window.location.reload()
        } catch {
          try { window.location.href = 'dsh-app://app/index.html' } catch {}
        }
        // 1.2 秒后还活着，说明 reload 被拦住了：换一个地址再试一次。
        window.setTimeout(() => {
          reportClientEvent('reload-fallback')
          try {
            window.location.href = 'dsh-app://app/index.html'
          } catch {
            try { window.location.assign(window.location.pathname) } catch {}
          }
          // 再等一会儿还活着，就把标志复位，允许用户再点一次。
          window.setTimeout(() => { reloadRequested = false }, 2000)
        }, 1200)
      }, 500)
    }

    const text = { primary: 'var(--dsw-alias-label-primary)', secondary: 'var(--dsw-alias-label-secondary)' }
    const surface = { background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 10 }
    const sectionTitle = { fontSize: 13, fontWeight: 600, color: text.primary, margin: '0 0 8px', letterSpacing: '0.01em' }
    const muted = { fontSize: 12, color: text.secondary }
    const row = { display: 'flex', gap: 10, padding: '10px 12px', alignItems: 'flex-start' }

    function clock(iso) {
      if (typeof iso !== 'string' || iso === '') return ''
      const at = new Date(iso)
      if (Number.isNaN(at.getTime())) return ''
      const pad = (n) => (n < 10 ? '0' + n : String(n))
      return pad(at.getHours()) + ':' + pad(at.getMinutes()) + ':' + pad(at.getSeconds())
    }

    function Dot(props) {
      return h('span', {
        style: {
          width: 7, height: 7, borderRadius: 4, marginTop: 5, flex: 'none',
          background: props.online ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-state-idle-primary)',
        },
      })
    }

    function Badge(props) {
      const colors = {
        open: 'var(--dsw-alias-state-warn-primary)',
        claimed: 'var(--dsw-alias-brand-primary)',
        done: 'var(--dsw-alias-state-success-primary)',
      }
      return h('span', {
        style: {
          flex: 'none', fontSize: 11, lineHeight: '18px', padding: '0 7px', borderRadius: 9,
          color: colors[props.status] ?? text.secondary,
          border: '1px solid ' + (colors[props.status] ?? 'var(--dsw-alias-border-l1)'),
        },
      }, props.label)
    }

    function MemberRow(props) {
      const member = props.member
      return h('div', { style: { ...row, borderTop: props.first ? 'none' : '1px solid var(--dsw-alias-border-l1)' } },
        h(Dot, { online: member.online }),
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 13, fontWeight: 600, color: text.primary } }, member.title),
            h('span', { style: muted }, member.online ? props.t('online') : props.t('offline')),
          ),
          h('div', {
            style: {
              marginTop: 4, fontSize: 12.5, lineHeight: 1.55, color: text.primary,
              whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
            },
          }, member.responsibility === '' || member.responsibility === undefined
            ? h('span', { style: muted }, props.t('noDuty'))
            : member.responsibility),
          h('div', { style: { ...muted, marginTop: 4, overflowWrap: 'anywhere' } }, member.workspace ?? ''),
        ),
      )
    }

    function TaskRow(props) {
      const task = props.task
      const meta = []
      if (task.assignee !== null) meta.push(props.t('assignee') + ' ' + task.assignee)
      if (task.claimedBy !== null) meta.push(props.t('claimedBy') + ' ' + task.claimedBy)
      if (task.workspace !== null) meta.push(props.t('target') + ' ' + task.workspace)
      return h('div', { style: { ...row, borderTop: props.first ? 'none' : '1px solid var(--dsw-alias-border-l1)' } },
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('code', { style: { fontSize: 11.5, color: text.secondary } }, task.id),
            h(Badge, { status: task.status, label: props.t(task.status) }),
            h('span', { style: { fontSize: 13, fontWeight: 600, color: text.primary } }, task.title),
          ),
          task.detail
            ? h('div', { style: { marginTop: 4, fontSize: 12.5, lineHeight: 1.55, color: text.secondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, task.detail)
            : null,
          task.result
            ? h('div', { style: { marginTop: 4, fontSize: 12.5, lineHeight: 1.55, color: text.primary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, props.t('result') + '：' + task.result)
            : null,
          meta.length > 0
            ? h('div', { style: { ...muted, marginTop: 4, overflowWrap: 'anywhere' } }, meta.join(' · '))
            : null,
        ),
      )
    }

    function MessageRow(props) {
      const message = props.message
      return h('div', { style: { ...row, borderTop: props.first ? 'none' : '1px solid var(--dsw-alias-border-l1)' } },
        h('div', { style: { minWidth: 0, flex: 1 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 12.5, fontWeight: 600, color: text.primary } }, message.fromTitle),
            h('span', { style: muted }, clock(message.at)),
          ),
          h('div', { style: { marginTop: 3, fontSize: 12.5, lineHeight: 1.6, color: text.primary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, message.text),
        ),
      )
    }

    function Card(props) {
      return h('section', { style: { ...surface, overflow: 'hidden' } },
        h('div', { style: { padding: '10px 12px', display: 'flex', alignItems: 'baseline', gap: 8 } },
          h('h2', { style: { ...sectionTitle, margin: 0 } }, props.title),
          h('span', { style: muted }, String(props.count)),
        ),
        props.children,
      )
    }

    function HallPanel(props) {
      const [state, setState] = React.useState({ loading: true, error: '', data: null, at: '' })
      const [tick, setTick] = React.useState(0)

      const load = React.useCallback(() => {
        let cancelled = false
        const attempt = (index) => {
          if (index >= STATE_PATHS.length) return Promise.reject(new Error('no endpoint'))
          return fetch(STATE_PATHS[index], { cache: 'no-store' }).then((response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return response.json()
          }).catch((error) => attempt(index + 1).catch(() => { throw error }))
        }
        attempt(0).then((data) => {
          if (cancelled) return
          setState({ loading: false, error: '', data, at: new Date().toISOString() })
          // 宿主插件重载后 buildId 会变：页面自己重载一次，免得人工重启。
          if (typeof data?.buildId === 'string' && data.buildId !== '') {
            let previous = ''
            let lastReload = 0
            try {
              previous = window.sessionStorage.getItem(BUILD_KEY) ?? ''
              lastReload = Number(window.sessionStorage.getItem(RELOAD_KEY) ?? 0)
            } catch {}
            if (previous !== '' && previous !== data.buildId && Date.now() - lastReload > 15000) {
              try { window.sessionStorage.setItem(BUILD_KEY, data.buildId) } catch {}
              reloadUi('auto')
              return
            }
            try { window.sessionStorage.setItem(BUILD_KEY, data.buildId) } catch {}
          }
        }, (error) => {
          if (cancelled) return
          setState((previous) => ({ ...previous, loading: false, error: String(error?.message ?? error) }))
        })
        return () => { cancelled = true }
      }, [])

      React.useEffect(() => {
        const cancel = load()
        const timer = window.setInterval(() => { load() }, 5000)
        return () => { cancel(); window.clearInterval(timer) }
      }, [load, tick])

      // 面板真的挂载了就报一次：用来区分「按钮没点到」和「点了但面板没显示」。
      React.useEffect(() => { reportClientEvent('hall-panel:mounted') }, [])

      const t = props.t
      const data = state.data
      const members = data?.members ?? []
      const tasks = data?.tasks ?? []
      const messages = data?.messages ?? []

      return h('div', { style: { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column', background: 'var(--dsw-alias-bg-base)' } },
        h('header', {
          style: {
            padding: '14px 22px 12px', borderBottom: '1px solid var(--dsw-alias-border-l1)',
            display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap',
            paddingTop: 'calc(14px + var(--dsh-frame-top-clearance, 0px))',
          },
        },
          h('div', { style: { minWidth: 0 } },
            h('h1', { style: { margin: 0, fontSize: 15, fontWeight: 600, color: text.primary } }, t('title')),
            h('div', { style: { ...muted, marginTop: 2 } },
              data === null
                ? t('subtitle')
                : t('members') + ' ' + members.length + ' · ' + t('tasks') + ' ' + tasks.length + ' · ' + t('messages') + ' ' + messages.length
                  + (state.at !== '' ? ' · ' + t('updated') + ' ' + clock(state.at) : '')
                  + (typeof data.buildId === 'string' && data.buildId !== '' ? ' · 宿主 build ' + data.buildId.slice(0, 6) : ''),
            ),
          ),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { ...muted, fontVariantNumeric: 'tabular-nums' } }, '界面加载于 ' + clock(LOADED_AT.toISOString())),
          h('button', {
            type: 'button',
            onClick: () => { setState((previous) => ({ ...previous, loading: true })); setTick((value) => value + 1) },
            style: {
              font: 'inherit', fontSize: 12, padding: '4px 10px', borderRadius: 7, cursor: 'pointer',
              color: text.primary, background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l1)',
            },
          }, t('refresh')),
        ),

        h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '14px 22px 24px', display: 'flex', flexDirection: 'column', gap: 14 } },
          data === null && state.loading
            ? h('div', { style: { ...muted, padding: '24px 0' } }, t('loading'))
            : null,
          data === null && !state.loading
            ? h('div', { style: { ...muted, padding: '24px 0' } }, t('failed') + (state.error === '' ? '' : '：' + state.error))
            : null,
          data === null ? null : h(React.Fragment, null,
            h(Card, { title: t('members'), count: members.length },
              members.length === 0
                ? h('div', { style: { ...muted, padding: '0 12px 14px' } }, t('noMembers'))
                : h('div', null, members.map((member, index) => h(MemberRow, { key: member.id, member, t, first: index === 0 }))),
            ),
            h(Card, { title: t('tasks'), count: tasks.length },
              tasks.length === 0
                ? h('div', { style: { ...muted, padding: '0 12px 14px' } }, t('noTasks'))
                : h('div', null, tasks.map((task, index) => h(TaskRow, { key: task.id, task, t, first: index === 0 }))),
            ),
            h(Card, { title: t('messages'), count: messages.length },
              messages.length === 0
                ? h('div', { style: { ...muted, padding: '0 12px 14px' } }, t('noMessages'))
                : h('div', null, messages.slice().reverse().map((message, index) => h(MessageRow, { key: message.seq ?? message.id ?? index, message, t, first: index === 0 }))),
            ),
          ),
        ),
      )
    }

    function FooterButton(props) {
      const [hover, setHover] = React.useState(false)
      return h('button', {
        type: 'button',
        title: props.title,
        'aria-label': props.title,
        onClick: props.onClick,
        onMouseEnter: () => setHover(true),
        onMouseLeave: () => setHover(false),
        style: {
          display: 'flex', alignItems: 'center', gap: 6, height: 30, padding: '0 6px', maxWidth: '100%',
          border: 'none', borderRadius: 8, cursor: 'pointer', font: 'inherit', fontSize: 12.5,
          color: 'var(--dsw-alias-label-secondary)',
          background: hover ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
        },
      },
      props.icon,
      props.wide
        ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, props.title)
        : null)
    }

    function ReloadIcon(props) {
      const size = props.size ?? 16
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }),
      h('path', { d: 'M20 5.5V11h-5.5' }))
    }

    function HallIcon(props) {
      const size = props.size ?? 20
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('circle', { cx: 12, cy: 12, r: 2.6, fill: 'currentColor', stroke: 'none' }),
      h('circle', { cx: 12, cy: 4.6, r: 1.7 }),
      h('circle', { cx: 12, cy: 19.4, r: 1.7 }),
      h('circle', { cx: 4.6, cy: 12, r: 1.7 }),
      h('circle', { cx: 19.4, cy: 12, r: 1.7 }),
      h('path', { d: 'M12 7.2v2.2M12 14.6v2.2M7.2 12h2.2M14.6 12h2.2' }))
    }

    function ReloadToast() {
      const readPhase = () => {
        try {
          const at = Number(window.sessionStorage.getItem(TOAST_KEY) ?? 0)
          return at > 0 && Date.now() - at < 15000 ? 'done' : 'idle'
        } catch {
          return 'idle'
        }
      }
      const [phase, setPhase] = React.useState(readPhase)
      React.useEffect(() => {
        if (phase === 'done') {
          try { window.sessionStorage.removeItem(TOAST_KEY) } catch {}
        }
        const watcher = () => setPhase('start')
        reloadWatchers.add(watcher)
        const timer = window.setTimeout(() => setPhase('idle'), phase === 'start' ? 4000 : 3000)
        return () => {
          reloadWatchers.delete(watcher)
          window.clearTimeout(timer)
        }
      }, [phase])
      if (phase === 'idle') return null
      const pill = {
        padding: '7px 14px', borderRadius: 8, pointerEvents: 'none',
        background: 'var(--dsw-alias-bg-overlay)', border: '1px solid var(--dsw-alias-border-l1)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)', fontSize: 12.5,
        color: 'var(--dsw-alias-label-primary)',
      }
      if (phase === 'start') {
        return h('div', {
          style: {
            position: 'fixed', inset: 0, zIndex: 80, pointerEvents: 'none',
            background: 'rgba(0, 0, 0, 0.35)', display: 'flex',
            alignItems: 'center', justifyContent: 'center',
          },
        }, h('div', { role: 'status', style: { ...pill, pointerEvents: 'none', fontSize: 13 } }, '正在重新加载界面…'))
      }
      return h('div', {
        role: 'status',
        style: { ...pill, position: 'fixed', left: '50%', bottom: 26, transform: 'translateX(-50%)', zIndex: 80 },
      }, '界面已重新加载 · ' + clock(new Date().toISOString()))
    }

    /** 电源图标：和「重新加载界面」的转圈箭头区分开。 */
    function PowerIcon(props) {
      const size = props.size ?? 16
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, style: { display: 'block' },
      },
      h('path', { d: 'M12 3.6v7.6' }),
      h('path', { d: 'M7.6 6.5a7.3 7.3 0 1 0 8.8 0' }))
    }

    /** 重启完成后的那句确认：localStorage 能跨应用重启活下来，sessionStorage 不能。 */
    const RESTART_KEY = 'dsh-session-hall:restartedAt'

    /** 底栏按钮和对话框是两个组件，用一个小订阅共享同一份状态。 */
    const restartUi = {
      state: { open: false, phase: 'idle', message: '' },
      listeners: new Set(),
      set(patch) {
        restartUi.state = { ...restartUi.state, ...patch }
        for (const listener of restartUi.listeners) {
          try { listener(restartUi.state) } catch {}
        }
      },
      subscribe(listener) {
        restartUi.listeners.add(listener)
        return () => { restartUi.listeners.delete(listener) }
      },
    }

    function useRestartUi() {
      const [state, setState] = React.useState(restartUi.state)
      React.useEffect(() => restartUi.subscribe(setState), [])
      return state
    }

    const overlaySurface = {
      background: 'var(--dsw-alias-bg-overlay)',
      border: '1px solid var(--dsw-alias-border-l1)',
      boxShadow: '0 18px 48px rgba(0, 0, 0, 0.32)',
      color: 'var(--dsw-alias-label-primary)',
    }

    function RestartButton(props) {
      const state = useRestartUi()
      const busy = state.phase === 'sending' || state.phase === 'waiting'
      return h(FooterButton, {
        title: '重启 Harness',
        wide: props.wide,
        icon: h(PowerIcon, { size: 16 }),
        onClick: () => {
          if (busy) return
          reportClientEvent('restart-confirm')
          restartUi.set({ open: true, phase: 'confirm', message: '' })
        },
      })
    }

    function RestartDialog() {
      const state = useRestartUi()

      // 「正在重启」二十秒还没回来，说明应用没被拉起来：给出提示和日志位置。
      React.useEffect(() => {
        if (state.phase !== 'waiting') return undefined
        const timer = window.setTimeout(() => {
          if (restartUi.state.phase === 'waiting') restartUi.set({ phase: 'stalled' })
        }, 20000)
        return () => window.clearTimeout(timer)
      }, [state.phase])

      if (!state.open) return null

      const dismiss = () => {
        if (state.phase === 'sending' || state.phase === 'waiting') return
        restartUi.set({ open: false, phase: 'idle', message: '' })
      }
      const start = () => {
        restartUi.set({ phase: 'sending', message: '' })
        reportClientEvent('restart-request')
        fetch('/api/session-hall/restart', { method: 'POST', cache: 'no-store' })
          .then(async (response) => {
            const body = await response.json().catch(() => ({}))
            // 404 = 当前 Host 里还是旧代码，接口还没注册：需要手动重启一次才能用这个按钮。
            if (response.status === 404) throw new Error('Host 里还没有这个接口，先手动重启一次 DSH，之后这个按钮就能用了')
            if (response.ok !== true || body.ok !== true) throw new Error(String(body.error ?? ('HTTP ' + response.status)))
            try { window.localStorage.setItem(RESTART_KEY, String(Date.now())) } catch {}
            reportClientEvent('restart-accepted')
            restartUi.set({ phase: 'waiting', message: String(body.log ?? '') })
          })
          .catch((error) => {
            reportClientEvent('restart-failed')
            restartUi.set({ phase: 'error', message: String(error?.message ?? error) })
          })
      }
      const action = (label, onClick, primary) => h('button', {
        key: label,
        type: 'button',
        onClick,
        style: {
          font: 'inherit', fontSize: 12.5, padding: '7px 14px', borderRadius: 8, cursor: 'pointer',
          // 主按钮「文字色当底、底色当字」：深浅两个主题都自带对比，
          // 不依赖品牌色在暗色主题下到底是多亮（0.1.1 就是白底白字）。
          color: primary === true ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-primary)',
          background: primary === true ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid ' + (primary === true ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-border-l1)'),
        },
      }, label)

      const titles = {
        confirm: '重启 Harness？',
        sending: '正在通知 Host…',
        waiting: '正在重启 Harness…',
        stalled: '还没回来？',
        error: '重启没有执行',
      }
      const bodies = {
        confirm: '会关闭并重新打开 DeepSeek Harness（应用和 Host 一起重启）。正在运行的任务——包括当前对话——会被中断，重启后从上次保存的位置继续；插件改动会在重启后生效。',
        sending: '已经发出请求，正在等 Host 安排重启。',
        waiting: '窗口会关掉再自动打开，几秒后回来。',
        stalled: '二十秒还没回来，应用可能没被拉起来。手动打开一次 DeepSeek Harness 即可，重启日志：',
        error: 'Host 拒绝了这次重启：',
      }
      const actions = (() => {
        if (state.phase === 'confirm') return [action('取消', dismiss, false), action('重启 Harness', start, true)]
        if (state.phase === 'sending' || state.phase === 'waiting') return []
        return [action('关闭', dismiss, false)]
      })()

      return h('div', {
        role: 'presentation',
        style: {
          position: 'fixed', inset: 0, zIndex: 120, display: 'flex', alignItems: 'center', justifyContent: 'center',
          pointerEvents: 'auto',
          background: state.phase === 'waiting' || state.phase === 'sending' ? 'rgba(0, 0, 0, 0.52)' : 'rgba(0, 0, 0, 0.44)',
        },
        onMouseDown: (event) => { if (event.target === event.currentTarget) dismiss() },
      }, h('div', {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': titles[state.phase],
        style: { ...overlaySurface, width: 404, maxWidth: 'calc(100vw - 48px)', padding: '18px 20px 16px', borderRadius: 12 },
      },
      h('div', { style: { fontSize: 14.5, fontWeight: 600, letterSpacing: '0.01em' } }, titles[state.phase]),
      h('div', {
        style: {
          marginTop: 8, fontSize: 12.5, lineHeight: 1.68,
          color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'pre-wrap',
        },
      }, bodies[state.phase]),
      state.message === '' || (state.phase !== 'stalled' && state.phase !== 'error')
        ? null
        : h('div', {
          style: {
            marginTop: 8, fontSize: 11.5, lineHeight: 1.5, overflowWrap: 'anywhere',
            color: 'var(--dsw-alias-label-secondary)', fontFamily: 'var(--dsh-font-family-code, ui-monospace, monospace)',
          },
        }, state.message),
      actions.length === 0
        ? null
        : h('div', { style: { marginTop: 16, display: 'flex', gap: 8, justifyContent: 'flex-end' } }, actions)))
    }

    function RestartToast() {
      const read = () => {
        try {
          const at = Number(window.localStorage.getItem(RESTART_KEY) ?? 0)
          return at > 0 && Date.now() - at < 5 * 60 * 1000 ? at : 0
        } catch {
          return 0
        }
      }
      const [at, setAt] = React.useState(read)
      React.useEffect(() => {
        if (at === 0) return undefined
        try { window.localStorage.removeItem(RESTART_KEY) } catch {}
        const timer = window.setTimeout(() => setAt(0), 8000)
        return () => window.clearTimeout(timer)
      }, [at])
      if (at === 0) return null
      return h('div', {
        role: 'status',
        style: {
          position: 'fixed', left: '50%', bottom: 26, transform: 'translateX(-50%)', zIndex: 80, pointerEvents: 'none',
          padding: '7px 14px', borderRadius: 8, fontSize: 12.5,
          background: 'var(--dsw-alias-bg-overlay)', border: '1px solid var(--dsw-alias-border-l1)',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.18)', color: 'var(--dsw-alias-label-primary)',
        },
      }, 'Harness 已重启 · ' + clock(new Date(at).toISOString()))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        reportClientEvent('boot')

        const locale = ctx.get('locale')
        let dict = ZH
        if (locale !== undefined) {
          ctx.effect(() => locale.register('session-hall', 'zh', ZH), 'dsh-session-hall: locale zh')
          ctx.effect(() => locale.register('session-hall', 'en', EN), 'dsh-session-hall: locale en')
          const active = locale.getLocale?.()
          dict = active !== undefined && String(active.active).toLowerCase().startsWith('en') ? EN : ZH
        }
        const translate = (key) => {
          if (locale !== undefined && typeof locale.bind === 'function') {
            try {
              const value = locale.bind('session-hall')(key)
              if (typeof value === 'string' && value !== '' && value !== key) return value
            } catch {}
          }
          return dict[key] ?? key
        }
        const t = Object.assign(translate, { ns: 'session-hall' })

        // 侧栏导航区的一行「会话大厅」。
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'session-hall', order: 5, label: DEFAULT_LABEL,
        }, HallIcon))

        // 中间列的面板本体。
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'session-hall',
        }, (props) => h(HallPanel, { ...props, t })))

        // 侧栏底部：重启 Harness + 重载界面。打开大厅只留导航区那一行，
        // 底部不再重复一个入口（两者同生同灭，多一个入口只会多一处会坏的地方）。
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'session-hall-restart', order: 10, label: '重启 Harness',
        }, (props) => h(RestartButton, { wide: props.wide })))
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: 'session-hall-reload', order: 20, label: '重新加载界面',
        }, (props) => h(FooterButton, {
          title: '重新加载界面', wide: props.wide, icon: h(ReloadIcon, { size: 16 }), onClick: () => reloadUi('button'),
        })))

        // 提示层：重载前后的话、重启对话框、重启完成后的一句确认。
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-hall-overlays', order: 50,
        }, () => h(React.Fragment, null, h(ReloadToast), h(RestartToast), h(RestartDialog))))

        // Ctrl+R 重载界面：DSH 桌面版目前会在按键到达网页前拦下这个组合，
        // 哪天它放开了这里会自动生效；重载的主路径是侧栏底部的那个按钮。
        ctx.effect(() => {
          const onKeyDown = (event) => {
            if (event.defaultPrevented || event.repeat) return
            if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return
            if (String(event.key).toLowerCase() !== 'r' && String(event.code).toLowerCase() !== 'keyr') return
            event.preventDefault()
            event.stopPropagation()
            reloadUi('ctrl-r')
          }
          window.addEventListener('keydown', onKeyDown, true)
          return () => { window.removeEventListener('keydown', onKeyDown, true) }
        }, 'dsh-session-hall: Ctrl+R 重载界面')
      },
    }
  },
})
