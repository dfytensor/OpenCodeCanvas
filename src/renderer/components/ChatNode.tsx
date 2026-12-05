import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Handle, Position, useStore, type NodeProps } from '@xyflow/react'
import type { ChatEntry, NodeStatus, SessionNode } from '../../shared/types'
import { useOccStore } from '../store/occStore'
import { decisionsSince, projectPhase, PHASES } from '../lib/phase'

const STATUS_DOT: Record<NodeStatus, string> = {
  draft: 'bg-gray-500',
  provisioning: 'bg-blue-400 occ-breathe',
  running: 'bg-canvas-accent occ-breathe',
  awaiting_input: 'bg-amber-400 occ-blink',
  completed: 'bg-emerald-500',
  failed: 'bg-red-500',
  aborted: 'bg-orange-500',
  frozen: 'bg-slate-400',
  archived: 'bg-slate-600'
}

const STATUS_LABEL: Record<NodeStatus, string> = {
  draft: '待开始',
  provisioning: '准备中…',
  running: '进行中',
  awaiting_input: '需要你确认',
  completed: '已完成',
  failed: '失败',
  aborted: '已停止',
  frozen: '已收纳',
  archived: '已归档'
}

const ROLE_STYLE: Record<string, string> = {
  user: 'border-canvas-accent/50 bg-canvas-accent/10 text-gray-100 self-end ml-6',
  manager: 'border-canvas-fork/40 bg-canvas-fork/5 text-gray-300',
  worker: 'border-canvas-border bg-canvas-node/60 text-gray-400',
  final: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-100'
}

// plain words for who is talking: the user, the dispatcher's progress notes,
// a sub-task's working notes, and the conclusion
const ROLE_TAG: Record<string, string> = {
  user: '你',
  manager: '进展',
  worker: '子任务',
  final: '✅ 结论'
}

const ROLE_ALIGN: Record<string, string> = {
  user: 'items-end',
  final: 'items-end'
}

// one bubble — module scope so the memoized log can render without props churn
const bubble = (c: ChatEntry): React.ReactElement => (
  <div key={c.id} data-occ="chat-bubble" data-role={c.role} className={`group flex flex-col ${ROLE_ALIGN[c.role] ?? ''}`}>
    <div className={`max-w-[95%] rounded-lg border px-2.5 py-1.5 ${ROLE_STYLE[c.role] ?? ROLE_STYLE.worker}`}>
      <div className="mb-0.5 flex items-center gap-1.5">
        <span className="text-[10px] font-bold uppercase tracking-wider opacity-60">{ROLE_TAG[c.role] ?? c.role}</span>
        <span className="text-[10px] opacity-40">{fmtClock(c.time)}</span>
        {c.role === 'final' && (
          <button
            className="ml-auto text-[10px] opacity-0 transition-opacity hover:opacity-100 group-hover:opacity-60"
            title="复制结论"
            onClick={() => void navigator.clipboard.writeText(c.text)}
          >
            ⧉ 复制
          </button>
        )}
      </div>
      <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed">{c.text}</p>
    </div>
  </div>
)

// per-token stream updates re-render the chat card; this memo keeps the whole
// message list out of that path (log identity only changes on real events)
const ChatLog = memo(function ChatLog({
  log,
  conclusionsOnly,
  expandedTurns,
  onToggleTurn
}: {
  log: ChatEntry[]
  conclusionsOnly: boolean
  expandedTurns: Record<string, boolean>
  onToggleTurn: (key: string, expanded: boolean) => void
}): React.ReactElement {
  // long chats stay readable: entries grouped into turns (one per user
  // message); older turns collapse to a summary row, the newest stays open
  const turns = useMemo(() => {
    const out: Array<{ key: string; user?: ChatEntry; entries: ChatEntry[] }> = []
    let cur: { key: string; user?: ChatEntry; entries: ChatEntry[] } = { key: 'pre', entries: [] }
    for (const e of log) {
      if (e.role === 'user') {
        if (cur.user || cur.entries.length > 0) out.push(cur)
        cur = { key: e.id, user: e, entries: [] }
      } else {
        cur.entries.push(e)
      }
    }
    if (cur.user || cur.entries.length > 0) out.push(cur)
    return out
  }, [log])
  if (conclusionsOnly) return <>{log.filter((e) => e.role === 'user' || e.role === 'final').map(bubble)}</>
  return (
    <>
      {turns.map((t, ti) => {
        const isLast = ti === turns.length - 1
        const expanded = isLast || !!expandedTurns[t.key]
        const finalOfTurn = [...t.entries].reverse().find((e) => e.role === 'final')
        const summary = (finalOfTurn?.text ?? t.entries[t.entries.length - 1]?.text ?? '').replace(/\s+/g, ' ').slice(0, 80)
        return (
          <div key={t.key} data-occ="turn-group">
            {!isLast && (
              <button
                data-occ="turn-toggle"
                onClick={() => onToggleTurn(t.key, expanded)}
                className="mb-1 flex w-full items-center gap-1.5 rounded-md border border-canvas-border/60 bg-canvas-bg/40 px-2 py-1 text-left text-[11px] text-gray-500 transition-colors hover:text-gray-300"
              >
                <span className="shrink-0">{expanded ? '▾' : '▸'}</span>
                <span className="shrink-0 text-gray-400">{t.user ? '第 ' + (ti + 1) + ' 轮' : '开场'}</span>
                <span className="shrink-0 opacity-60">{t.entries.length + (t.user ? 1 : 0)} 条</span>
                {!expanded && summary && <span className="min-w-0 truncate opacity-50">→ {summary}</span>}
              </button>
            )}
            {expanded && t.user && bubble(t.user)}
            {expanded && t.entries.map(bubble)}
          </div>
        )
      })}
    </>
  )
})

