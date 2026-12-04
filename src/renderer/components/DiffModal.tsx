// Full-screen overlay viewer for a node's workspace diff (snapshot → copy).
// Lines are colour-coded the way people expect from diff viewers: green added,
// red removed, blue hunk headers — plus one sentence saying what this IS.
import { useOccStore } from '../store/occStore'

function lineClass(l: string): string {
  if (l.startsWith('+++') || l.startsWith('---')) return 'text-gray-500'
  if (l.startsWith('@@')) return 'text-canvas-accent'
  if (l.startsWith('+')) return 'text-emerald-300'
  if (l.startsWith('-')) return 'text-red-300'
  if (l.startsWith('diff ')) return 'text-gray-200 font-medium'
  return 'text-gray-400'
}

export function DiffModal(): React.ReactElement | null {
  const diffNode = useOccStore((s) => s.diffNode)
  const diffText = useOccStore((s) => s.diffText)
  const graph = useOccStore((s) => s.graph)
  const closeDiff = useOccStore((s) => s.closeDiff)
  if (!diffNode) return null
  const title = graph?.nodes[diffNode]?.title ?? diffNode
  const loading = diffText === 'loading…'
  const empty = !loading && (!diffText || diffText.startsWith('(没有改动') || diffText.startsWith('(no changes'))
  const lines = loading || empty ? [] : diffText.split('\n')

  return (
    <div
      data-occ="diff-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-8"
      onClick={closeDiff}
    >
      <div
        className="flex max-h-full w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-canvas-border bg-canvas-node shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-canvas-border px-4 py-2">
          <span className="text-[13px] font-semibold text-gray-200">📄 改动内容 — {title}</span>
          <div className="flex-1" />
          <button className="text-[13px] text-gray-500 transition-colors hover:text-gray-300" onClick={closeDiff} title="关闭">✕ 关闭</button>
        </div>
        <p className="border-b border-canvas-border px-4 py-1.5 text-[11px] text-gray-500">
          <span className="text-emerald-300">绿色</span> 是新增的行，<span className="text-red-300">红色</span> 是删掉的行。这是子任务在隔离副本里做的改动，验收通过后写回项目文件夹。
        </p>
        {loading ? (
          <p className="p-4 text-[12px] text-gray-500">读取中…</p>
        ) : empty ? (
          <p className="p-4 text-[12px] text-gray-500">这个工作区没有改动。</p>
        ) : (
          <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-[12px] leading-relaxed">
            {lines.map((l, i) => (
              <div key={i} className={lineClass(l)}>{l || ' '}</div>
            ))}
          </pre>
        )}
      </div>
    </div>
  )
}
