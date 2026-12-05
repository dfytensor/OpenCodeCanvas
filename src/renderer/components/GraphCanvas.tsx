import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  useReactFlow,
  type Edge,
  type Node
} from '@xyflow/react'
import { OccNode } from './OccNode'
import { ChatNode } from './ChatNode'
import { EventStream } from './EventStream'
import { ContextMenu, type MenuEntry } from './ContextMenu'
import { useOccStore } from '../store/occStore'
import { layoutGraph, pinnedPosition, pinPosition, tidyLayout } from '../lib/layout'
import type { GraphEdge, SessionNode } from '../../shared/types'

const nodeTypes = { occ: OccNode, chat: ChatNode }

// §9.6 edge semantics: fork = violet dashed lineage, inherit = blue flowing,
// merge = green convergence. Technical edge labels ("extract", "context
// source") are not shown — the help panel explains the three line styles.
function edgeStyle(e: GraphEdge): Edge {
  const base: Edge = { id: e.id, source: e.source, target: e.target }
  if (e.kind === 'fork') {
    return { ...base, animated: false, style: { stroke: '#a371f7', strokeWidth: 2, strokeDasharray: '6 4' } }
  }
  if (e.kind === 'inherit') {
    return { ...base, animated: true, style: { stroke: '#2f81f7', strokeWidth: 1.5 } }
  }
  return { ...base, animated: true, style: { stroke: '#22c55e', strokeWidth: 2.5 } }
}

