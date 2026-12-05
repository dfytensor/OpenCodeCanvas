// "Needs me" tray (bottom-right): derived from graph state, ordered by
// urgency — things waiting on the user first, failures next, fresh finishes
// last. Waiting / failed items STAY until handled; finishes auto-dismiss.
// The old toast stack said "已完成" in green for every final, including
// verdicts that failed — the tray reads the first-class outcome instead.
import { useEffect, useRef, useState } from 'react'
import type { NodeID, SessionNode } from '../../shared/types'
import { useOccStore } from '../store/occStore'

type Tone = 'amber' | 'red' | 'emerald' | 'gray'

interface TrayItem {
  key: string
  chatId: NodeID
  text: string
  tone: Tone
  sticky: boolean
}

const TONE_STYLE: Record<Tone, string> = {
  amber: 'border-amber-500/50 bg-amber-500/15 text-amber-100',
  red: 'border-red-500/50 bg-red-500/15 text-red-100',
  emerald: 'border-emerald-500/50 bg-emerald-500/15 text-emerald-100',
  gray: 'border-canvas-border bg-canvas-node/90 text-gray-300'
}

const TONE_ICON: Record<Tone, string> = { amber: '🙋', red: '❗', emerald: '✅', gray: '■' }
const TONE_RANK: Record<Tone, number> = { amber: 0, red: 1, emerald: 2, gray: 3 }

function titleOf(n: SessionNode): string {
  if (!/^chat-[a-z0-9]{3,8}$/i.test(n.title)) return n.title
  const log = useOccStore.getState().chats[n.id]
  const first = (log?.find((e) => e.role === 'user')?.text ?? '').split('\n').map((s) => s.trim()).find((s) => s.length > 0)
  return first ? first.slice(0, 40) : '未命名任务'
}

export function Toasts(): React.ReactElement | null {
  const graph = useOccStore((s) => s.graph)
  const requestFocus = useOccStore((s) => s.requestFocus)
  const [transient, setTransient] = useState<TrayItem[]>([])
  const [acked, setAcked] = useState<Set<string>>(new Set())
  const prev = useRef(new Map<string, string>())
  const seq = useRef(0)

  const rootChats = graph
    ? Object.values(graph.nodes).filter((n) => n.kind === 'root' && n.parents.length === 0)
    : []

  // lifecycle/outcome transitions → transient notifications (history on first sight is silent).
  // Timers are deliberately NOT cleared on re-run: they read the live store when
  // they fire, and clearing them on every graph tick would swallow the notice.
  useEffect(() => {
    if (!graph) return
    const chats = Object.values(graph.nodes).filter((n) => n.kind === 'root' && n.parents.length === 0)
    const next = new Map<string, string>()
    const emit = (chatId: NodeID, tone: Tone, text: string): void => {
      setTransient((xs) => [...xs.slice(-3), { key: `t-${++seq.current}`, chatId, text, tone, sticky: false }])
      if (tone === 'red') void window.electronAPI.occ.flash()
    }
    for (const n of chats) {
      const sig = `${n.status}|${n.outcome ?? ''}`
      const p = prev.current.get(n.id)
      next.set(n.id, sig)
      if (p === undefined || p === sig) continue
      const title = titleOf(n)
      if (n.status === 'awaiting_input') {
        void window.electronAPI.occ.flash()
      } else if (n.status === 'completed' && !p.startsWith('completed|')) {
        // the outcome is written a moment after the final — decide the tone once,
        // when it has landed (the completed→completed|success tick must not re-fire)
        const id = n.id
        setTimeout(() => {
          const cur = useOccStore.getState().graph?.nodes[id]
          if (!cur || cur.status !== 'completed') return
          if (cur.outcome === 'success') emit(id, 'emerald', `「${title}」已完成，验收通过`)
          else if (cur.outcome === 'failed') emit(id, 'red', `「${title}」跑完了，但没通过验收`)
          else emit(id, 'gray', `「${title}」已结束`)
        }, 2000)
      } else if (n.status === 'failed') {
        emit(n.id, 'red', `「${title}」失败了`)
      } else if (n.status === 'aborted' && p.startsWith('running')) {
        emit(n.id, 'gray', `「${title}」已停止`)
      }
    }
    prev.current = next
  }, [graph])

  // transient items auto-dismiss
  useEffect(() => {
    if (transient.length === 0) return
    const t = setTimeout(() => setTransient((xs) => xs.slice(1)), 8000)
    return () => clearTimeout(t)
  }, [transient])

  // sticky items live in the graph: waiting on the user, or finished-but-failed
  const sticky: TrayItem[] = []
  for (const n of rootChats) {
    if (n.status === 'awaiting_input') {
      const key = `${n.id}:await:${n.updatedAt}`
      if (!acked.has(key)) sticky.push({ key, chatId: n.id, text: `「${titleOf(n)}」等你确认`, tone: 'amber', sticky: true })
    } else if (n.status === 'completed' && n.outcome === 'failed') {
      const key = `${n.id}:fail:${n.outcomeAt ?? ''}`
      if (!acked.has(key)) sticky.push({ key, chatId: n.id, text: `「${titleOf(n)}」未通过验收`, tone: 'red', sticky: true })
    } else if (n.status === 'failed') {
      const key = `${n.id}:err:${n.updatedAt}`
      if (!acked.has(key)) sticky.push({ key, chatId: n.id, text: `「${titleOf(n)}」失败了`, tone: 'red', sticky: true })
    }
  }

  const items = [...sticky, ...transient].sort((a, b) => Number(b.sticky) - Number(a.sticky) || TONE_RANK[a.tone] - TONE_RANK[b.tone])
  if (items.length === 0) return null

  const dismiss = (it: TrayItem): void => {
    if (it.sticky) setAcked((s) => new Set(s).add(it.key))
    else setTransient((xs) => xs.filter((x) => x.key !== it.key))
  }

  return (
    <div data-occ="tray" className="absolute bottom-3 right-3 z-40 flex w-72 flex-col gap-1.5">
      {sticky.length > 0 && (
        <div className="px-1 text-[11px] font-medium text-gray-400">需要你处理 · {sticky.length}</div>
      )}
      {items.map((t) => (
        <div
          key={t.key}
          className={`flex items-start gap-2 rounded-lg border px-3 py-2 shadow-xl backdrop-blur ${TONE_STYLE[t.tone]}`}
        >
          <button
            className="min-w-0 flex-1 text-left text-[12px] leading-relaxed"
            onClick={() => { requestFocus(t.chatId); dismiss(t) }}
            title="点击定位到这个任务"
          >
            <span className="mr-1">{TONE_ICON[t.tone]}</span>
            {t.text}
          </button>
          <button
            className="shrink-0 text-[11px] opacity-60 transition-opacity hover:opacity-100"
            onClick={() => dismiss(t)}
            title="知道了（任务本身不变）"
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  )
}
