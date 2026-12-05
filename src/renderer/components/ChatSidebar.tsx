// Collapsible left panel listing every chat in the project — status, tokens,
// one-click focus, status filters and the long-age "收纳已完成" batch action.
import { useState } from 'react'
import { useOccStore } from '../store/occStore'

const DOT: Record<string, string> = {
  running: 'bg-canvas-accent occ-breathe',
  awaiting_input: 'bg-amber-400 occ-blink',
  completed: 'bg-emerald-500',
  failed: 'bg-red-500',
  aborted: 'bg-orange-500',
  draft: 'bg-gray-500',
  provisioning: 'bg-blue-400 occ-breathe',
  frozen: 'bg-slate-400',
  archived: 'bg-slate-600'
}

type Filter = 'all' | 'active' | 'done' | 'unverified' | 'dormant'

const ACTIVE = new Set(['running', 'awaiting_input', 'provisioning', 'draft'])
const DORMANT = new Set(['frozen', 'archived'])
// "finished" is two different things to a reader: the goal held, or it didn't
const isDone = (n: { status: string; outcome?: string }): boolean => n.status === 'completed' && n.outcome !== 'failed'
const isUnverified = (n: { status: string; outcome?: string }): boolean => n.status === 'completed' && n.outcome === 'failed'

export function ChatSidebar(): React.ReactElement | null {
  const open = useOccStore((s) => s.sidebarOpen)
  const graph = useOccStore((s) => s.graph)
  const requestFocus = useOccStore((s) => s.requestFocus)
  const createChat = useOccStore((s) => s.createChat)
  const freeze = useOccStore((s) => s.freeze)
  const unfreeze = useOccStore((s) => s.unfreeze)
  const freezeMany = useOccStore((s) => s.freezeMany)
  const focusNode = useOccStore((s) => s.focusNode)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  if (!open || !graph) return null

  const all = Object.values(graph.nodes).filter((n) => n.kind === 'root' && n.parents.length === 0)
  const counts: Record<Filter, number> = {
    all: all.length,
    active: all.filter((n) => ACTIVE.has(n.status)).length,
    done: all.filter(isDone).length,
    unverified: all.filter(isUnverified).length,
    dormant: all.filter((n) => DORMANT.has(n.status)).length
  }
  const chats = all
    .filter((n) =>
      filter === 'all' ? true : filter === 'active' ? ACTIVE.has(n.status) : filter === 'done' ? isDone(n) : filter === 'unverified' ? isUnverified(n) : DORMANT.has(n.status)
    )
    .filter((n) => !query || n.title.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))

  // batch: freeze every completed chat (reversible; leaves the canvas)
  const completedReady = all.filter((n) => n.status === 'completed')
  const batchFreeze = (): void => {
    if (completedReady.length === 0) return
    const ok = window.confirm(`把 ${completedReady.length} 个已完成的任务从画布收起来？\n它们不会被删除，随时可以在「任务列表 → 已收纳」里恢复。`)
    if (ok) void freezeMany(completedReady.map((n) => n.id))
  }

  const FILTERS: Array<[Filter, string]> = [
    ['all', '全部'],
    ['active', '进行中'],
    ['done', '已完成'],
    ['unverified', '未通过'],
    ['dormant', '已收纳']
  ]

  return (
    <div data-occ="chat-sidebar" className="absolute left-3 top-[84px] z-20 flex max-h-[70%] w-72 flex-col overflow-hidden rounded-lg border border-canvas-border bg-canvas-node/95 shadow-xl backdrop-blur">
      <div className="flex items-center gap-2 border-b border-canvas-border px-3 py-2">
        <span className="text-[12px] font-semibold text-gray-300">任务列表 · {counts.all}</span>
        <div className="flex-1" />
        <button
          className="rounded px-1.5 text-[13px] text-gray-400 transition-colors hover:text-canvas-accent"
          onClick={() => void createChat().then((id) => { if (id) requestFocus(id) })}
          title="新建任务"
        >
          ＋
        </button>
      </div>
      <div className="border-b border-canvas-border px-2 py-1.5">
        <input
          className="w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
          placeholder="搜索任务…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <div className="flex gap-1 border-b border-canvas-border px-2 py-1.5">
        {FILTERS.map(([k, label]) => (
          <button
            key={k}
            data-occ={'sidebar-filter-' + k}
            onClick={() => setFilter(k)}
            className={`rounded-md px-1.5 py-0.5 text-[11px] transition-colors ${
              filter === k ? 'bg-canvas-accent/20 text-canvas-accent' : 'text-gray-500 hover:bg-canvas-border hover:text-gray-300'
            }`}
          >
            {label} {counts[k]}
          </button>
        ))}
      </div>
      {completedReady.length > 0 && (
        <div className="border-b border-canvas-border px-2 py-1.5">
          <button
            data-occ="freeze-completed"
            onClick={batchFreeze}
            title="把已完成的任务从画布收起来（随时可以恢复）"
            className="w-full rounded-md border border-canvas-border px-2 py-1 text-[11px] text-gray-400 transition-colors hover:border-slate-400 hover:text-slate-200"
          >
            📦 收起已完成的任务（{completedReady.length}）
          </button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {chats.length === 0 && (
          <p className="px-2 py-3 text-center text-[11px] text-gray-600">
            {query ? '没有匹配的任务' : filter === 'done' ? '还没有已完成的任务' : filter === 'unverified' ? '没有未通过的任务' : filter === 'dormant' ? '没有收起的任务' : '还没有任务 — 点 ＋ 新建'}
          </p>
        )}
        {chats.map((c) => {
          const active = focusNode === c.id
          const freezable = c.status === 'completed' || c.status === 'running' || c.status === 'aborted'
          const isFrozen = c.status === 'frozen'
          return (
            <div
              key={c.id}
              data-occ="chat-list-item"
              data-node-id={c.id}
              className={`group mb-1 flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-canvas-border ${
                active ? 'bg-canvas-accent/15' : ''
              }`}
              onClick={() => requestFocus(c.id)}
            >
              <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${isUnverified(c) ? 'bg-red-500' : (DOT[c.status] ?? 'bg-gray-500')}`} />
              <span className="min-w-0 flex-1 truncate text-[12px] text-gray-300">{c.title}</span>
              {isUnverified(c) && <span className="shrink-0 text-[11px] text-red-400">未通过</span>}
              {(freezable || isFrozen) && (
                <button
                  data-occ={isFrozen ? 'unfreeze-chat' : 'freeze-chat'}
                  className="shrink-0 text-[11px] text-gray-600 opacity-0 transition-opacity hover:text-slate-300 group-hover:opacity-100"
                  title={isFrozen ? '恢复到画布' : '从画布收起（可恢复）'}
                  onClick={(e) => {
                    e.stopPropagation()
                    void (isFrozen ? unfreeze(c.id) : freeze(c.id))
                  }}
                >
                  {isFrozen ? '📦 恢复' : '收起'}
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