export function GraphCanvas(): React.ReactElement {
  const graph = useOccStore((s) => s.graph)
  const project = useOccStore((s) => s.project)
  const createChat = useOccStore((s) => s.createChat)
  const rf = useReactFlow()
  const menuPos = useRef({ x: 400, y: 300 })
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const showDormant = useOccStore((s) => s.showDormant)
  const setShowDormant = useOccStore((s) => s.setShowDormant)

  const { flowNodes, flowEdges } = useMemo(() => {
    if (!graph) return { flowNodes: [] as Node[], flowEdges: [] as Edge[] }
    const positions = layoutGraph(graph)
    // long-age projects: frozen/archived chats leave the canvas by default;
    // the 📦 toggle (or focusing one from the sidebar) brings them back
    const visible = Object.values(graph.nodes).filter(
      (n) => showDormant || (n.status !== 'frozen' && n.status !== 'archived')
    )
    const visibleIds = new Set(visible.map((n) => n.id))
    const flowNodes: Node[] = visible.map((n: SessionNode) => {
      const pinned = pinnedPosition(graph.projectId, n.id) ?? positions.get(n.id)!
      pinPosition(graph.projectId, n.id, pinned)
      return {
        id: n.id,
        type: n.parents.length === 0 && n.kind === 'root' ? 'chat' : 'occ',
        position: pinned,
        data: { node: n }
      }
    })
    const flowEdges: Edge[] = graph.edges
      .filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target))
      .map(edgeStyle)
    return { flowNodes, flowEdges }
  }, [graph, showDormant])

  // first view per project: land on the newest active chat instead of fitting
  // a 100+ node map into a wall of thumbnails. New nodes appearing later never
  // move the camera — the eye must keep its target (§9.2).
  const projectId = graph?.projectId
  useEffect(() => {
    if (!graph || !projectId) return
    const roots = Object.values(graph.nodes).filter(
      (n) => n.kind === 'root' && n.parents.length === 0 && n.status !== 'frozen' && n.status !== 'archived'
    )
    const newest = roots.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    const target = newest.find((n) => n.status === 'running' || n.status === 'awaiting_input') ?? newest[0]
    // nodes may not be registered with React Flow yet right after mount —
    // retry before falling back to fitView (which would show the 100+ map wall)
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const place = (): void => {
      const node = target ? rf.getNode(target.id) : undefined
      if (node) {
        rf.setCenter(node.position.x + 190, node.position.y + 150, { zoom: 0.85, duration: 0 })
        return
      }
      if (tries++ < 14) {
        timer = setTimeout(place, 150)
        return
      }
      if (Object.keys(graph.nodes).length > 0) rf.fitView({ padding: 0.3 })
    }
    timer = setTimeout(place, 120)
    return () => {
      if (timer) clearTimeout(timer)
    }
    // once per project open; graph identity changes must not move the camera
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, rf])

  // one-shot focus requests (e.g. "N awaiting input" badge) pan to the node
  const focusNode = useOccStore((s) => s.focusNode)
  useEffect(() => {
    if (!focusNode) return
    const n = rf.getNode(focusNode)
    if (n) {
      rf.setCenter(n.position.x + 190, n.position.y + 150, {
        zoom: Math.max(rf.getZoom(), 0.85),
        duration: 500
      })
      useOccStore.setState({ focusNode: null })
      return
    }
    const target = graph?.nodes[focusNode]
    if (!target) {
      useOccStore.setState({ focusNode: null })
      return
    }
    // hidden dormant node → reveal the layer and retry on the next pass
    if (!showDormant && (target.status === 'frozen' || target.status === 'archived')) {
      useOccStore.getState().setShowDormant(true)
      return
    }
    // node exists in the graph but is not mounted yet — keep the request; the
    // effect re-runs when the node list updates (a fresh chat mounts a frame later)
  }, [focusNode, rf, showDormant, graph, flowNodes])

  if (!graph || !project) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center">
          <div className="text-lg font-medium text-gray-400">还没有打开项目</div>
          <div className="mt-1 text-sm text-gray-600">点击右上角「打开项目」，选一个文件夹开始</div>
        </div>
      </div>
    )
  }

  const runningTasks = Object.values(graph.nodes).filter(
    (n) => (n.status === 'running' || n.status === 'awaiting_input') && n.kind === 'root' && n.parents.length === 0
  ).length
  const runningSubs = Object.values(graph.nodes).filter(
    (n) => n.status === 'running' && !(n.kind === 'root' && n.parents.length === 0)
  ).length
  const dormantCount = Object.values(graph.nodes).filter(
    (n) => n.status === 'frozen' || n.status === 'archived'
  ).length

  const totalTok = Object.values(graph.nodes).reduce(
    (a, n) => a + (n.tokenUsage?.input ?? 0) + (n.tokenUsage?.output ?? 0),
    0
  )

  const paneMenuItems = (): MenuEntry[] => [
    {
      id: 'new-chat',
      label: '在这里新建任务',
      icon: '💬',
      onSelect: () => {
        const screen = menuPos.current
        const pos = rf.screenToFlowPosition({ x: screen.x, y: screen.y })
        void createChat().then((id) => {
          if (!id) return
          pinPosition(graph.projectId, id, { x: pos.x - 180, y: pos.y - 160 })
          void useOccStore.getState().refresh()
        })
      }
    }
  ]

  // 整理: full re-arrange — chats and their subtrees flow into clean rows
  const tidyCanvas = (): void => {
    tidyLayout(graph)
    void useOccStore.getState().refresh().then(() => {
      // cap the zoom: fit the whole 100+ chat grid and it collapses into
      // unreadable thumbnails — show a readable slice, MiniMap has the overview
      setTimeout(() => rf.fitView({ padding: 0.2, duration: 500, minZoom: 0.35 }), 60)
    })
  }

  return (
    <div
      className="relative h-full w-full"
      onContextMenu={(e) => {
        e.preventDefault()
        menuPos.current = { x: e.clientX, y: e.clientY }
        setMenu({ x: e.clientX, y: e.clientY })
      }}
      onClick={() => setMenu(null)}
    >
      {/* canvas tools: tidy + dormant-layer toggle */}
      <div className="absolute left-3 top-3 z-20 flex gap-1.5">
        <button
          data-occ="tidy-canvas"
          onClick={tidyCanvas}
          title="整理画布：把每个任务和它的子任务排成整齐的几列（拖动可微调）"
          className="rounded-lg border border-canvas-border bg-canvas-node/90 px-2.5 py-1 text-[12px] text-gray-300 shadow-lg backdrop-blur transition-colors hover:bg-canvas-node hover:text-gray-100"
        >
          ⇲ 整理
        </button>
        <button
          data-occ="show-dormant"
          onClick={() => setShowDormant(!showDormant)}
          title={showDormant ? '隐藏已收纳的任务' : '显示已收纳的任务（完成的任务可以收起来，画布更清爽）'}
          className={`rounded-lg border px-2.5 py-1 text-[12px] shadow-lg backdrop-blur transition-colors ${
            showDormant
              ? 'border-canvas-accent/50 bg-canvas-accent/15 text-canvas-accent'
              : 'border-canvas-border bg-canvas-node/90 text-gray-400 hover:text-gray-100'
          }`}
        >
          📦 已收纳{dormantCount > 0 ? ' ' + dormantCount : ''}
        </button>
      </div>

      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        onNodeDragStop={(_e, node) => pinPosition(graph.projectId, node.id, node.position)}
        minZoom={0.08}
        maxZoom={2.5}
        nodesConnectable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={26} size={1.2} color="#1b2230" />
        <Controls className="!border !border-canvas-border !rounded-lg" showInteractive={false} />
        {/* the mini map only earns its corner once the canvas is big enough to get lost in */}
        {flowNodes.length > 10 && (
          <MiniMap
            pannable
            zoomable
            nodeColor={(n) => {
              const node = (n.data as { node?: SessionNode })?.node
              if (!node) return '#2f81f7'
              if (node.kind === 'root') return '#a371f7'
              if (node.status === 'running') return '#2f81f7'
              if (node.status === 'awaiting_input') return '#fbbf24'
              if (node.status === 'completed') return node.outcome === 'failed' ? '#ef4444' : '#10b981'
              if (node.status === 'failed') return '#ef4444'
              if (node.status === 'frozen') return '#94a3b8'
              if (node.status === 'archived') return '#475569'
              return '#6b7280'
            }}
            maskColor="rgba(13,17,23,0.7)"
          />
        )}
      </ReactFlow>

      {/* project status — sits below the toolbar so the two never overlap */}
      <div className="pointer-events-none absolute left-3 top-12 z-10 flex items-center gap-2 rounded-md border border-canvas-border bg-canvas-node/80 px-3 py-1.5 backdrop-blur">
        <span className="text-[12px] font-semibold text-gray-200">{project.name}</span>
        {totalTok > 0 && (
          <span className="text-[11px] text-gray-500" title="本项目累计模型用量（token）">
            用量 {Math.round(totalTok / 1000)}k
          </span>
        )}
        {runningTasks > 0 ? (
          <span className="flex items-center gap-1 text-[11px] text-canvas-accent">
            <span className="inline-block h-1.5 w-1.5 rounded-full bg-canvas-accent occ-breathe" />
            进行中 · {runningTasks} 个任务{runningSubs > 0 ? ` · ${runningSubs} 个子任务` : ''}
          </span>
        ) : (
          <span className="text-[11px] text-gray-500">空闲 · {Object.keys(graph.nodes).length} 项工作</span>
        )}
      </div>

      <LegendHint />

      <EventStream />

      {menu !== null && (
        <ContextMenu x={menu.x} y={menu.y} items={paneMenuItems()} onClose={() => setMenu(null)} />
      )}
    </div>
  )
}