// stable empty ref — a fresh [] in the selector would re-render forever
const EMPTY_LOG: ChatEntry[] = []

const QUICK_ACTIONS = [
  { icon: '🐛', label: '修复所有 bug' },
  { icon: '🧪', label: '写单元测试' },
  { icon: '📖', label: '解释这段代码' },
  { icon: '⚡', label: '优化性能' }
]

// compact duration: 12s / 3m05s / 1h12m
function fmtDur(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return s + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm' + String(s % 60).padStart(2, '0') + 's'
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm'
}

// ChatEntry.time is ISO going forward; legacy entries stored local "HH:MM"
function fmtClock(t?: string): string {
  if (!t) return ''
  if (/^\d{1,2}:\d{2}$/.test(t)) return t
  const ms = Date.parse(t)
  if (!Number.isFinite(ms)) return t
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

export const ChatNode = ({ id, data, selected }: NodeProps): React.ReactElement => {
  const node = (data as { node: SessionNode }).node
  const log = useOccStore((s) => s.chats[id]) ?? EMPTY_LOG
  const decisions = useOccStore((s) => s.decisions[id])
  const sendChat = useOccStore((s) => s.sendChat)
  const loadChatLog = useOccStore((s) => s.loadChatLog)
  const loadDecisions = useOccStore((s) => s.loadDecisions)
  const abort = useOccStore((s) => s.abort)
  const graph = useOccStore((s) => s.graph)
  // per-token updates must NOT re-render every chat card: subscribing to the
  // whole streams object re-rendered all ~300 cards per token (~8fps). This
  // signature changes only when THIS chat's stream text changes.
  const streamSig = useOccStore((s) => {
    let sig = ''
    for (const [nid, v] of Object.entries(s.streams ?? {})) {
      if (v.chatId === id && v.text) sig += nid + '\u0000' + v.text + '\u0001'
    }
    return sig
  })
  const streamList = useMemo(() => {
    if (!streamSig) return [] as Array<{ nid: string; text: string }>
    return streamSig
      .split('\u0001')
      .filter(Boolean)
      .map((chunk) => {
        const i = chunk.indexOf('\u0000')
        return { nid: chunk.slice(0, i), text: chunk.slice(i + 1) }
      })
  }, [streamSig])
  const [input, setInput] = useState('')
  const scrollRef = useRef<HTMLDivElement>(null)
  // only truly-working states block typing; awaiting_input MUST stay answerable
  // or the user can never reply to permission/budget gates (GUI deadlock)
  const working = node.status === 'running' || node.status === 'provisioning'
  const awaiting = node.status === 'awaiting_input'
  // selector returns a boolean → re-render only when crossing the threshold,
  // not on every zoom frame; below it, cards collapse to a compact header
  const compact = useStore((s) => s.transform[2] < 0.45)

  useEffect(() => {
    // (re)load when the card has no log yet — a project re-open that raced the
    // first load must not leave a finished task showing the empty state
    if (!log.length) void loadChatLog(id)
  }, [id, loadChatLog, log.length])
  // decision history once per mount; live pipeline.decide events append after it
  useEffect(() => {
    void loadDecisions(id)
  }, [id, loadDecisions])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [log.length])

  // total tokens spent in this chat's whole subtree (workers + verifiers)
  const tokens = useMemo(() => {
    if (!graph) return 0
    const out = new Map<string, string[]>()
    for (const e of graph.edges) {
      const arr = out.get(e.source) ?? []
      arr.push(e.target)
      out.set(e.source, arr)
    }
    let total = 0
    const seen = new Set<string>([id])
    const stack = [id]
    while (stack.length > 0) {
      const cur = stack.pop() as string
      const n = graph.nodes[cur]
      if (n?.tokenUsage) total += n.tokenUsage.input + n.tokenUsage.output
      for (const t of out.get(cur) ?? []) if (!seen.has(t)) { seen.add(t); stack.push(t) }
    }
    return total
  }, [graph, id])

  // stage from the latest narration — Chinese-first (main-process copy is
  // localized); English tokens stay in the matcher so old logs still classify.
  // Scan the WHOLE log: worker detail lines can push manager narration far back.
  const stage = useMemo(() => {
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i]
      if (e.role !== 'manager') continue
      if (/验收|verdict|evaluat/i.test(e.text)) return '验收中…'
      if (/合并|merged/i.test(e.text)) return '合并中…'
      if (/快路径/.test(e.text)) return '快路径执行中…'
      if (/规划|目标|plan|goal/i.test(e.text)) return '规划中…'
      if (/轮|派发|worker|spawn|启动|执行|round/i.test(e.text)) return '执行中…'
    }
    return '规划中…'
  }, [log])

  // provider failovers since the last verdict — during 4xx storms this says
  // "it is retrying, not hung"
  const failovers = useMemo(() => {
    let lastFinal = -1
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].role === 'final') {
        lastFinal = i
        break
      }
    }
    let n = 0
    for (let i = lastFinal + 1; i < log.length; i++) if (/failover|不可用/.test(log[i].text)) n++
    return n
  }, [log])

  // long chats stay readable: entries grouped into turns inside the memoized
  // ChatLog below — keeping that computation out of the per-token render path
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({})
  // finished tasks open on the CONCLUSIONS view by default — a reader wants
  // "what I asked / what came back", not 60 dispatcher lines; the full
  // process log stays one click away. null = the user has not chosen yet.
  const hasFinal = log.some((e) => e.role === 'final')
  // chats created before auto-titling are still named by id — show the goal
  // instead when the log has it, else a plain "new task" label
  const displayTitle = useMemo(() => {
    if (!/^chat-[a-z0-9]{3,8}$/i.test(node.title)) return node.title
    const firstUser = log.find((e) => e.role === 'user')
    const t = (firstUser?.text ?? '').split('\n').map((s) => s.trim()).find((s) => s.length > 0)
    return t ? t.slice(0, 48) : '新任务'
  }, [node.title, log])
  const [conclusionsPref, setConclusionsPref] = useState<boolean | null>(null)
  const conclusionsOnly = conclusionsPref ?? hasFinal
  const toggleTurn = useCallback((key: string, expanded: boolean) => {
    setExpandedTurns((p) => ({ ...p, [key]: !expanded }))
  }, [])

  const send = (text?: string): void => {
    const msg = (text ?? input).trim()
    if (!msg || working) return
    void sendChat(id, msg)
    setInput('')
  }

  const lastEntry = log[log.length - 1]
  const showTyping = working && lastEntry?.role !== 'final'
  const lastText = lastEntry?.text ?? ''
  // pending gate = the newest UNRESOLVED ask. Variant competition interleaves
  // three workers' events, so the ask is often not the last entry — a
  // last-entry check made the reply buttons vanish and deadlocked the chat.
  const pendingGate = useMemo(() => {
    for (let i = log.length - 1; i >= 0 && i >= log.length - 30; i--) {
      const t = log[i].text
      if (/(已允许执行。|已允许，且本聊天对该类操作免问。|已拒绝该操作。|已确认 — 继续执行本轮|已按你的要求取消|已确认放弃本轮)/.test(t)) return null
      if (/权限请求/.test(t)) return 'perm' as const
      if (/预算提醒|预算确认/.test(t)) return 'budget' as const
    }
    return null
  }, [log])
  const isPermAsk = awaiting && (pendingGate === 'perm' || /权限请求/.test(lastText))
  const isBudgetAsk = awaiting && (pendingGate === 'budget' || /预算/.test(lastText))
  const gateReplies = isBudgetAsk ? ['继续', '取消'] : ['允许', '全部允许', '拒绝']

  // live clock: elapsed run time + freshness of the last event. Ticks only
  // while the chat is busy, so idle cards stay quiet.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!working && !awaiting) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [working, awaiting])
  // anchor = the FIRST user message after the last final (a run may append
  // more user entries mid-flight when the fast path escalates; those must not
  // reset the clock). Legacy HH:MM entries fail Date.parse → fall back to the
  // moment this card first saw the chat become busy.
  const runAnchor = useMemo(() => {
    let lastFinal = -1
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].role === 'final') {
        lastFinal = i
        break
      }
    }
    for (let i = lastFinal + 1; i < log.length; i++) if (log[i].role === 'user') return log[i]
    return undefined
  }, [log])
  const [busySince, setBusySince] = useState<number | null>(null)
  useEffect(() => {
    if (working) setBusySince((p) => p ?? Date.now())
    else setBusySince(null)
  }, [working])
  const parsedRun = runAnchor?.time ? Date.parse(runAnchor.time) : NaN
  const runStart = Number.isFinite(parsedRun) ? parsedRun : busySince ?? now
  const elapsed = working ? Math.max(0, now - runStart) : 0
  // phase = PROJECTION of the orchestrator's structured decisions for this run
  // (decisions.jsonl / pipeline.decide); the narration regex above is only the
  // fallback for a run that has not produced a decision yet
  const proj = useMemo(() => projectPhase(decisionsSince(decisions ?? [], runStart)), [decisions, runStart])
  const stageLabel = proj.count > 0 ? proj.note : stage
  // finished task: the trail of the LAST run — anchor = the user message
  // right before the last conclusion (legacy HH:MM times → NaN → all decisions)
  const lastRunStartMs = useMemo(() => {
    let lastFinal = -1
    for (let i = log.length - 1; i >= 0; i--) {
      if (log[i].role === 'final') { lastFinal = i; break }
    }
    for (let i = lastFinal - 1; i >= 0; i--) {
      if (log[i].role === 'user') {
        const ms = Date.parse(log[i].time ?? '')
        return Number.isFinite(ms) ? ms : NaN
      }
    }
    return NaN
  }, [log])
  const trail = useMemo(
    () => (working ? null : projectPhase(decisionsSince(decisions ?? [], lastRunStartMs))),
    [decisions, lastRunStartMs, working]
  )
  const trailText = trail && trail.count > 0
    ? PHASES.map((p, i) => `${p.label}${i <= trail.index ? '✓' : ''}`).filter((s) => s.endsWith('✓')).join(' ')
    : ''
  // sub-tasks of this chat that are working right now, each with its OWN live
  // output — the stream used to be dumped into the parent log with no owner
  const liveChildren = useMemo(() => {
    if (!graph) return [] as Array<{ id: string; title: string; text: string }>
    const textOf = new Map(streamList.map((s) => [s.nid, s.text]))
    const kids = graph.edges.filter((e) => e.source === id).map((e) => e.target)
    const out: Array<{ id: string; title: string; text: string }> = []
    for (const k of kids) {
      const n = graph.nodes[k]
      if (!n) continue
      const text = textOf.get(k) ?? ''
      if (n.status === 'running' || n.status === 'provisioning' || (text && n.status !== 'completed')) {
        out.push({ id: k, title: n.title, text })
      }
    }
    return out.slice(0, 4)
  }, [graph, id, streamList])
  const parsedEvent = lastEntry?.time ? Date.parse(lastEntry.time) : NaN
  const sinceEvent = Number.isFinite(parsedEvent) ? Math.max(0, now - parsedEvent) : 0

  // acceptance report card: structured outcome once the pipeline concluded
  const [stats, setStats] = useState<Record<string, unknown> | null>(null)
  const [statsFetched, setStatsFetched] = useState(false)
  useEffect(() => {
    if (!hasFinal || statsFetched || working) return
    setStatsFetched(true)
    void window.electronAPI.occ.chatStats(id).then(setStats).catch(() => setStatsFetched(true))
  }, [hasFinal, statsFetched, working, id])
  const showReport = hasFinal && !working && !!stats && Object.keys(stats).length > 0
  // evaluation-first surfaced in the UI: planned criteria + per-criterion
  // PASS/FAIL parsed from the verdict text ("标准1: PASS — …")
  const rawCriteria = stats ? stats['criteria'] : undefined
  const criteriaList: string[] = Array.isArray(rawCriteria) ? rawCriteria.slice(0, 4).map((x) => String(x)) : []
  const finalText = (() => {
    for (let i = log.length - 1; i >= 0; i--) if (log[i].role === 'final') return log[i].text
    return ''
  })()
  const critStatus = (idx: number): 'pass' | 'fail' | 'unknown' => {
    if (!finalText) return 'unknown'
    const re = new RegExp('标准\\s*' + (idx + 1) + '\\s*[:：][^\\n]{0,80}?(PASS|FAIL|未通过|通过)', 'i')
    const m = re.exec(finalText)
    if (!m) return 'unknown'
    return /PASS/i.test(m[1]) || m[1] === '通过' ? 'pass' : 'fail'
  }
  // how many of the planned criteria the verdict confirmed (headline number)
  const critPassed = criteriaList.filter((_, i) => critStatus(i) === 'pass').length
  // the verdict is first-class on the node (written by the orchestrator when
  // it records the routing outcome); the stats fetch stays as the fallback
  // for chats that predate it
  const outcomeOk = node.outcome ? node.outcome === 'success' : (stats?.outcome as string) === 'success'

  // next steps for a finished task: which sub-task's changes to show, and the
  // goal to re-run (gate replies like 允许/拒绝 are decisions, not goals)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const diffTarget = useMemo(() => {
    if (!graph) return null
    const kids = graph.edges.filter((e) => e.source === id).map((e) => e.target)
    const done = kids.filter((k) => {
      const n = graph.nodes[k]
      return !!n && n.status === 'completed' && !!n.workDir && (n.kind === 'fork' || n.kind === 'merge')
    })
    // prefer the newest worker — its copy holds the edits that landed
    const forks = done.filter((k) => graph.nodes[k]?.kind === 'fork')
    return forks[forks.length - 1] ?? done[done.length - 1] ?? null
  }, [graph, id])
  const lastGoal = useMemo(() => {
    const GATE = new Set(['允许', '全部允许', '拒绝', '继续', '取消'])
    for (let i = log.length - 1; i >= 0; i--) {
      const e = log[i]
      if (e.role === 'user' && !GATE.has(e.text.trim())) return e.text
    }
    return ''
  }, [log])
  const actionBtn =
    'rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[11px] text-gray-300 transition-colors hover:border-canvas-accent hover:text-canvas-accent disabled:opacity-40'

  // a finished pipeline whose verdict FAILED must not read "已完成" in green
  const verdictFailed = node.outcome === 'failed' || (showReport && !outcomeOk)
  const headerLabel = verdictFailed ? '未通过验收' : STATUS_LABEL[node.status]
  const headerDot = verdictFailed ? 'bg-red-500' : STATUS_DOT[node.status]
  const headerColor = verdictFailed
    ? 'text-red-400'
    : node.status === 'completed'
      ? 'text-emerald-400'
      : node.status === 'failed'
        ? 'text-red-400'
        : node.status === 'awaiting_input'
          ? 'text-amber-300'
          : node.status === 'running'
            ? 'text-canvas-accent'
            : 'text-gray-500'

  // low zoom: a compact header card keeps a 0.35 view readable instead of
  // showing fragments of shrunken full cards
  if (compact) {
    return (
      <div
        data-node-id={id}
        className={`occ-born flex w-[300px] items-center gap-1.5 rounded-lg border bg-canvas-node/95 px-2.5 py-1.5 shadow-md backdrop-blur ${
          selected ? 'border-canvas-accent' : awaiting ? 'border-amber-500/70' : 'border-canvas-border'
        }`}
      >
        <Handle type="source" position={Position.Right} className="!h-2 !w-2 !border-none !bg-gray-500" />
        <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${headerDot}`} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-gray-200">{displayTitle}</span>
        {working && <span className="shrink-0 text-[10px] tabular-nums text-canvas-accent">⏱ {fmtDur(elapsed)}</span>}
        <span className={`shrink-0 text-[10px] ${headerColor}`}>{headerLabel}</span>
      </div>
    )
  }

  return (
    <div
      data-node-id={id}
      className={`occ-born flex w-[380px] flex-col overflow-hidden rounded-xl border bg-canvas-node/95 shadow-lg backdrop-blur ${
        selected
          ? 'border-canvas-accent shadow-[0_0_18px_rgba(47,129,247,0.35)]'
          : awaiting
            ? 'border-amber-500/70 shadow-[0_0_14px_rgba(251,191,36,0.25)]'
            : 'border-canvas-border'
      }`}
    >
      <Handle type="source" position={Position.Right} className="!h-2 !w-2 !border-none !bg-gray-500" />

      {/* header */}
      <div className="flex items-center gap-2 border-b border-canvas-border px-3 py-2">
        <span className={`inline-block h-2 w-2 shrink-0 rounded-full ${headerDot}`} />
        <span
          className="min-w-0 flex-1 truncate text-[13px] font-semibold text-gray-200"
          onDoubleClick={() => {
            const t = window.prompt('给这个任务起个名字', node.title)
            if (t && t.trim() && t.trim() !== node.title) {
              void window.electronAPI.occ.renameNode(id, t.trim()).then(() => useOccStore.getState().refresh())
            }
          }}
          title="双击可以改名"
        >
          {displayTitle}
        </span>
        <span className={`shrink-0 text-[11px] ${headerColor}`}>{headerLabel}</span>
        <button
          data-occ="conclusions-toggle"
          onClick={() => setConclusionsPref(!conclusionsOnly)}
          title={conclusionsOnly ? '展开全部过程记录（进展、子任务输出）' : '只显示你的消息和最终结论'}
          className={`shrink-0 rounded border px-1.5 py-px text-[11px] transition-colors ${
            conclusionsOnly ? 'border-canvas-accent/50 text-canvas-accent' : 'border-canvas-border text-gray-500 hover:text-gray-300'
          }`}
        >
          {conclusionsOnly ? '查看过程' : '只看结论'}
        </button>
        {working && (
          <button
            className="shrink-0 rounded border border-red-500/40 px-1.5 py-px text-[11px] text-red-400 transition-colors hover:bg-red-500/20"
            onClick={() => void abort(id)}
            title="停止这个任务的所有工作"
          >
            ■ 停止
          </button>
        )}
      </div>

      {/* live run bar: phase stepper (projection of decisions) + elapsed + freshness */}
      {working && (
        <div data-occ="run-stage" className="mx-2 mt-2 rounded-md border border-canvas-accent/25 bg-canvas-accent/5 px-2.5 py-2">
          <div className="flex items-center gap-1" data-occ="phase-stepper" data-phase={proj.phase}>
            {PHASES.map((p, i) => {
              const state = i < proj.index ? 'done' : i === proj.index ? 'active' : 'todo'
              return (
                <div key={p.key} className="flex flex-1 items-center gap-1" title={p.hint}>
                  <span
                    className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
                      state === 'done' ? 'bg-emerald-500/20 text-emerald-300' : state === 'active' ? 'bg-canvas-accent text-white' : 'bg-canvas-border text-gray-500'
                    }`}
                  >
                    {state === 'done' ? '✓' : i + 1}
                  </span>
                  <span className={`text-[11px] ${state === 'active' ? 'font-medium text-canvas-accent' : state === 'done' ? 'text-gray-400' : 'text-gray-600'}`}>
                    {p.label}
                  </span>
                  {i < PHASES.length - 1 && <span className={`h-px flex-1 ${i < proj.index ? 'bg-emerald-500/50' : 'bg-canvas-border'}`} />}
                </div>
              )
            })}
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-canvas-accent" />
            <span className="min-w-0 flex-1 truncate text-[12px] text-gray-200">{stageLabel}</span>
            {proj.round > 1 && <span className="shrink-0 text-[11px] text-gray-500" title="验收没过后继续修改的轮次">第 {proj.round} 轮</span>}
            <span className="shrink-0 text-[11px] tabular-nums text-gray-400" title="本次运行已用时">⏱ {fmtDur(elapsed)}</span>
            {failovers > 0 && (
              <span className="shrink-0 text-[11px] text-amber-400" title="模型调用失败后已自动切换备用模型">
                已换模型重试 {failovers} 次
              </span>
            )}
            <span className={`shrink-0 text-[11px] ${sinceEvent > 90_000 ? 'text-amber-400' : 'text-gray-500'}`}>
              {sinceEvent > 3000 ? `最近进展 ${fmtDur(sinceEvent)}前` : '进行中'}
            </span>
          </div>
        </div>
      )}

      {/* working sub-tasks, each carrying its own live output */}
      {liveChildren.length > 0 && (
        <div data-occ="live-subtasks" className="mx-2 mt-1.5 space-y-1">
          {liveChildren.map((c) => (
            <div key={c.id} className="rounded-md border border-canvas-border bg-canvas-bg/50 px-2 py-1.5" title={c.text || c.title}>
              <div className="flex items-center gap-1.5">
                <span className="inline-block h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-canvas-accent" />
                <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-gray-300">子任务 · {c.title}</span>
              </div>
              {c.text && <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-gray-500">{c.text.slice(-220)}<span className="animate-pulse text-canvas-accent">▍</span></p>}
            </div>
          ))}
        </div>
      )}

      {/* acceptance report card — the moat, made visible */}
      {showReport && (
        <div className={`mx-2 mb-1 rounded-lg border px-2.5 py-2 ${outcomeOk ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-red-500/40 bg-red-500/10'}`}>
          <div className="mb-1 flex items-center gap-1.5">
            <span className={`text-[13px] font-semibold ${outcomeOk ? 'text-emerald-300' : 'text-red-300'}`}>
              {outcomeOk ? '✅ 任务完成 · 验收通过' : '❌ 任务未完成 · 验收未通过'}
            </span>
            <div className="flex-1" />
            {typeof stats?.fitness === 'number' && (
              <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-gray-300" title="验收员给出的完成度评分（0–1）">
                完成度 {Math.round(Number(stats.fitness) * 100)}%
              </span>
            )}
          </div>
          <p className="mb-1 text-[11px] leading-relaxed text-gray-400">
            {outcomeOk
              ? '独立的验收检查已逐条确认结果，改动已经写进你的项目文件夹。'
              : criteriaList.length > 0
                ? `定好的 ${criteriaList.length} 条验收标准里，${critPassed} 条确认通过。可以「再试一次」，或在下方补充更具体的指令。`
                : '验收员认为还没有完全达到目标。可以「再试一次」，或在下方补充更具体的指令。'}
          </p>
          <div className="flex flex-wrap gap-1">
            {stats?.fastPath ? (
              <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-gray-400" title="简单任务走的是快速通道：一次完成 + 语法检查">⚡ 快速通道</span>
            ) : (
              <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-gray-400" title="执行了几轮、拆了几个子任务">🔁 {Number(stats?.rounds ?? 1)} 轮 · {Number(stats?.workers ?? 0)} 个子任务</span>
            )}
            <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-gray-400" title="模型用量（token），越少越省">用量 {Math.round(Number(stats?.tokens ?? tokens) / 1000)}k</span>
            {trailText && (
              <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-gray-400" title="这次运行走过的阶段（来自编排器的结构化决策记录，不是猜的）">
                阶段 {trailText}{trail && trail.round > 1 ? ` · ${trail.round} 轮` : ''}
              </span>
            )}
            {stats?.verified ? <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-emerald-400" title="由独立的验收步骤复核过，不只是 worker 自称完成">🔎 已独立验收</span> : null}
            {stats?.jevAccepted ? <span className="rounded-sm bg-canvas-bg px-1.5 py-px text-[11px] text-canvas-accent" title="本地小模型做了快速筛查">⚡ 本地快筛</span> : null}
          </div>
          {criteriaList.length > 0 && (
            <div data-occ="criteria-report" className="mt-1.5 space-y-1 border-t border-canvas-border/60 pt-1.5">
              <p className="text-[11px] text-gray-500">验收标准（开工前就定好的）</p>
              {criteriaList.map((c, i) => {
                const st = critStatus(i)
                return (
                  <div key={i} data-occ="criterion-item" className="flex items-start gap-1.5">
                    <span
                      className={`mt-px shrink-0 text-[11px] ${
                        st === 'pass' ? 'text-emerald-400' : st === 'fail' ? 'text-red-400' : 'text-gray-600'
                      }`}
                    >
                      {st === 'pass' ? '✓' : st === 'fail' ? '✗' : '·'}
                    </span>
                    <span className="text-[11px] leading-relaxed text-gray-400">{c}</span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      )}

      {/* next steps: what a person can do now that the task is finished */}
      {showReport && (
        <div data-occ="next-steps" className="mx-2 mb-1 flex flex-wrap gap-1.5">
          {diffTarget && (
            <button className={actionBtn} title="看看这个任务改了项目里的哪些文件" onClick={() => void useOccStore.getState().showDiff(diffTarget)}>
              📄 查看改动
            </button>
          )}
          {!outcomeOk && lastGoal && (
            <button className={actionBtn} title="用同样的目标再执行一次" onClick={() => send(lastGoal)}>
              🔁 再试一次
            </button>
          )}
          <button className={actionBtn} title="在下方输入补充要求或追问" onClick={() => inputRef.current?.focus()}>
            💬 继续追问
          </button>
        </div>
      )}

      {/* gate reply bar: permission / budget asks are answered with one click */}
      {awaiting && (isPermAsk || isBudgetAsk) && (
        <div className="mx-2 mt-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2.5 py-2">
          <p className="mb-1 text-[12px] font-medium text-amber-300" data-occ="awaiting-reason">
            {isPermAsk
              ? `🔐 想写入文件 / 运行命令，等你点头${sinceEvent > 3000 ? `（已等待 ${fmtDur(sinceEvent)}）` : ''}`
              : `💰 模型用量到了你设的上限，等你决定${sinceEvent > 3000 ? `（已等待 ${fmtDur(sinceEvent)}）` : ''}`}
          </p>
          <div className="flex gap-1.5">
            {gateReplies.map((r) => (
              <button
                key={r}
                className={`rounded-md px-2.5 py-1 text-[12px] transition-colors ${
                  r === '拒绝' || r === '取消'
                    ? 'border border-red-500/40 text-red-300 hover:bg-red-500/20'
                    : 'bg-amber-500/20 text-amber-100 hover:bg-amber-500/30'
                }`}
                onClick={() => send(r)}
              >
                {r}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* messages */}
      <div ref={scrollRef} className="flex h-[280px] flex-col gap-1.5 overflow-y-auto p-2">
        {log.length === 0 && (
          <div className="flex h-full flex-col items-center justify-center px-3 text-center">
            <p className="text-[14px] font-medium text-gray-200">告诉它你想完成什么</p>
            <p className="mt-1.5 text-[12px] leading-relaxed text-gray-500">
              它会自动拆解任务、分头执行，最后由独立验收检查结果
            </p>
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {QUICK_ACTIONS.map((q) => (
                <button
                  key={q.label}
                  onClick={() => { setInput(q.label); }}
                  className="rounded-full border border-canvas-border px-2.5 py-1 text-[11px] text-gray-400 transition-colors hover:border-canvas-accent hover:text-canvas-accent"
                >
                  {q.icon} {q.label}
                </button>
              ))}
            </div>
          </div>
        )}
        <ChatLog log={log} conclusionsOnly={conclusionsOnly} expandedTurns={expandedTurns} onToggleTurn={toggleTurn} />
        {/* typing indicator */}
        {showTyping && (
          <div className="flex items-center gap-1.5 px-2 py-1">
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-canvas-accent" />
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-canvas-accent" style={{ animationDelay: '150ms' }} />
            <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-canvas-accent" style={{ animationDelay: '300ms' }} />
            <span className="ml-1 text-[11px] text-gray-500">{stageLabel}</span>
          </div>
        )}
      </div>

      {/* error recovery bar — an aborted chat that already has a verdict
          concluded before the stop landed; there is nothing to retry */}
      {!working && (node.status === 'failed' || (node.status === 'aborted' && !log.some((e) => e.role === 'final'))) && log.length > 0 && (() => {
        const lastUser = [...log].reverse().find((e) => e.role === 'user')
        if (!lastUser) return null
        return (
          <div className="mx-2 mb-1 flex items-center gap-1.5 rounded-lg border border-orange-500/30 bg-orange-500/5 px-2.5 py-1.5">
            <span className="text-[12px] text-orange-300">{node.status === 'aborted' ? '任务已停止' : '任务失败，可以重试'}</span>
            <div className="flex-1" />
            <button
              className="rounded-md bg-orange-500/20 px-2.5 py-1 text-[12px] text-orange-200 transition-colors hover:bg-orange-500/30"
              onClick={() => send(lastUser.text)}
            >
              ↻ 再试一次
            </button>
            <button
              className="rounded-md border border-canvas-border px-2 py-0.5 text-[10px] text-gray-400 transition-colors hover:bg-canvas-border"
              onClick={() => useOccStore.setState({ error: null })}
            >
              忽略
            </button>
          </div>
        )
      })()}

      {/* input */}
      <div className="flex items-end gap-1.5 border-t border-canvas-border p-2">
        <textarea
          ref={inputRef}
          className="h-[46px] min-w-0 flex-1 resize-none rounded-lg border border-canvas-border bg-canvas-bg px-2.5 py-2 text-[13px] text-gray-200 outline-none transition-colors placeholder:text-gray-600 focus:border-canvas-accent"
          placeholder={
            awaiting
              ? isPermAsk || isBudgetAsk
                ? '或直接输入：允许 / 全部允许 / 拒绝'
                : '需要你的回复…'
              : working
                ? '任务执行中…结束后可以继续追问'
                : '描述你想完成的事…（回车发送，Shift+回车换行）'
          }
          value={input}
          disabled={working}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
          }}
        />
        <button
          className={`shrink-0 rounded-lg px-3 py-2 text-[13px] font-medium transition-all ${
            input.trim() && !working
              ? 'bg-canvas-accent text-white hover:brightness-110 active:scale-95'
              : 'bg-canvas-border text-gray-500'
          }`}
          disabled={working || !input.trim()}
          onClick={() => send()}
          title="发送（回车）"
        >
          {working ? '执行中' : '发送'}
        </button>
      </div>
    </div>
  )
}
