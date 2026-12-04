import { useEffect, useRef, useState } from 'react'
import { useOccStore } from '../store/occStore'

const KIND_COLOR: Record<string, string> = {
  node: 'text-gray-300',
  edge: 'text-canvas-fork',
  server: 'text-emerald-400',
  error: 'text-red-400'
}

// §9.10 the growth of the graph as a text stream. Collapsible: a reader only
// needs it when they wonder "is anything happening?"; most of the time the
// task card's run bar already says so.
export function EventStream(): React.ReactElement {
  const log = useOccStore((s) => s.eventLog)
  const bottomRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(true)

  useEffect(() => {
    if (!open) return
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [log.length, open])

  return (
    <div
      data-occ="event-stream"
      className={`absolute bottom-3 left-3 z-10 flex w-80 flex-col overflow-hidden rounded-md border border-canvas-border bg-canvas-bg/90 backdrop-blur ${open ? 'max-h-44' : ''}`}
    >
      <button
        className="flex w-full items-center gap-1.5 border-b border-canvas-border px-2 py-1 text-left text-[11px] font-medium text-gray-500 transition-colors hover:text-gray-300"
        onClick={() => setOpen((v) => !v)}
        title={open ? '收起' : '展开'}
      >
        <span className="text-gray-600">{open ? '▾' : '▸'}</span>
        实时动态
        {log.length > 0 && <span className="ml-auto text-gray-600">{log.length}</span>}
      </button>
      {open && (
        <div className="min-h-0 flex-1 overflow-y-auto px-2 py-1">
          {log.length === 0 ? (
            <p className="py-2 text-center text-[11px] text-gray-600">暂无动态 — 新建一个任务后，这里会显示它在做什么</p>
          ) : (
            log.slice(-40).map((e) => (
              <div key={e.id} className="flex gap-1.5 py-px text-[11px] leading-relaxed">
                <span className="shrink-0 text-gray-600">{e.time}</span>
                <span className={KIND_COLOR[e.kind] ?? 'text-gray-300'}>{e.text}</span>
              </div>
            ))
          )}
          <div ref={bottomRef} />
        </div>
      )}
    </div>
  )
}