// first-open legend: one line that tells a reader what the cards and colours
// mean. Dismissed once, remembered per machine; "详细帮助" opens the full panel.
function LegendHint(): React.ReactElement | null {
  const [hidden, setHidden] = useState(() => window.localStorage.getItem('occ-legend-dismissed') === '1')
  const setHelp = useOccStore((s) => s.setHelp)
  if (hidden) return null
  return (
    <div
      data-occ="legend-hint"
      className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-full border border-canvas-border bg-canvas-node/90 px-3 py-1.5 text-[11px] text-gray-400 shadow-lg backdrop-blur"
    >
      <span>🟪 大卡片 = 一个任务</span>
      <span className="text-gray-600">·</span>
      <span>右边的小卡片 = 它拆出来的子任务</span>
      <span className="text-gray-600">·</span>
      <span>
        <span className="text-emerald-400">绿</span> 完成 <span className="text-canvas-accent">蓝</span> 进行中 <span className="text-amber-400">黄</span> 等你确认 <span className="text-red-400">红</span> 失败
      </span>
      <button className="text-canvas-accent hover:underline" onClick={() => setHelp(true)}>
        详细帮助
      </button>
      <button
        className="text-gray-600 transition-colors hover:text-gray-300"
        title="不再显示"
        onClick={() => { window.localStorage.setItem('occ-legend-dismissed', '1'); setHidden(true) }}
      >
        ✕
      </button>
    </div>
  )
}
