// §8 inherit-node executor: validate -?resolve -?compose -?provision -?// materialize -?bind -?dispatch -?observe. Also hosts the node actions
// (freeze/archive/send/abort/apply) and the SSE + polling status observer.
import { existsSync, readFileSync } from 'fs'
import { basename, dirname, extname, join } from 'path'
import { nanoid } from '../ids'
import type {
  ContentManifest,
  CreateNodeResult,
  GraphEdge,
  InheritChannel,
  InheritPlan,
  NodeID,
  NodeStatus,
  SessionNode
} from '../../shared/types'
import { getActiveProject } from '../project/registry'
import { getGraph, newSessionNode, upsertNode, patchNode, transitionNode, addEdge, assertAcyclic, occPaths } from '../graph/store'
import { emitOccEvent } from '../graph/events'
import { GraphError, isSourceEligible } from '../graph/stateMachine'
import { ensureNodeDirs, createSnapshotForNode, nodeDirs } from '../workspace/snapshot'
import { copyTree } from '../workspace/copy'
import { jevEnabled, jevRoute, jevGoalMet } from '../agent/jev'
import { applyCopyChanges, writeConflictReport, type ApplyResult } from '../workspace/apply'
import { archiveNodeStorage, rehydrateNodeStorage } from '../workspace/archive'
import { diffNameStatus } from '../workspace/diff'
import { extractSource, applySourceBudget } from './extractor'
import { composeSources, type ComposeResult } from './composer'
import { estimateTokens } from './budget'
import { truncateTail } from './budget'
import { renderBrief, renderKickoff } from './renderer'
import { runChannel } from './channels'
import { ocApi } from '../opencode/api'
import { subscribeEvents } from '../opencode/sse'
import { isAgentSession, agentSend, agentAbort, startAgentSession } from '../agent/session'
import { hashDirFast } from '../workspace/hash'
import { completeChat } from '../agent/loop'
import { usableModelRefs } from '../agent/providers'
import { resolveAgentModel, resolveAgentModelChain } from '../agent/providers'

// ───────────────────────── round-0 planner: task + cost + topology ─────────────────────────

function trace(m: string): void {
  if (!process.env.OCC_TRACE) return
  try {
    ;(require('fs') as typeof import('fs')).appendFileSync(
      process.env.OCC_TRACE_FILE ?? 'C:/Users/Administrator/AppData/Local/Temp/occ-trace.log',
      `${new Date().toISOString()} ${m}\n`
    )
  } catch { /* ignore */ }
}

const PLAN_FORMAT =
  'You are the planner of an agent pipeline. Route this goal at MINIMUM cost.\n' +
  'COST RULE: if ONE agent can complete the goal in a few minutes (create a file, make a small edit, answer from the goal itself), emit exactly ONE task — never split small work.\n' +
  'Respond in EXACTLY this format:\n' +
  'First line: "PLAN: ANSWER" or "PLAN: BUILD"\n' +
  'ANSWER — no workers will be spawned. Choose this ONLY when the goal needs no file changes and no project inspection (pure explanation/opinion). The following lines are the complete answer.\n' +
  'BUILD — then ONE JSON object, no fences:\n' +
  '{"tasks":[{"id":"t1","task":"具体任务描述","depends_on":[]},{"id":"t2","task":"…","depends_on":["t1"]}]}\n' +
  'JSON rules: ≤3 tasks; depends_on only references EARLIER ids (never later, never self); independent tasks have empty depends_on; a task consuming another task\'s output MUST depend on it; each task description must be self-contained and actionable.\n' +
  'ALWAYS add success_criteria: 1-3 条可独立验证的判据，每条以「将验证：」开头，写明用什么命令或读取什么文件来证明完成。例：\n' +
  '{"tasks":[…],"success_criteria":["将验证：python data.py 输出 3 行","将验证：report.txt 存在且包含行数"]}'

async function planGoal(
  rootDir: string,
  goal: string,
  historyHint?: string
): Promise<{ mode: 'answer' | 'build'; tasks: string[]; levels?: string[][]; criteria: string[]; answer: string }> {
  const project = getActiveProject()
  // walk the provider chain: a rate-limited or broken primary must not kill
  // the pipeline before it even starts
  const chain = resolveAgentModelChain(project?.policy.defaultModel)
  if (chain.length === 0) throw new Error('no provider available for planner')
  const messages = [
    { role: 'system' as const, content: 'You are the planner of an agent pipeline. Route the goal at minimal cost.' },
    {
      role: 'user' as const,
      content:
        `Goal: ${goal}\n\n${PLAN_FORMAT}` +
        (historyHint ? `\n\n近期执行经验（本聊天真实结局，据此最小化成本）：\n${historyHint}` : '')
    }
  ]
  let lastErr: unknown
  for (const resolved of chain) {
    try {
      const text = await completeChat({ provider: resolved.provider, model: resolved.model, messages })
      trace(`planner raw: ${text.slice(0, 500).replace(/\n/g, ' | ')}`)
      const answerMode = /^\s*PLAN:\s*ANSWER/im.test(text)
      const lines = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^PLAN:/i.test(l))
      if (answerMode) return { mode: 'answer', tasks: [], criteria: [], answer: lines.join('\n').trim() }
      // ── structured DAG attempt: {"tasks":[{"id","task","depends_on":[…]}]} ──
      // deps only reference EARLIER ids → levels are well-defined by construction
      const jm = /\{[\s\S]*\}/.exec(text)
      if (jm) {
        try {
          const j = JSON.parse(jm[0]) as { tasks?: Array<{ id?: string; task?: string; depends_on?: string[] }>; success_criteria?: unknown[] }
          const list = (j.tasks ?? [])
            .slice(0, 3)
            .map((t) => ({ id: (t.id ?? '').trim(), task: (t.task ?? '').trim(), depends_on: t.depends_on ?? [] }))
            .filter((t) => t.task)
          if (list.length > 0) {
            const idLevel = new Map<string, number>()
            const levels: string[][] = []
            for (const t of list) {
              const tid = (t.id ?? `t${levels.flat().length + 1}`).trim()
              const deps = (t.depends_on ?? []).filter((d) => idLevel.has(d))
              const level = deps.length > 0 ? Math.max(...deps.map((d) => (idLevel.get(d) ?? 0) + 1)) : 0
              idLevel.set(tid, level)
              ;(levels[level] ??= []).push(t.task.trim())
            }
            const tasks = levels.flat()
            const criteria = (j.success_criteria ?? []).filter((x) => typeof x === 'string' && x.trim()).slice(0, 3).map((x) => String(x).trim().slice(0, 150))
            return { mode: 'build', tasks, levels, criteria, answer: '' }
          }
        } catch { /* malformed JSON — legacy line parsing below */ }
      }
      const tasks = lines.slice(0, 3)
      if (tasks.length === 0) return { mode: 'answer', tasks: [], criteria: [], answer: goal }
      return { mode: 'build', tasks, criteria: [], answer: '' }
    } catch (e) {
      lastErr = e
      if (chain.length > 1) {
        chat('manager', `⚠ 规划器 ${resolved.provider.id}/${resolved.model} 不可用（${String(e).slice(0, 60)}）— 尝试下一个模型`, undefined, undefined)
      }
    }
  }
  throw lastErr
}

// ───────────────────────── base resolution (§3.5) ─────────────────────────

async function resolveBase(
  rootDir: string,
  graph: ReturnType<typeof getGraph> extends Promise<infer T> ? T : never,
  nodeId: string,
  parents: NodeID[],
  plan: InheritPlan | null,
  baseFromMainline = false
): Promise<{ base: import('../../shared/types').BaseRef; pinnedNow: boolean }> {
  const provided = plan?.workspace?.base
  if (provided && provided.dir && existsSync(provided.dir) && provided.contentHash !== 'mainline') {
    return { base: provided, pinnedNow: false }
  }
  if (!baseFromMainline) {
    // reference a parent's immutable snapshot instead of copying it (frozen
    // parents are content-addressed, so sharing the dir is safe)
    for (const pid of parents) {
      const parent = graph.nodes[pid]
      if (parent?.snapshotDir && existsSync(parent.snapshotDir) && parent.baseRef && parent.baseRef.contentHash !== 'pending') {
        return { base: { ...parent.baseRef, dir: parent.snapshotDir }, pinnedNow: false }
      }
    }
  }
  // mainline@now -?snapshot and pin at this instant (the ONLY legal floating ref)
  const base = await createSnapshotForNode(rootDir, nodeId, rootDir)
  return { base, pinnedNow: true }
}

// ───────────────────────── create node (§8) ─────────────────────────

export async function createInheritNode(
  rootDir: string,
  plan: InheritPlan | null,
  opts: { parents: NodeID[]; kind: SessionNode['kind']; title?: string; kickoff?: string; channel?: InheritChannel; chatId?: NodeID; baseFromMainline?: boolean }
): Promise<CreateNodeResult> {
  const project = getActiveProject()
  if (!project || project.rootDir !== rootDir) {
    throw new GraphError('NOT_FOUND', `project not open: ${rootDir}`)
  }
  const policy = project.policy
  const graph = await getGraph(rootDir)

  // 1. validate
  const nodeId = nanoid(10)
  for (const pid of opts.parents) {
    if (!graph.nodes[pid]) throw new GraphError('NOT_FOUND', `parent node not found: ${pid}`)
  }
  assertAcyclic(graph, opts.parents, nodeId)

  const sources: SessionNode[] = []
  if (plan) {
    for (const sel of plan.sources) {
      const src = graph.nodes[sel.from.nodeId]
      if (!src) throw new GraphError('NOT_FOUND', `source node not found: ${sel.from.nodeId}`)
      if (!isSourceEligible(src.status, policy.allowPartialSources)) {
        throw new GraphError('INELIGIBLE_SOURCE', `node ${src.id} is '${src.status}' - not inheritable`)
      }
      if (src.taint !== 'none') {
        throw new GraphError('INELIGIBLE_SOURCE', `node ${src.id} is tainted (${src.taint}) - inheritance blocked (§14.1)`)
      }
      sources.push(src)
    }
  }

  const title = opts.title ?? `node-${nodeId}`
  let node = newSessionNode(graph, {
    id: nodeId,
    projectId: project.id,
    title,
    kind: opts.kind,
    parents: opts.parents,
    status: 'provisioning',
    phase: 'provision'
  })
  node = await upsertNode(rootDir, node)

  const warnings: string[] = []
  try {
    // 5. provision -?pin the base (§3.5), then copy out the working dir
    const { base, pinnedNow } = await resolveBase(rootDir, graph, node.id, opts.parents, plan, opts.baseFromMainline)
    if (pinnedNow) warnings.push('mainline base pinned at plan-resolution time (contentHash recorded)')
    const dirs = await ensureNodeDirs(rootDir, node.id)
    await copyTree(base.dir as string, dirs.copyDir)

    node = await patchNode(rootDir, node.id, {
      baseRef: base,
      workDir: dirs.copyDir,
      snapshotDir: base.dir ?? nodeDirs(rootDir, node.id).snapshotDir,
      phase: 'workspace'
    })

    // apply inherited file changes onto the fresh copy
    let applyResult: ApplyResult | null = null
    if (plan?.workspace.apply?.length) {
      applyResult = { applied: [], deleted: [], skipped: [], conflictFiles: [] }
      for (const entry of plan.workspace.apply) {
        const src = graph.nodes[entry.from]
        if (!src) continue
        let srcCopy = src.workDir
        if (src.status === 'archived') {
          const re = await rehydrateNodeStorage(rootDir, src)
          srcCopy = re.copyDir
        }
        if (!srcCopy || !src.snapshotDir) {
          warnings.push(`apply skipped: source ${entry.from} has no workspace`)
          continue
        }
        const r = await applyCopyChanges(src.snapshotDir, srcCopy, dirs.copyDir, { paths: entry.paths })
        applyResult.applied.push(...r.applied)
        applyResult.deleted.push(...r.deleted)
        applyResult.skipped.push(...r.skipped)
        applyResult.conflictFiles.push(...r.conflictFiles)
      }
      const report = await writeConflictReport(dirs.copyDir, applyResult, title)
      if (report) warnings.push(`conflicts recorded: ${basename(report)}`)
    }

    // 2-4. resolve sources -?compose -?budget (context document)
    let composed: ComposeResult = { text: '', tokens: 0, degraded: false, sources: [] }
    if (plan && plan.sources.length > 0) {
      const extracted = []
      for (let i = 0; i < plan.sources.length; i++) {
        const sel = plan.sources[i]
        const src = sources[i]
        const ex = await extractSource(sel, src)
        extracted.push(applySourceBudget(sel, ex, truncateTail))
      }
      composed = composeSources(extracted, plan)
      if (composed.degraded) warnings.push('context degraded to fit token budget')
    }
    const briefText = composed.text ? renderBrief(plan, composed, title) : ''

    // 6. materialize -?run the channel (fork / import / brief)
    node = await patchNode(rootDir, node.id, { phase: 'channel' })
    // with plan=null the channel may still need the parent node (-?fork)
    const channelSources = sources.length
      ? sources
      : opts.parents.map((pid) => graph.nodes[pid]).filter((n): n is SessionNode => !!n)
    const outcome = await runChannel(node, opts.channel ?? plan?.channel ?? 'auto', {
      rootDir,
      chatId: opts.chatId,
      plan,
      sources: channelSources,
      composed,
      briefPath: join(dirs.copyDir, 'BRIEF.md'),
      briefText,
      kickoff: opts.kickoff ?? '',
      policy
    }, dirs.copyDir)
    warnings.push(...outcome.warnings)
    if (!outcome.sessionId) throw new Error('channel produced no session id')

    // 7. bind -?explicit, never guessed
    node = await patchNode(rootDir, node.id, {
      sessionId: outcome.sessionId,
      channel: outcome.channel,
      phase: 'dispatch',
      inheritPlan: plan ?? undefined
    })

    // 8. dispatch kickoff — native agent sessions already started their turn
    // with the kickoff inside startAgentSession; only opencode sessions need it
    if (!isAgentSession(outcome.sessionId)) {
      const kickoff = renderKickoff({
        nodeTitle: title,
        kickoff: opts.kickoff,
        hasBrief: outcome.channel === 'brief',
        conflictReport: !!applyResult && applyResult.conflictFiles.length > 0
      })
      await ocApi.promptAsync(outcome.sessionId, kickoff, {
        agent: policy.defaultAgent,
        model: policy.defaultModel
      })
    }

    node = await transitionNode(rootDir, node.id, 'running', { phase: 'done' })

    // 10. index edges
    const edges: GraphEdge[] = []
    for (const pid of opts.parents) {
      const kind: GraphEdge['kind'] = opts.kind === 'merge' ? 'merge' : opts.kind === 'fork' ? 'fork' : 'inherit'
      const label =
        plan?.sources
          .filter((s) => s.from.nodeId === pid)
          .map((s) => `${s.take.join('+')}${s.filter?.paths ? ':' + s.filter.paths.join(',') : ''}`)
          .join(' · ') || undefined
      edges.push(await addEdge(rootDir, { id: `e-${pid}-${node.id}`, source: pid, target: node.id, kind, label }))
    }
    for (const src of sources) {
      if (!opts.parents.includes(src.id)) {
        edges.push(
          await addEdge(rootDir, {
            id: `e-${src.id}-${node.id}`,
            source: src.id,
            target: node.id,
            kind: 'inherit',
            label: 'context source'
          })
        )
      }
    }

    return { node, edges, channel: outcome.channel, degradedFrom: outcome.degradedFrom, warnings }
  } catch (e) {
    // keep the scene: node is never removed (append-only), mark failed
    await transitionNode(rootDir, node.id, 'failed', {
      error: String(e),
      phase: 'failed'
    }).catch(() => undefined)
    throw e
  }
}

// ───────────────────────── node actions ─────────────────────────

export async function inspectNodeManifest(rootDir: string, nodeId: NodeID): Promise<ContentManifest | null> {
  const graph = await getGraph(rootDir)
  const node = graph.nodes[nodeId]
  if (!node) return null
  const dims = {} as ContentManifest['dimensions']
  const zero = { available: false, approxTokens: 0 }
  for (const d of ['transcript', 'summary', 'inputs', 'outputs', 'toolTrace', 'diff', 'files', 'artifacts', 'decisions', 'config'] as const) {
    dims[d] = { ...zero }
  }
  dims.config.available = true
  dims.config.approxTokens = 40
  if (node.summary) {
    dims.summary.available = true
    dims.summary.approxTokens = estimateTokens(node.summary)
  }
  if (node.sessionId) {
    const msgs = await ocApi.listMessages(node.sessionId).catch(() => [])
    if (msgs.length) {
      const full = msgs.map((m) => m.parts.map((p) => (p.type === 'text' && p.text) || '').join('')).join('')
      const t = estimateTokens(full)
      dims.transcript = { available: true, approxTokens: t, detail: `messages: ${msgs.length}` }
      const inputs = msgs.filter((m) => m.info.role === 'user')
      dims.inputs = { available: inputs.length > 0, approxTokens: estimateTokens(inputs.map((m) => m.parts.map((p) => (p.type === 'text' && p.text) || '').join('')).join('')), detail: `inputs: ${inputs.length}` }
      const outs = msgs.filter((m) => m.info.role === 'assistant')
      dims.outputs = { available: outs.length > 0, approxTokens: estimateTokens(outs.map((m) => m.parts.map((p) => (p.type === 'text' && p.text) || '').join('')).join('')), detail: `outputs: ${outs.length}` }
      const toolCount = msgs.reduce((a, m) => a + m.parts.filter((p) => p.type === 'tool').length, 0)
      dims.toolTrace = { available: toolCount > 0, approxTokens: toolCount * 20, detail: `tool calls: ${toolCount}` }
    }
  }
  if (node.workDir && node.snapshotDir && existsSync(node.workDir) && existsSync(node.snapshotDir)) {
    const changes = await diffNameStatus(node.snapshotDir, node.workDir).catch(() => [])
    dims.diff = { available: changes.length > 0, approxTokens: changes.length * 350, detail: `files changed: ${changes.length}` }
    dims.files = { available: changes.length > 0, approxTokens: changes.length * 900, detail: `files: ${changes.length}` }
  }
  const artifactsDir = nodeDirs(rootDir, node.id).artifactsDir
  dims.artifacts = { ...dims.artifacts, available: existsSync(artifactsDir) }
  return { nodeId, dimensions: dims, completedAt: node.updatedAt, partial: !!node.partial, tokenUsage: node.tokenUsage }
}

export async function freezeNode(rootDir: string, nodeId: NodeID): Promise<SessionNode> {
  return transitionNode(rootDir, nodeId, 'frozen')
}

export async function unfreezeNode(rootDir: string, nodeId: NodeID): Promise<SessionNode> {
  return transitionNode(rootDir, nodeId, 'running')
}

export async function archiveNode(rootDir: string, nodeId: NodeID): Promise<SessionNode> {
  const graph = await getGraph(rootDir)
  const node = graph.nodes[nodeId]
  if (!node) throw new GraphError('NOT_FOUND', `node not found: ${nodeId}`)
  await transitionNode(rootDir, nodeId, 'frozen')
  await archiveNodeStorage(rootDir, node)
  return transitionNode(rootDir, nodeId, 'archived')
}

export async function sendToNode(rootDir: string, nodeId: NodeID, message: string): Promise<void> {
  const graph = await getGraph(rootDir)
  const node = graph.nodes[nodeId]
  if (!node) throw new GraphError('NOT_FOUND', `node not found: ${nodeId}`)
  if (node.status === 'frozen' || node.status === 'archived') {
    throw new GraphError('ILLEGAL_TRANSITION', `node ${nodeId} is ${node.status} - unfreeze first`)
  }
  const project = getActiveProject()
  if (!project) throw new GraphError('NOT_FOUND', 'no project open')

  // native agent sessions route through our own loop
  if (isAgentSession(node.sessionId)) {
    await agentSend(rootDir, nodeId, message)
    return
  }

  // auto-provision: a session-less node (e.g. the mainline root) gets a fresh
  // session bound to its own workdir on first message
  let sessionId = node.sessionId
  if (!sessionId) {
    if (project.policy.engine === 'native') {
      sessionId = await startAgentSession(rootDir, node, { kickoff: message })
      await transitionNode(rootDir, nodeId, 'running').catch(() => undefined)
      return
    }
    const { parseModel } = await import('./channels')
    const s = await ocApi.createSession({
      title: node.title,
      directory: node.workDir ?? rootDir,
      model: parseModel(project.policy)
    })
    sessionId = s.id
    await patchNode(rootDir, nodeId, { sessionId, channel: 'brief' })
  }

  await ocApi.promptAsync(sessionId, message)
  if (node.status === 'completed' || node.status === 'aborted' || node.status === 'failed') {
    await transitionNode(rootDir, nodeId, 'running')
  }
}

// chats whose ■ 停止 was pressed — checked by the pipeline at safe points.
// A bare status transition loses the race when the stop lands before workers
// exist: the pipeline would keep spawning and finish the job anyway.
const abortedChats = new Set<NodeID>()

export async function abortNode(rootDir: string, nodeId: NodeID): Promise<void> {
  abortedChats.add(nodeId)
  const graph = await getGraph(rootDir)
  const node = graph.nodes[nodeId]
  if (!node) return
  if (isAgentSession(node.sessionId)) {
    agentAbort(nodeId)
    return
  }
  if (node.sessionId) await ocApi.abort(node.sessionId).catch(() => undefined)
  // chat/container node: stopping it means stopping EVERY agent in its subtree —
  // a bare return here made the ■ 停止 button a silent no-op
  const { listDescendants } = await import('../graph/store')
  for (const d of listDescendants(graph, nodeId)) {
    if (isAgentSession(d.sessionId)) agentAbort(d.id)
    if (d.status === 'running' || d.status === 'awaiting_input' || d.status === 'provisioning') {
      await transitionNode(rootDir, d.id, 'aborted').catch(() => undefined)
    }
  }
  if (node.status === 'running' || node.status === 'awaiting_input') {
    await transitionNode(rootDir, nodeId, 'aborted').catch(() => undefined)
  }
}

export async function applyNodeToMainline(rootDir: string, nodeId: NodeID): Promise<{ ok: boolean; message: string }> {
  const graph = await getGraph(rootDir)
  const node = graph.nodes[nodeId]
  if (!node) return { ok: false, message: 'node not found' }
  if (!node.workDir || !node.snapshotDir) return { ok: false, message: 'node has no isolated workspace' }
  let copyDir = node.workDir
  if (node.status === 'archived') {
    copyDir = (await rehydrateNodeStorage(rootDir, node)).copyDir
  }
  // triadic coupling verification (from verify/ module): review + Goodhart
  // detection gate the merge — coder cannot self-approve
  const { verifiedApply } = await import('../verify/verifiedApply')
  const vr = await verifiedApply({
    base: node.snapshotDir,
    copy: copyDir,
    destDir: rootDir,
    planLabel: `node-${nodeId}-to-mainline`
  })
  if (vr.conflictFiles.length > 0) {
    await writeConflictReport(rootDir, vr, `apply node-${node.id} → mainline`)
  }
  const parts = [`${vr.applied.length} applied`, `${vr.deleted.length} deleted`]
  if (vr.conflictFiles.length) parts.push(`${vr.conflictFiles.length} conflicts (see CONFLICT.md)`)
  if (vr.goodhartAlert) parts.push(`⚠ Goodhart: ${vr.goodhartAlert.message.slice(0, 60)}`)
  return { ok: true, message: parts.join(', ') }
}

// ───────────────────────── parallel pipeline (§4.4 killer scenario) ─────────────────────────

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Spawn one child per task (concurrent — prompt_async returns immediately),
 * wait for all to reach a terminal status, then auto-create the digest-merge
 * node over their outputs. Partial failure tolerated: merge proceeds with
 * whichever nodes finished (§8.1).
 */
export async function runParallelPipeline(
  rootDir: string,
  opts: { parentId: NodeID; tasks: string[]; title?: string; kickoff?: string; channel?: 'fork' | 'brief'; timeoutMs?: number }
): Promise<{ childIds: NodeID[]; mergeNodeId: NodeID | null; timedOut: boolean }> {
  const childIds: NodeID[] = []
  for (const task of opts.tasks) {
    const res = await createInheritNode(rootDir, null, {
      parents: [opts.parentId],
      kind: 'fork',
      channel: opts.channel ?? 'fork',
      title: task.slice(0, 24) || `task-${childIds.length + 1}`,
      kickoff: task
    })
    childIds.push(res.node.id)
  }

  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60 * 1000)
  let timedOut = false
  while (true) {
    const graph = await getGraph(rootDir)
    const statuses = childIds.map((id) => graph.nodes[id]?.status)
    const allTerminal = statuses.every((s) => s === 'completed' || s === 'failed' || s === 'aborted' || s === 'frozen' || s === 'archived')
    if (allTerminal) break
    if (Date.now() > deadline) {
      timedOut = true
      break
    }
    await sleep(2500)
  }

  // merge whatever finished (completed only — failed nodes have no outputs)
  const graph = await getGraph(rootDir)
  const finished = childIds.filter((id) => {
    const n = graph.nodes[id]
    return n && (n.status === 'completed' || n.status === 'frozen' || n.status === 'archived')
  })
  let mergeNodeId: NodeID | null = null
  if (finished.length > 0) {
    const merge = await createInheritNode(
      rootDir,
      {
        sources: finished.map((id) => ({ from: { nodeId: id }, take: ['outputs', 'diff'] as const })),
        compose: { mode: 'digest-merge', order: 'explicit', dedupe: true, labelSources: true },
        budget: { maxTokens: project_tokenBudget(rootDir), onOverflow: 'truncate-tail' },
        workspace: {
          base: { kind: 'snapshot', contentHash: 'mainline', label: 'mainline@resolve' },
          apply: [],
          onConflict: 'agent'
        },
        channel: 'brief'
      },
      {
        parents: [opts.parentId, ...finished],
        kind: 'merge',
        title: opts.title ?? `pipeline merge (${finished.length}/${childIds.length})`,
        kickoff:
          opts.kickoff ??
          'You are the consolidator of a parallel exploration. The inherited blocks contain each worker node\'s conclusion. Compare them, resolve disagreements, and produce the single correct result with a short justification.'
      }
    )
    mergeNodeId = merge.node.id
  }
  return { childIds, mergeNodeId, timedOut }
}

function project_tokenBudget(rootDir: string): number {
  return getActiveProject()?.policy.maxTokensPerNode ?? 120_000
}

// ───────────────────────── adaptive pipeline (dynamic execution graph) ─────────────────────────

const TERMINAL: NodeStatus[] = ['completed', 'failed', 'aborted', 'frozen', 'archived']

function chat(role: 'manager' | 'worker' | 'final', text: string, nodeId?: NodeID, chatId?: NodeID): void {
  emitOccEvent({ type: 'pipeline.chat', role, text, nodeId, chatId })
}

// §4.6: orchestrator decisions are externalized (survive any compaction)
function decide(rootDir: string, kind: string, text: string, chatId?: NodeID): void {
  const note = text.slice(0, 300)
  try {
    const { appendFileSync, mkdirSync } = require('fs') as typeof import('fs')
    const dir = join(rootDir, '.occ', 'orchestrator')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'decisions.jsonl'), JSON.stringify({ ts: new Date().toISOString(), chatId, kind, text: note }) + '\n', 'utf8')
  } catch {
    // best-effort
  }
  // same record, live: the renderer's phase stepper reads this instead of
  // regex-guessing the stage from the dispatcher's narration
  if (chatId) emitOccEvent({ type: 'pipeline.decide', kind, text: note, chatId })
}

async function lastAssistantText(rootDir: string, node: SessionNode): Promise<string> {
  if (isAgentSession(node.sessionId)) {
    const { agentLastAssistantText } = await import('../agent/session')
    return agentLastAssistantText(rootDir, node.id)
  }
  if (!node.sessionId) return ''
  const msgs = await ocApi.listMessages(node.sessionId).catch(() => [])
  const last = [...msgs].reverse().find((m) => m.info?.role === 'assistant')
  if (!last) return ''
  return last.parts
    .filter((p) => p.type === 'text')
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
}

async function waitTerminal(rootDir: string, ids: NodeID[], timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (true) {
    const graph = await getGraph(rootDir)
    const statuses = ids.map((id) => graph.nodes[id]?.status)
    if (statuses.every((s) => s && TERMINAL.includes(s))) return
    if (Date.now() > deadline) return
    await sleep(2500)
  }
}

const EVALUATOR_FORMAT =
  'Verification rules: you MAY run read-only checks (run code, read files) to confirm — but never modify files; worker changes are already merged into this workspace.\n' +
  'If every requirement of the goal is demonstrably met, the verdict is DONE.\n' +
  'If the kickoff lists numbered 成功标准, you MUST output one line per criterion right after the first line:\n' +
  '  标准1: PASS — 证据…   （或 FAIL — 缺什么）\n' +
  'For goals with NO file outputs (pure explanation/research), grade against these meta-standards instead: 来源可查、逻辑一致、结论可复现、无编造事实。\n' +
  'Respond in EXACTLY this format:\n' +
  'First line: "VERDICT: CONTINUE" or "VERDICT: DONE"\n' +
  'If CONTINUE: emit only the FIRST task when subtasks depend on each other (they run as a serial chain across rounds); batch up to 3 only when they are truly independent.\n' +
  'If DONE: the following lines are the final answer for the user (with verification evidence).\n' +
  'Last line: "FITNESS: <0.00-1.00>" — graded score of how completely the goal is met (0 = not at all, 1 = fully, with working verification).\n' +
  'No other prose before the first line.'

/** Project working state: STATE.md is the system-maintained "where we are" —
 *  humans don't re-read everything, they keep a state + references. One
 *  compact entry per pipeline outcome; oldest entries roll off. */
async function updateProjectState(rootDir: string, goal: string, outcome: 'success' | 'failed', note: string): Promise<void> {
  try {
    const { readFile, writeFile, mkdir } = await import('fs/promises')
    const file = join(rootDir, '.occ', 'STATE.md')
    const entry =
      `\n## ${new Date().toISOString().slice(0, 16).replace('T', ' ')} · ${goal.slice(0, 70).replace(/\n/g, ' ')}\n` +
      `- 结果: ${outcome === 'success' ? '✅ 完成' : '❌ 未完成'}${note ? `\n- ${note.slice(0, 400)}` : ''}\n`
    let prev = ''
    try {
      prev = await readFile(file, 'utf8')
    } catch { /* fresh */ }
    const header = prev.startsWith('# ') ? prev.split('\n## ')[0] : '# 项目工作状态（系统自动维护 · 下一目标开工时注入）\n'
    const sections = prev.split('\n## ').slice(1).filter((s) => s.trim())
    const kept = sections.length ? ('\n## ' + sections.join('\n## ')).slice(-3600) : ''
    await mkdir(join(rootDir, '.occ'), { recursive: true })
    await writeFile(file, header + kept + entry, 'utf8')
    await recordEntities(rootDir, outcome === 'success' ? 'applied' : 'attempted', extractTargetFiles(goal), entry)
  } catch { /* best-effort */ }
}

/** cross-session state hint: newest slice of STATE.md for worker kickoffs */
async function projectStateHint(rootDir: string): Promise<string> {
  try {
    const { readFile } = await import('fs/promises')
    const raw = await readFile(join(rootDir, '.occ', 'STATE.md'), 'utf8')
    const body = raw.slice(-1200).trim()
    if (!body) return ''
    return `\n\n项目当前状态（.occ/STATE.md 摘录——之前完成/进行中的工作）：\n${body}`
  } catch {
    return ''
  }
}

/** entity registry: deterministic reference resolution — 「它/那个/刚才」must
 *  resolve against recorded entities (path + time + source), never LLM guessing */
async function recordEntities(rootDir: string, source: string, ids: string[], summary?: string): Promise<void> {
  try {
    const { appendFile, mkdir } = await import('fs/promises')
    const file = join(rootDir, '.occ', 'entities.jsonl')
    await mkdir(join(rootDir, '.occ'), { recursive: true })
    const ts = new Date().toISOString()
    const lines = ids
      .slice(0, 20)
      .map((id) => JSON.stringify({ id, kind: 'file', ts, source, summary: (summary ?? '').slice(0, 120) }))
    if (lines.length > 0) await appendFile(file, lines.join('\n') + '\n', 'utf8')
  } catch { /* best-effort */ }
}

async function entityHint(rootDir: string): Promise<string> {
  try {
    const { readFile } = await import('fs/promises')
    const file = join(rootDir, '.occ', 'entities.jsonl')
    if (!existsSync(file)) return ''
    const raw = await readFile(file, 'utf8')
    const recent = raw
      .split('\n')
      .filter(Boolean)
      .slice(-12)
      .map((l) => {
        try {
          const o = JSON.parse(l) as { id: string; ts: string }
          return `${o.id}（${o.ts.slice(5, 16).replace('T', ' ')}）`
        } catch {
          return null
        }
      })
      .filter(Boolean) as string[]
    if (recent.length === 0) return ''
    return `\n\n已知实体（指代消解用——「它/那个/刚才」大概率指向这些）：\n${recent.join('\n')}`
  } catch {
    return ''
  }
}

/** skills-as-state: .occ/skills/*.md is a capability registry — the INDEX
 *  (name + when-to-use) is injected, full content materializes on demand via
 *  read_file. Adding a skill = dropping a file. No code changes. */
async function skillsHint(rootDir: string): Promise<string> {
  try {
    const { readdir, readFile } = await import('fs/promises')
    const dir = join(rootDir, '.occ', 'skills')
    if (!existsSync(dir)) return ''
    const files = (await readdir(dir)).filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md').slice(0, 12)
    if (files.length === 0) return ''
    const lines: string[] = []
    for (const f of files) {
      try {
        const raw = await readFile(join(dir, f), 'utf8')
        const when = /^when:\s*(.+)$/m.exec(raw)?.[1] ?? raw.split('\n')[0].replace(/^#\s*/, '')
        lines.push(`- .occ/skills/${f} — ${when.slice(0, 100)}`)
      } catch { /* skip unreadable */ }
    }
    if (lines.length === 0) return ''
    return `\n\n可用技能（状态中的能力注册表——任务匹配时用 read_file 读取该文件全文并遵循执行）：\n${lines.join('\n')}`
  } catch {
    return ''
  }
}

/** Project memory: .occ/CONTEXT.md is the user-curated ground truth (stack,
 *  conventions, landmines). Injected into every worker and verifier so the
 *  first attempt already knows the project — fewer rounds, fewer tokens. */async function projectContextHint(rootDir: string): Promise<string> {
  try {
    const { readFile } = await import('fs/promises')
    const raw = await readFile(join(rootDir, '.occ', 'CONTEXT.md'), 'utf8')
    const trimmed = raw.slice(0, 2000).trim()
    if (!trimmed) return ''
    return `\n\n项目背景（.occ/CONTEXT.md 摘录 — 其中的约定必须遵守）：\n${trimmed}`
  } catch {
    return ''
  }
}

/** Detect quality gates present in the project (tsconfig, lint/test scripts) and
 *  emit one-line instructions for the acceptance verifier. Empty when no gates. */function qualityGatesHint(rootDir: string): string {
  try {
    const parts: string[] = []
    if (existsSync(join(rootDir, 'tsconfig.json'))) {
      parts.push('TypeScript — run `npx tsc --noEmit` (if node_modules is absent, note and skip)')
    }
    const pkgPath = join(rootDir, 'package.json')
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }
        if (pkg.scripts?.lint) parts.push('lint — run `npm run lint`')
        if (pkg.scripts?.test) parts.push('tests — run `npm test` when it completes quickly')
      } catch { /* ignore malformed package.json */ }
    }
    if (parts.length === 0) return ''
    return (
      ` QUALITY GATES detected in this project: ${parts.join('; ')}. ` +
      `Run the applicable gates as part of verification. Errors PRE-EXISTING outside ` +
      `this round's changed files are informational only; errors introduced by the ` +
      `merged changes FAIL acceptance. Include gate results in your verdict.`
    )
  } catch {
    return ''
  }
}

// ── light-task fast path: new-file creation at single-completion cost ──
// The HumanEval measurement showed the full pipeline costs ~35× a raw call for
// ZERO accuracy gain on single-function tasks. When the goal only creates NEW
// files, one completion + programmatic syntax gates does the job; any gate
// failure escalates to the full agent pipeline. Raw-model parity, pipeline safety.

// CJK-only intent verbs: the goal often embeds English problem statements
// (e.g. pasted issue text), where words like "search"/"test" would wrongly
// disqualify genuinely light creation tasks
const FAST_INSPECT_VERB = /(阅读|分析|查找|解释|理解|排查|调试|重构|修复|修改|运行|测试)/i

/** Cheap executable syntax gates — the fast path's substitute for the verifier. */
async function fastSyntaxGate(file: string): Promise<boolean> {
  const ext = extname(file).toLowerCase()
  try {
    if (ext === '.py') {
      const { execFile } = await import('child_process')
      const { promisify } = await import('util')
      await promisify(execFile)('python', ['-c', 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())', file], { timeout: 10_000, windowsHide: true })
      return true
    }
    if (ext === '.json') {
      JSON.parse(readFileSync(file, 'utf8'))
      return true
    }
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const { execFile } = await import('child_process')
      const { promisify } = await import('util')
      await promisify(execFile)(process.execPath, ['--check', file], { timeout: 10_000, windowsHide: true })
      return true
    }
    return true // no executable gate for this type — existence + closure suffice
  } catch {
    return false
  }
}

/** files the fast path wrote per chat — overwriting OUR OWN fast-path output
 *  is fine (multi-round light tasks); overwriting user files is not */
const fastPathWritten = new Map<NodeID, Set<string>>()

/** Returns true when the fast path handled the whole pipeline (final posted). */
async function tryFastPath(
  rootDir: string,
  goal: string,
  tasks: string[],
  cid: NodeID | undefined
): Promise<boolean> {
  const t0 = Date.now()
  if (process.env.OCC_DEBUG) console.error('[fast] enter tasks=', JSON.stringify(tasks).slice(0, 120))
  try {
    if (!cid) { if (process.env.OCC_DEBUG) console.error('[fast] no cid'); return false }
    if (tasks.length === 0 || tasks.length > 2) { if (process.env.OCC_DEBUG) console.error('[fast] tasks.length=', tasks.length); return false }
    if (FAST_INSPECT_VERB.test(goal)) { if (process.env.OCC_DEBUG) console.error('[fast] inspect verb matched'); return false }
    const targets = new Set<string>()
    // extract from tasks AND the goal: the planner often paraphrases tasks in
    // its own words (sometimes dropping the filename) while the goal keeps it
    for (const t of [...tasks, goal]) {
      for (const f of extractTargetFiles(t)) targets.add(f)
    }
    if (targets.size === 0 || targets.size > 4) { if (process.env.OCC_DEBUG) console.error('[fast] targets=', [...targets]); return false }
    for (const f of targets) {
      if (existsSync(join(rootDir, f)) && !fastPathWritten.get(cid)?.has(f)) {
        if (process.env.OCC_DEBUG) console.error('[fast] target exists:', f)
        return false // only NEW files (or files this chat's fast path wrote)
      }
    }
    const project = getActiveProject()
    const chain = resolveAgentModelChain(project?.policy.defaultModel)
    if (process.env.OCC_DEBUG) console.error('[fast] chain=', chain.length)
    if (chain.length === 0) return false

    chat('manager', `⚡ 轻任务快路径：${targets.size} 个新文件 — 单次生成 + 语法门`, undefined, cid)
    const fileList = [...targets].join(', ')
    let reply = ''
    for (const resolved of chain) {
      try {
        reply = await completeChat({
          provider: resolved.provider,
          model: resolved.model,
          messages: [
            {
              role: 'system',
              content:
                'You write files for a coding task. Output EVERY target file in EXACTLY this format and nothing else:\nFILE: <relative/path>\n```<lang>\n<complete file content>\n```'
            },
            { role: 'user', content: `目标：${goal}\n\n必须产出的文件：${fileList}${await projectStateHint(rootDir)}${await entityHint(rootDir)}` }
          ]
        })
        break
      } catch (e) {
        if (chain.length > 1) {
          chat('manager', `⚠ ${resolved.provider.id}/${resolved.model} 不可用（${String(e).slice(0, 60)}）— 尝试下一个模型`, undefined, cid)
        }
        reply = ''
      }
    }
    if (!reply.trim()) return false

    const files = new Map<string, string>()
    for (const m of reply.matchAll(/FILE:\s*(\S[^\n]*)\n+```[\w-]*\n([\s\S]*?)```/g)) {
      files.set(m[1].trim().replace(/^[./\\]+/, ''), m[2])
    }
    if (files.size === 0 && targets.size === 1) {
      const only = [...targets][0]
      const fence = /```[\w-]*\n([\s\S]*?)```/.exec(reply)
      files.set(only, (fence ? fence[1] : reply).trim())
    }
    if (files.size === 0) {
      chat('manager', '⚡ 快路径无法解析输出 — 升级完整 agent 管线', undefined, cid)
      return false
    }

    const { mkdir, writeFile } = await import('fs/promises')
    for (const [rel, content] of files) {
      const dest = join(rootDir, rel)
      await mkdir(dirname(dest), { recursive: true })
      await writeFile(dest, content, 'utf8')
      const mine = fastPathWritten.get(cid) ?? new Set<string>()
      mine.add(rel)
      fastPathWritten.set(cid, mine)
    }
    for (const [rel] of files) {
      if (!(await fastSyntaxGate(join(rootDir, rel)))) {
        chat('manager', `⚡ ${rel} 语法门未通过 — 升级完整 agent 管线`, undefined, cid)
        return false
      }
    }
    const missing = missingArtifacts(rootDir, goal)
    if (missing.length > 0) {
      chat('manager', `⚡ 缺产物 ${missing.join(', ')} — 升级完整 agent 管线`, undefined, cid)
      return false
    }

    const wallSec = Math.round((Date.now() - t0) / 1000)
    const tokens = estimateTokens(reply) + estimateTokens(goal)
    chat('manager', `⚡ 快路径完成：${[...files.keys()].join(', ')}（语法门通过）`, undefined, cid)
    chat('final', `已生成 ${files.size} 个文件（${[...files.keys()].join(', ')}），语法校验通过。`, undefined, cid)
    void updateProjectState(rootDir, goal, 'success', `快路径生成: ${[...files.keys()].join(', ')}`)
    saveRoutingOutcome(rootDir, {
      chatId: cid,
      shape: shapeKey(goal),
      tasks: tasks.length,
      rounds: 0,
      outcome: 'success',
      tokens,
      wallSec,
      fastPath: true
    })
    return true
  } catch (e) {
    if (process.env.OCC_DEBUG) console.error('[fast] EX', String(e).slice(0, 140))
    return false // any surprise → full pipeline
  }
}

// ── artifact closure: files the goal names as creation targets must exist in root ──

const CREATION_VERB = /(创建|新建|写入|生成|添加|保存|实现|编写|create|write|add|generate|save|implement)/i
const FILE_TOKEN = /[A-Za-z0-9_\-\u4e00-\u9fa5]+\.(json|js|ts|tsx|jsx|mjs|cjs|css|html|htm|md|txt|csv|ya?ml|py|sh|ps1)/gi

function extractTargetFiles(goal: string): string[] {
  const files = new Set<string>()
  // NOTE: '.' must NOT be a sentence separator — it would cut file names like alpha.txt in half
  for (const seg of goal.split(/[。；;!?！?\n]/)) {
    if (!CREATION_VERB.test(seg)) continue
    for (const m of seg.matchAll(FILE_TOKEN)) {
      const f = m[0].replace(/^[.\/\\]+/, '')
      if (f.length > 2) files.add(f)
    }
  }
  return [...files]
}

function missingArtifacts(rootDir: string, goal: string): string[] {
  const targets = extractTargetFiles(goal)
  return targets.filter((f) => !existsSync(join(rootDir, f)))
}

/** Remember where the conversation's graph reached, so the NEXT message in
 *  this chat grows from here instead of restarting from the chat root. */
async function saveFrontier(rootDir: string, chatId: NodeID | undefined, frontier: NodeID): Promise<void> {
  if (!chatId || !frontier) return
  await patchNode(rootDir, chatId, { frontierId: frontier }).catch(() => undefined)
}

// ───────────────────────── budget reminder (remind + confirm, never block silently) ─────────────────────────

interface BudgetPending {
  resolve: (decision: 'continue' | 'cancel') => void
  estimate: number
  spent: number
  budget: number
  round: number
  tasks: string[]
}
const budgetPending = new Map<NodeID, BudgetPending>()

export function budgetPendingFor(chatId: NodeID): boolean {
  return budgetPending.has(chatId)
}

export function resolveBudget(chatId: NodeID, decision: 'continue' | 'cancel'): boolean {
  const p = budgetPending.get(chatId)
  if (!p) return false
  budgetPending.delete(chatId)
  p.resolve(decision)
  return true
}

/**
 * Called before dispatching a round. Over budget → notify the chat, flip the
 * chat node to awaiting_input, and WAIT for the user's confirmation. The rest
 * of the system keeps running — only this pipeline pauses.
 */
async function budgetGate(
  rootDir: string,
  cid: NodeID | undefined,
  round: number,
  tasks: string[],
  _spentThisPipeline: number,
  lastPerWorker: number
): Promise<'continue' | 'cancel'> {
  if (!cid) return 'continue'
  // budget is PER CHAT, accumulated across all pipelines of this subtree —
  // a fresh pipeline must not reset the meter
  const graph = await getGraph(rootDir)
  const { listDescendants } = await import('../graph/store')
  const descendants = listDescendants(graph, cid)
  const total = descendants.reduce(
    (a, n) => a + (n.tokenUsage?.input ?? 0) + (n.tokenUsage?.output ?? 0),
    0
  )
  const project = getActiveProject()
  const budget = project?.policy.budgetTokensPerChat ?? 0
  if (!budget) return 'continue'
  const estimate = tasks.length * (lastPerWorker || 20_000)
  // first round: nothing spent yet, but a plan that already blows the whole
  // budget must still ask — otherwise tiny budgets never protect anything
  if (total + estimate <= budget) return 'continue'

  const estK = Math.round(estimate / 1000)
  const usedK = Math.round(total / 1000)
  const budgetK = Math.round(budget / 1000)
  chat(
    'manager',
    `⚠ 预算提醒：本聊天已累计约 ${usedK}k tokens（预算 ${budgetK}k），本轮 ${tasks.length} 个任务预计再花 ~${estK}k。\n` +
      `回复「继续」执行本轮；回复「取消」停止；回复其他内容视为确认并附带补充说明。`,
    undefined,
    cid
  )
  decide(rootDir, 'budget-confirm', `round ${round} est ~${estK}k, spent ~${usedK}k / ${budgetK}k — awaiting user`, cid)
  await transitionNode(rootDir, cid, 'awaiting_input').catch(() => undefined)

  const decision = await new Promise<'continue' | 'cancel'>((resolve) => {
    budgetPending.set(cid, { resolve, estimate, spent: total, budget, round, tasks })
  })

  await transitionNode(rootDir, cid, 'running').catch(() => undefined)
  chat('manager', decision === 'continue' ? '已确认 — 继续执行本轮' : '已取消本轮执行', undefined, cid)
  return decision
}

function suffixOf(applied: number): string {
  return applied > 0 ? `\n\n（已合并 ${applied} 个 worker 工作区到项目根目录）` : ''
}

// ───────────────────────── blackboard stigmergy (worker↔worker indirect interaction, I↑) ─────────────────────────

function blackboardPath(rootDir: string): string {
  return join(rootDir, 'BLACKBOARD.md')
}

async function ensureBlackboard(rootDir: string): Promise<void> {
  try {
    const { writeFileSync } = require('fs') as typeof import('fs')
    const p = blackboardPath(rootDir)
    if (!existsSync(p)) {
      writeFileSync(p, '# BLACKBOARD — agent 发现共享板\n\n（追加式：每个 agent 开工前先读一遍；完成关键步骤后在末尾追加一行发现，格式：- [节点标题] 发现。不要删除他人内容。）\n', 'utf8')
    }
  } catch {
    // ignore
  }
}

/** Union-merge workers' blackboard findings into the root shared board. */
async function mergeBlackboardFromWorkers(rootDir: string, workerDirs: string[]): Promise<void> {
  try {
    const { readFileSync, writeFileSync } = require('fs') as typeof import('fs')
    const p = blackboardPath(rootDir)
    if (!existsSync(p)) return
    const rootLines = readFileSync(p, 'utf8').split('\n')
    const seen = new Set(rootLines)
    const add: string[] = []
    for (const d of workerDirs) {
      const wbb = join(d, 'BLACKBOARD.md')
      if (!existsSync(wbb)) continue
      for (const line of readFileSync(wbb, 'utf8').split('\n')) {
        if (line.trim() && !seen.has(line)) {
          seen.add(line)
          add.push(line)
        }
      }
    }
    if (add.length) writeFileSync(p, rootLines.concat(add).join('\n'), 'utf8')
  } catch {
    // ignore
  }
}

// ───────────────────────── routing experience loop (L2: history improves routing) ─────────────────────────

interface RoutingRecord {
  ts: string
  chatId?: NodeID
  shape?: string
  fitness?: number
  tasks: number
  rounds: number
  outcome: 'success' | 'failed'
  tokens: number
  wallSec: number
  verified?: boolean
  verifyCaught?: boolean
  verifySkipped?: boolean
  jevAccepted?: boolean
  /** completed by the light-task fast path (no worker nodes) */
  fastPath?: boolean
  /** success criteria defined by the planner before any action (evaluation-first) */
  criteria?: string[]
}

function routingFile(rootDir: string): string {
  return join(rootDir, '.occ', 'orchestrator', 'routing.jsonl')
}

function recordRouting(rootDir: string, rec: RoutingRecord): void {
  try {
    const { appendFileSync, mkdirSync } = require('fs') as typeof import('fs')
    mkdirSync(join(rootDir, '.occ', 'orchestrator'), { recursive: true })
    appendFileSync(routingFile(rootDir), JSON.stringify(rec) + '\n', 'utf8')
  } catch {
    // best-effort
  }
}

function loadRouting(rootDir: string, chatId?: NodeID, limit = 10): RoutingRecord[] {
  try {
    const { readFileSync } = require('fs') as typeof import('fs')
    const file = routingFile(rootDir)
    if (!existsSync(file)) return []
    const all = readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as RoutingRecord)
    const mine = chatId ? all.filter((r) => r.chatId === chatId) : []
    const pool = mine.length >= 3 ? mine : all
    return pool.slice(-limit)
  } catch {
    return []
  }
}

/** Deterministic self-tuning: when history shows multi-worker splits failing,
 *  fall back to a single-task serial chain for this goal. */

interface SelfPolicy {
  version: number
  thresholds: { multiFailRateForSerial: number; minSamples: number }
  rules: Array<{ match: { files: string }; topology: 'serial'; reason: string; updatedAt: string }>
  updatedAt?: string
  updatedBy?: string
  /** shape → last winning variant strategy tag (fit strategies reproduce first) */
  preferredStrategy?: Record<string, string>
}

const DEFAULT_SELF_POLICY: SelfPolicy = {
  version: 0,
  thresholds: { multiFailRateForSerial: 0.5, minSamples: 2 },
  rules: []
}

function selfPolicyFile(rootDir: string): string {
  return join(rootDir, '.occ', 'orchestrator', 'self-policy.json')
}

function loadSelfPolicy(rootDir: string): SelfPolicy {
  try {
    const { readFileSync } = require('fs') as typeof import('fs')
    const file = selfPolicyFile(rootDir)
    if (!existsSync(file)) return { ...DEFAULT_SELF_POLICY }
    const p = JSON.parse(readFileSync(file, 'utf8')) as SelfPolicy
    return { version: p.version ?? 0, thresholds: p.thresholds ?? DEFAULT_SELF_POLICY.thresholds, rules: p.rules ?? [] }
  } catch {
    return { ...DEFAULT_SELF_POLICY }
  }
}

function saveSelfPolicy(rootDir: string, policy: SelfPolicy, reason: string): void {
  try {
    const { writeFileSync } = require('fs') as typeof import('fs')
    policy.version += 1
    policy.updatedAt = new Date().toISOString()
    policy.updatedBy = reason
    writeFileSync(selfPolicyFile(rootDir), JSON.stringify(policy, null, 2), 'utf8')
    decide(rootDir, 'self-optim', `self-policy v${policy.version}: ${reason}`, undefined)
  } catch {
    // best-effort
  }
}

function shapeKey(goal: string): string {
  const n = extractTargetFiles(goal).length
  return n > 0 ? `files:${n}` : 'no-files'
}

function experienceAdjust(rootDir: string, cid: NodeID | undefined, tasks: string[], goal: string): string[] {
  if (!cid) return tasks
  const shape = shapeKey(goal)
  const policy = loadSelfPolicy(rootDir)

  // 1. self-written rules take priority
  const rule = policy.rules.find((r) => r.match.files === shape)
  if (rule && rule.topology === 'serial' && tasks.length > 1) {
    decide(rootDir, 'routing-rule', `self-policy v${policy.version} rule [${shape}] → serial: ${rule.reason}`, cid)
    chat('manager', `📈 自优化规则生效 [${shape}] → 串行链（v${policy.version}，依据：${rule.reason}）`, undefined, cid)
    return [tasks[0]]
  }

  // 2. evolve: measure this shape's own history; if multi-worker keeps failing,
  //    WRITE A NEW RULE for this shape into the self-policy (self-modification)
  const hist = loadRouting(rootDir, cid).filter((r) => r.tasks > 1)
  if (hist.length < policy.thresholds.minSamples) return tasks
  const failRate = hist.filter((r) => r.outcome === 'failed').length / hist.length
  const singleOk = loadRouting(rootDir, cid).some((r) => r.tasks === 1 && r.outcome === 'success')
  if (failRate >= policy.thresholds.multiFailRateForSerial && singleOk) {
    const rule = {
      match: { files: shape },
      topology: 'serial' as const,
      reason: `${hist.length} 次多拆分失败率 ${Math.round(failRate * 100)}%（实测）→ 串行`,
      updatedAt: new Date().toISOString()
    }
    const rules = policy.rules.filter((r) => r.match.files !== shape)
    rules.push(rule)
    saveSelfPolicy(rootDir, { ...policy, rules }, `evolved rule [${shape}] → serial (failRate ${Math.round(failRate * 100)}%)`)
    chat('manager', `🧬 自我优化：为本形态 [${shape}] 写入新规则 → 串行链（v${policy.version + 1}）`, undefined, cid)
    decide(rootDir, 'routing-adjust', `multi-worker fail rate ${Math.round(failRate * 100)}% (${hist.length} runs) — falling back to serial chain`, cid)
    return [tasks[0]]
  }
  return tasks
}

/** Persist this pipeline's routing outcome for future planners — and, for a
 *  chat-bound run, project it onto the chat node as first-class metadata so
 *  every surface (card header, list, tray, mini map) reads the verdict
 *  instead of inferring it from prose. */
function saveRoutingOutcome(
  rootDir: string,
  rec: Omit<RoutingRecord, 'ts'> & { chatId?: NodeID }
): void {
  recordRouting(rootDir, { ts: new Date().toISOString(), ...rec })
  if (rec.chatId) {
    void patchNode(rootDir, rec.chatId, {
      outcome: rec.outcome,
      outcomeAt: new Date().toISOString(),
      fitness: rec.fitness,
      verified: rec.verified
    }).catch(() => undefined)
  }
}

/** Fire-and-forget: the loop reports progress through pipeline.chat events. */
export function startAdaptivePipeline(
  rootDir: string,
  opts: { parentId: NodeID; goal: string; maxRounds?: number; channel?: 'fork' | 'brief'; chatId?: NodeID }
): void {
  void runAdaptive(rootDir, opts).catch((e) => chat('final', `管线错误：${String(e)}`, undefined, opts.chatId))
}

async function runAdaptive(
  rootDir: string,
  opts: { parentId: NodeID; goal: string; maxRounds?: number; channel?: 'fork' | 'brief'; chatId?: NodeID }
): Promise<void> {
  const project0 = getActiveProject()
  const maxRounds = opts.maxRounds ?? project0?.policy.maxRounds ?? 5
  const channel = opts.channel ?? 'fork'
  const cid = opts.chatId
  // a retry (new message) clears the previous stop — this run is fresh
  if (cid) abortedChats.delete(cid)
  let baseId = opts.parentId
  const goalLines = opts.goal.split('\n').map((s) => s.trim()).filter(Boolean)
  const goalText = goalLines.length > 1 ? goalLines.map((l, i) => `${i + 1}. ${l}`).join(' ') : goalLines[0]
  let tasks: string[] = goalLines.length > 1 ? goalLines : [opts.goal.trim()]
  const seenTaskSets = new Set<string>()
  const normTasks = (arr: string[]): string =>
    arr.map((t) => t.toLowerCase().replace(/\s+/g, ' ').replace(/[。．.！!？?，,]+$/, '')).sort().join('|')
  // headline = the first task line, loosely normalized (state-chain §5.3:
  // deterministic stop signals must not depend on the model's exact wording)
  const headlineOf = (t: string): string => t.toLowerCase().replace(/\s+/g, ' ').slice(0, 160).trim()
  seenTaskSets.add(normTasks(tasks))
  let frontier = opts.parentId
  const shape = shapeKey(goalText)

  chat('manager', `已接受目标：${goalText}`, undefined, cid)
  const pipelineStart = Date.now()
  const firstTasks = () => tasks.length
  let roundsUsed = 0
  const historyRecords = loadRouting(rootDir, cid)
  const historyHint = historyRecords.length
    ? historyRecords
        .map((r) => `- 拆分 ${r.tasks} 任务 / ${r.rounds} 轮 → ${r.outcome}（${Math.round(r.tokens / 1000)}k tokens, ${r.wallSec}s）`)
        .join('\n')
    : ''
  if (historyHint) chat('manager', `📜 载入 ${historyRecords.length} 条历史路由经验`, undefined, cid)
  tasks = experienceAdjust(rootDir, cid, tasks, opts.goal)

  // ── pre-planner fast path: obvious new-file creation skips the planner
  // entirely — ONE model call total, the same as a raw baseline call, so the
  // light-task tier costs baseline parity while still getting syntax gates,
  // artifact closure and provider failover. Any failure falls through to the
  // planner + full pipeline below.
  let planLevels: string[][] | undefined
  let planCriteria: string[] = []
  let crossChecked = false
  let fastTried = false
  const tryFast = async (taskList: string[]): Promise<boolean> => {
    if (fastTried) return false
    if (process.env.OCC_NO_FAST) return false // test knob: force the heavy pipeline
    fastTried = true
    return tryFastPath(rootDir, opts.goal, taskList, cid)
  }
  if (!project0?.policy.disableFastPath && (await tryFast([opts.goal]))) {
    return
  }

  // ── round-0 planner: Jev cascade — LOCAL/cloud Jev decides the ROUTE cheaply;
  // the structured planner (JSON-DAG + success criteria) then produces the plan.
  // Jev replaces only the route guess, never the plan itself.
  try {
    if (jevEnabled()) {
      try {
        const j = await jevRoute(opts.goal)
        decide(rootDir, 'plan-jev', `route=${j.mode} parallel=${j.parallel} conf=${j.confidence} backend=${j.backend ?? 'openrouter'} (${Math.round(j.latencyMs ?? 0)}ms)`, cid)
        if (j.mode === 'answer') {
          // closure applies to every path: ANSWER is only legal when the goal
          // names no missing creation targets — a wrong ANSWER skips the work
          const missing = missingArtifacts(rootDir, opts.goal)
          if (missing.length === 0) {
            chat('manager', '简单目标 — 直接回答，不展开执行', undefined, cid)
            chat('final', opts.goal, undefined, cid)
            return
          }
          chat('manager', `Jev 判定直接回答，但缺少产物：${missing.join(', ')} — 改走执行`, undefined, cid)
          tasks = [opts.goal.trim()]
        } else {
          // build route confirmed — the structured plan below decides tasks/levels
          if (j.parallel && goalLines.length > 1) tasks = goalLines
        }
      } catch (e) {
        chat('manager', `Jev 路由不可用（${String(e).slice(0, 60)}）— 回退 GLM 规划`, undefined, cid)
      }
    }
    {
      if (process.env.OCC_DEBUG) console.error('[DBG] planner calling…')
      const plan = await planGoal(rootDir, opts.goal, historyHint)
      if (process.env.OCC_DEBUG) console.error('[DBG] planner →', plan.mode, JSON.stringify(plan.tasks))
      if (plan.mode === 'answer') {
        // closure applies to every path: ANSWER is only legal when the goal
        // names no missing creation targets — a wrong ANSWER skips the work
        const missing = missingArtifacts(rootDir, opts.goal)
        if (missing.length === 0) {
          chat('manager', '简单目标 — 直接回答，不展开执行', undefined, cid)
          chat('final', plan.answer || opts.goal, undefined, cid)
          return
        }
        chat('manager', `规划器建议直接回答，但缺少产物：${missing.join(', ')} — 改走执行`, undefined, cid)
        tasks = [opts.goal.trim()]
      } else {
        tasks = plan.tasks
        if (plan.criteria.length > 0) {
          planCriteria = plan.criteria
          chat('manager', `🎯 评估先行：成功标准 ${plan.criteria.length} 条已在行动前定义`, undefined, cid)
          decide(rootDir, 'plan-criteria', plan.criteria.join(' | ').slice(0, 250), cid)
        }
        if (plan.levels && plan.levels.length > 1) {
          planLevels = plan.levels
          decide(rootDir, 'plan-dag', `levels: ${plan.levels.map((l) => l.length).join('→')}`, cid)
        }
      }
    }
    decide(rootDir, 'plan', `build: ${tasks.length} task(s)`, cid)
    chat(
      'manager',
      `规划：${tasks.length} 个首轮任务 — ${tasks.length > 1 ? '并行 fan-out' : '串行链就绪'}`,
      undefined,
      cid
    )
  } catch (e) {
    chat('manager', `规划器不可用（${String(e).slice(0, 80)}）— 回退直接执行`, undefined, cid)
  }

  // ── fast path retry with planner-refined tasks (only if the pre-planner
  // attempt never ran — e.g. the goal looked heavy until the plan clarified it)
  // stop landed during planning / route selection
  if (cid && abortedChats.has(cid)) {
    chat('manager', '■ 已按你的要求停止（快路径前）', undefined, cid)
    chat('final', '已按你的要求停止执行。', undefined, cid)
    return
  }
  if (!project0?.policy.disableFastPath && (await tryFast(tasks))) {
    return
  }

  let spent = 0
  let lastPerWorker = 0
  // repeat-round gate state: previous round's fitness + the headline the
  // previous round actually dispatched (measured post-green burn: 82%)
  let prevFitness = -1
  let lastHeadline = ''

  for (let round = 1; round <= maxRounds; round++) {
    // stop pressed while planning / between rounds → land the stop as final
    if (cid && abortedChats.has(cid)) {
      chat('manager', '■ 已按你的要求停止（派发前）', undefined, cid)
      chat('final', '已按你的要求停止执行。', undefined, cid)
      return
    }
    // budget gate: remind + wait for confirmation when over budget (§ cost planning)
    const gate = await budgetGate(rootDir, cid, round, tasks, spent, lastPerWorker)
    if (process.env.OCC_DEBUG) console.error('[DBG] round', round, 'gate →', gate)
    if (gate === 'cancel') {
      chat('final', '已按你的要求取消本轮执行。', undefined, cid)
      await saveFrontier(rootDir, cid, frontier)
      saveRoutingOutcome(rootDir, { chatId: cid, shape, tasks: firstTasks(), rounds: round, outcome: 'failed', tokens: spent, wallSec: Math.round((Date.now() - pipelineStart) / 1000), criteria: planCriteria })
      return
    }

    chat('manager', `第 ${round}/${maxRounds} 轮：派发 ${tasks.length} 个 worker`, undefined, cid)

    // ── shared round snapshot: ONE copy of mainline@now for the whole round
    // instead of one per worker (IO ×N saved on parallel fan-out)
    if (process.env.OCC_DEBUG) console.error('[DBG] round snapshot…')
    const roundSnapDir = join(rootDir, '.occ', 'snapshots', `round-${nanoid(8)}`)
    await copyTree(rootDir, roundSnapDir)
    if (process.env.OCC_DEBUG) console.error('[DBG] round snapshot done, hash…')
    const roundBase: InheritPlan['workspace']['base'] = {
      kind: 'snapshot',
      contentHash: await hashDirFast(roundSnapDir),
      label: `round${round}@${new Date().toISOString().slice(0, 16)}`,
      dir: roundSnapDir
    }
    const roundPlan: InheritPlan = {
      sources: [],
      compose: { mode: 'concat', order: 'explicit', dedupe: false, labelSources: false },
      budget: { maxTokens: 0, onOverflow: 'truncate-tail' },
      workspace: { base: roundBase, apply: [], onConflict: 'agent' },
      channel
    }

    // stigmergy: shared blackboard must exist before workers start
    await ensureBlackboard(rootDir)

    // ── variant competition (M↑ with selection): when this shape's LAST run
    // failed, retry with K=3 DIVERSE strategy variants; the acceptance
    // verifier picks the winner. Only for single-task goals.
    const shapeFailures = historyRecords.filter((r) => r.shape === shape && r.outcome === 'failed')
    const lastShapeRunFailed =
      shapeFailures.length > 0 &&
      Math.max(...shapeFailures.map((r) => Date.parse(r.ts))) >
        Math.max(...historyRecords.filter((r) => r.outcome === 'success').map((r) => Date.parse(r.ts)), 0)

    // ── concurrency cap from policy (§4.4 scheduler, minimal form)
    const cap = Math.max(1, getActiveProject()?.policy.concurrency ?? 4)
    let chunks: string[][] = []
    const isVariantRound =
      lastShapeRunFailed && tasks.length === 1
    if (isVariantRound) {
      // variant competition: three diverse strategies race on the same task.
      // TRUE diversity: each variant round-robins a different usable model.
      const strategies = [
        { tag: 'A', hint: '策略A·最小改动：用最直接、最少代码的方式完成任务，不做额外发挥。' },
        { tag: 'B', hint: '策略B·稳健实现：完整实现每一步，每步都实际运行验证。' },
        { tag: 'C', hint: '策略C·测试先行：先写验证脚本/命令，再实现直到全部通过。' }
      ]
      // reproduction of fit strategies: previous winner of this shape goes first
      const preferred = loadSelfPolicy(rootDir).preferredStrategy?.[shape]
      if (preferred) strategies.sort((a, b) => (b.tag === preferred ? 1 : 0) - (a.tag === preferred ? 1 : 0))
      const lines = strategies.map((s) => `${s.hint}\n任务：${tasks[0]}\n（你是变体 ${s.tag}）`)
      for (let i = 0; i < lines.length; i += cap) chunks.push(lines.slice(i, i + cap))
      chat('manager', `🧬 变体竞争：上轮同形态失败 — 派 ${lines.length} 个异构变体并行（跨模型）`, undefined, cid)
      decide(rootDir, 'variants', `${lines.length} strategy variants (A/B/C) on failed shape`, cid)
    } else {
      for (let i = 0; i < tasks.length; i += cap) chunks.push(tasks.slice(i, i + cap))
    }
    // structured DAG: dependency levels become waves (barrier + merge between)
    if (planLevels && !isVariantRound) {
      chunks.length = 0
      for (const lvl of planLevels) chunks.push(lvl)
    }
    const hasLevels = planLevels !== undefined && !isVariantRound

    // TRUE model diversity: variant rounds round-robin every usable
    // (provider, model) pair — genuine model-family diversity, not prompts
    const usableModels = isVariantRound ? usableModelRefs() : []

    // workers run concurrently within a chunk; chunks run as sequential waves.
    // base = mainline@now (shared snapshot) so every worker sees ALL prior
    // rounds' merged work; conversation context comes from the fork transcript
    const BB_HINT =
      '\n\n协作约定：工作区根目录有 BLACKBOARD.md（兄弟 agent 的发现共享板）——开工前先读一遍；完成关键步骤后把你的发现追加一行到末尾（格式：- [发现] 说明）。不要删除他人内容。' +
      '\n工作记忆约定：把你的计划、关键中间结果和待办写进工作区根目录的 notes.md，并随进度更新它——长任务中对话历史会被压实，notes.md 是你唯一可靠的记忆；忘记之前的进展时，先读 notes.md。'
    const childIds: NodeID[] = []
    let waveStart = 0
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci]
      for (const task of chunk) {
        const vi = childIds.length
        const variantPlan =
          isVariantRound && usableModels.length > 0
            ? { ...roundPlan, providerRef: usableModels[vi % usableModels.length].ref }
            : roundPlan
        const res = await createInheritNode(rootDir, variantPlan, {
          parents: [baseId],
          kind: 'fork',
          channel,
          title: task.slice(0, 24) || `worker-r${round}`,
          kickoff: task + BB_HINT + '\n\n完成标准（必须遵守）：改动后必须实际运行/读回验证（运行脚本或读取文件），最终回复中给出验证证据，再声明任务完成。' + (planCriteria.length > 0 ? '\n\n验收标准（评估先行——完成后逐条自我核验，证据写进最终回复）：\n' + planCriteria.map((s) => '- ' + s).join('\n') : '') + await projectContextHint(rootDir) + await projectStateHint(rootDir) + await entityHint(rootDir) + await skillsHint(rootDir),
          chatId: cid
        })
        childIds.push(res.node.id)
        chat('worker', `▸ 已派发：${task}`, res.node.id, cid)
      }
      if (chunks.length > 1) {
        await waitTerminal(rootDir, childIds, 10 * 60 * 1000)
        // DAG waves: land this level into mainline so the NEXT level's base
        // includes it — dependencies are meaningless without mid-round merge
        if (hasLevels && ci < chunks.length - 1 && !isVariantRound) {
          let appliedW = 0
          for (const id of childIds.slice(waveStart)) {
            const r = await applyNodeToMainline(rootDir, id).catch(() => ({ ok: false, message: '' }))
            if (r.ok && !r.message.startsWith('0 applied, 0 deleted')) appliedW++
          }
          if (appliedW > 0) {
            decide(rootDir, 'wave-merge', `${appliedW} workspace(s) merged for next level`, cid)
            chat('manager', `⚡ 第 ${ci + 1} 层已合并——下一层基于其产出开工`, undefined, cid)
          }
        }
        waveStart = childIds.length
      }
    }

    // structured marker for the phase stepper: workers exist now, so the RUN
    // phase starts here — the planner's decisions alone cannot say "executing"
    decide(rootDir, 'dispatch', `round ${round}: ${childIds.length} worker(s) for ${tasks.length} task(s)`, cid)

    await waitTerminal(rootDir, childIds, 10 * 60 * 1000)

    // gate bookkeeping: what this round actually dispatched
    lastHeadline = tasks.length > 0 ? headlineOf(tasks[0]) : ''

    const graph = await getGraph(rootDir)
    const finished: NodeID[] = []
    const tails = new Map<NodeID, string>()
    let roundTokens = 0
    for (const id of childIds) {
      const n = graph.nodes[id]
      if (!n) continue
      roundTokens += (n.tokenUsage?.input ?? 0) + (n.tokenUsage?.output ?? 0)
      if (n.status === 'completed' || n.status === 'frozen' || n.status === 'archived') finished.push(id)
      const tail = (await lastAssistantText(rootDir, n)).slice(0, 500)
      tails.set(id, tail)
      chat('worker', `▪ ${n.title} [${n.status}] ${tail ? '→ ' + tail : '(无输出)'}`, id, cid)
    }
    spent += roundTokens
    if (finished.length > 0) lastPerWorker = Math.round(roundTokens / finished.length)
    if (finished.length === 0) {
      // Slow ≠ dead (stop-condition family, the mirror of the 82% finding:
      // that one burned post-green, this one killed healthy workers).
      // waitTerminal timing out now is NOT proof of failure — a deepseek
      // worker can legitimately spend >10min on a multi-step repair. Check
      // the evidence store (node status = projection of live sessions) and
      // grant up to 2 x 8min of grace before declaring a worker wipe.
      let g4 = graph
      for (let grace = 1; grace <= 2; grace++) {
        g4 = await getGraph(rootDir)
        const alive = childIds.some((id) => g4.nodes[id]?.status === 'running')
        if (!alive) break
        chat('manager', `⏳ worker 仍在活跃工作（宽限 ${grace}/2，再等 ≤8 分钟）——按节点状态判断，不用定时器误杀`, undefined, cid)
        decide(rootDir, 'worker-grace', `active workers past waitTerminal timeout — grace ${grace}/2`, cid)
        await waitTerminal(rootDir, childIds, 8 * 60 * 1000)
      }
      g4 = await getGraph(rootDir)
      finished.length = 0
      tails.clear()
      roundTokens = 0
      for (const id of childIds) {
        const n = g4.nodes[id]
        if (!n) continue
        roundTokens += (n.tokenUsage?.input ?? 0) + (n.tokenUsage?.output ?? 0)
        if (n.status === 'completed' || n.status === 'frozen' || n.status === 'archived') finished.push(id)
        const tail = (await lastAssistantText(rootDir, n)).slice(0, 500)
        tails.set(id, tail)
      }
      spent += roundTokens
      if (finished.length > 0) lastPerWorker = Math.round(roundTokens / finished.length)
    }
    if (finished.length === 0) {
      const rateLimited = childIds.some((id) => {
        const n = graph.nodes[id]
        return !!n?.error && /429|上限|quota|rate.?limit/i.test(n.error)
      })
      chat(
        'final',
        rateLimited
          ? '⚠️ provider 限流/配额已用尽（429）——额度恢复后重试即可，无需改代码'
          : '所有 worker 失败 — 管线停止',
        undefined,
        cid
      )
      void updateProjectState(rootDir, goalText, 'failed', '所有 worker 失败——可重发目标续跑')
      saveRoutingOutcome(rootDir, {
        chatId: cid,
        shape,
        tasks: firstTasks(),
        rounds: round,
        criteria: planCriteria,
        outcome: 'failed',
        tokens: spent,
        wallSec: Math.round((Date.now() - pipelineStart) / 1000)
      })
      roundsUsed = round
      return
    }

    // ── merge-back: land finished workers into the project root so closure
    // and the verifier both see the merged reality.
    // VARIANT ROUNDS are the exception: competing implementations must NOT be
    // merged together (franken-merge) — only the verified winner lands, after
    // the verifier's verdict.
    const variantRound = lastShapeRunFailed && tasks.length === 1
    let applied = 0
    if (!variantRound) {
      for (const id of finished) {
        const r = await applyNodeToMainline(rootDir, id).catch(() => ({ ok: false, message: '' }))
        if (r.ok && !r.message.startsWith('0 applied, 0 deleted')) applied++
      }
      if (applied > 0) {
        decide(rootDir, 'merge-back', `${applied} workspace(s) applied to mainline`, cid)
        chat('manager', `⇩ ${applied} 个工作区已合并进项目根`, undefined, cid)
      }
    } else {
      chat('manager', `🧬 变体轮：${finished.length} 个实现待验收选优（暂不合并）`, undefined, cid)
    }
    // stigmergy: union workers' blackboard findings into the shared board
    await mergeBlackboardFromWorkers(
      rootDir,
      finished.map((id) => graph.nodes[id]?.workDir).filter((d): d is string => !!d && existsSync(join(d, 'BLACKBOARD.md')))
    )

    // artifact closure on the merged root
    const missing = missingArtifacts(rootDir, goalText)
    if (missing.length > 0 && round < maxRounds) {
      decide(rootDir, 'closure', `merged but missing: ${missing.join(', ')}`, cid)
      chat('manager', `第 ${round} 轮已合并，但缺少产物：${missing.join(', ')} — 延长执行`, undefined, cid)
      tasks = missing.map((f) => `原目标：${goalText}。创建缺失的文件 ${f}（已有内容保持不变）。写入后验证存在，然后报告任务完成。`)
      baseId = frontier
      continue
    }

    // ── verifier value learning (self-decided QA depth): if the acceptance
    // verifier has run ≥3 times for this goal shape and NEVER caught a real
    // problem (always DONE first pass), it is pure overhead for this shape —
    // skip it and accept worker self-reports + artifact closure.
    const shapeHist = loadRouting(rootDir, cid).filter((r) => r.shape === shape && r.verified !== undefined)
    const verifiedRuns = shapeHist.filter((r) => r.verified === true)
    const caught = shapeHist.filter((r) => r.verifyCaught === true).length
    const skipVerifier = verifiedRuns.length >= 3 && caught === 0
    if (skipVerifier) {
      const wallSec = Math.round((Date.now() - pipelineStart) / 1000)
      chat(
        'manager',
        `📉 验收价值学习：[${shape}] 近 ${verifiedRuns.length} 次验收从未发现问题 — 本轮跳过验收员（省 ~5-8k tokens），闭环校验照常`,
        undefined,
        cid
      )
      decide(rootDir, 'verify-skip', `shape ${shape}: ${verifiedRuns.length} verified runs, 0 caught — verifier skipped`, cid)
      const answer = tails.size
        ? [...tails.values()].map((t) => `• ${t.replace(/\s+$/, '')}`).join('\n')
        : '(workers self-reported complete)'
      chat('final', answer + '（轻任务通道：跳过验收）', finished[0] ?? frontier, cid)
      await saveFrontier(rootDir, cid, frontier)
      saveRoutingOutcome(rootDir, {
        chatId: cid,
        shape,
        tasks: firstTasks(),
        rounds: round,
        criteria: planCriteria,
        outcome: 'success',
        tokens: spent,
        wallSec,
        verified: false,
        verifySkipped: true
      })
      return
    }

    // stop pressed while workers were running → land the stop before verification
    if (cid && abortedChats.has(cid)) {
      chat('manager', '■ 已按你的要求停止（验收前）', undefined, cid)
      chat('final', '已按你的要求停止执行。', undefined, cid)
      return
    }

    // ── acceptance verifier: tools ON, workspace = merged root, judges
    // ── acceptance cascade, stage 1: Jev fast judge (~$0.0001, <1s) on the
    // merged evidence. High-confidence "goal met" accepts WITHOUT spawning the
    // GLM verifier node (saves ~5-20k tokens/run). Any doubt escalates.
    if (jevEnabled() && finished.length > 0) {
      try {
        const evidence = [...tails.values()].join('\n').slice(0, 4000)
        const jv = await jevGoalMet(goalText, evidence)
        decide(rootDir, 'verify-jev', `goal_met probability=${jv.probability.toFixed(2)}`, cid)
        if (jv.met && jv.probability >= 0.85) {
          const wallSec = Math.round((Date.now() - pipelineStart) / 1000)
          const prevVerified = loadRouting(rootDir, cid).filter((r) => r.chatId === cid && r.verified)
          const prevTok = prevVerified.length
            ? Math.round(prevVerified.reduce((a, r) => a + r.tokens, 0) / prevVerified.length)
            : 0
          let delta = ''
          if (prevTok > 0) {
            const nowK = Math.round(spent / 1000)
            const pct = Math.round(((prevTok - spent) / prevTok) * 100)
            delta = `\n\n(自我评估：本轮 ${wallSec}s / ${nowK}k tokens | 本聊天历史均值 ${Math.round(prevTok / 1000)}k — ${pct >= 0 ? '省 ' + pct + '%' : '多花 ' + -pct + '%'}；Jev 验收通过 conf=${jv.probability.toFixed(2)})`
          }
          chat('final', `✅ 验收通过（Jev 级联 conf=${jv.probability.toFixed(2)}）。` + suffixOf(applied) + delta, finished[0], cid)
          void updateProjectState(rootDir, goalText, 'success', `Jev 快筛 conf=${jv.probability.toFixed(2)}` + suffixOf(applied))
          await saveFrontier(rootDir, cid, frontier)
          saveRoutingOutcome(rootDir, {
            chatId: cid,
            shape,
            tasks: firstTasks(),
            rounds: round,
            outcome: 'success',
            tokens: spent,
            wallSec,
            verified: true,
            jevAccepted: true,
            criteria: planCriteria
          })
          return
        }
        chat('manager', `Jev 快筛不确定（p=${jv.probability.toFixed(2)}）— 升级 GLM 验收员`, undefined, cid)
      } catch (e) {
        chat('manager', `Jev 验收不可用（${String(e).slice(0, 60)}）— 直接 GLM 验收`, undefined, cid)
      }
    }

    // FUNCTIONALLY (runs code / reads files). The pipeline does not trust
    // worker self-reports alone — it verifies and decides for itself.
    const evaluation = await createInheritNode(
      rootDir,
      {
        sources: finished.map((id) => ({ from: { nodeId: id }, take: ['outputs' as const] })),
        compose: { mode: 'digest-merge', order: 'explicit', dedupe: true, labelSources: true },
        budget: { maxTokens: project_tokenBudget(rootDir), onOverflow: 'truncate-tail' },
        verify: true,
        workspace: {
          base: {
            kind: 'snapshot',
            contentHash: await hashDirFast(rootDir),
            label: `verify@${new Date().toISOString().slice(0, 16)}`,
            dir: rootDir
          },
          apply: [],
          onConflict: 'agent'
        },
        channel: 'brief'
      },
      {
        parents: [baseId, ...finished],
        kind: 'merge',
        title: `verify r${round}`,
        kickoff:
          `You are the ACCEPTANCE VERIFIER. Original goal: "${goalText}". ` +
          `The inherited blocks summarize what workers claim, and this workspace IS ` +
          `the merged project root. Verify FUNCTIONALLY: run the code, read the named ` +
          `files, check every requirement (tools are for verification only — do not modify files). ` +
          (planCriteria.length > 0
            ? `成功标准（评估先行定义——逐条独立核验，每条给出 PASS 或 FAIL 及证据）：\n${planCriteria.map((s, i) => `标准${i + 1}: ${s}`).join('\n')}\n` +
              `判定规则：全部 PASS → DONE；任何 FAIL → CONTINUE 并给出修复任务。\n`
            : '') +
          `${EVALUATOR_FORMAT}` + qualityGatesHint(rootDir) + await projectContextHint(rootDir) + await projectStateHint(rootDir) + await entityHint(rootDir) + await skillsHint(rootDir),
        chatId: cid
      }
    )
    chat('manager', `第 ${round} 轮结果已合并 → 验收中`, evaluation.node.id, cid)
    frontier = evaluation.node.id

    await waitTerminal(rootDir, [evaluation.node.id], 8 * 60 * 1000)
    const eg = await getGraph(rootDir)
    const en = eg.nodes[evaluation.node.id]
    let text = en ? await lastAssistantText(rootDir, en) : ''
    roundsUsed = round
    if (!text) {
      chat('final', '验收员未产出结论（可能是模型侧问题）— 停止', undefined, cid)
      return
    }
    chat('manager', text.slice(0, 800), evaluation.node.id, cid)
    decide(rootDir, 'verdict', text.slice(0, 300), cid)

    const verdictDone = /VERDICT:\s*DONE/i.test(text)
    const fitnessMatch = /FITNESS:\s*([0-9.]+)/i.exec(text)
    const fitness = fitnessMatch ? Math.max(0, Math.min(1, Number(fitnessMatch[1]))) : verdictDone ? 1 : 0

    // variant competition: the verifier picks the winning variant; ONLY the
    // winner's workspace lands in the project root (no franken-merge)
    let winnerId: NodeID | null = null
    if (variantRound && finished.length > 0) {
      const winMatch = /WINNER:\s*v?([0-9]+)/i.exec(text)
      const winIdx = winMatch ? Math.min(finished.length, Math.max(1, Number(winMatch[1]))) - 1 : 0
      winnerId = finished[winIdx] ?? finished[0]
      const wr = await applyNodeToMainline(rootDir, winnerId).catch(() => ({ ok: false, message: '' }))
      chat('manager', `🧬 冠军判定：变体 ${winIdx + 1}/${finished.length}${wr.ok ? ' — 已合并进项目根' : '（合并失败）'}`, winnerId, cid)
      decide(rootDir, 'variant-winner', `variant ${winIdx + 1} of ${finished.length} applied`, cid)
    }
    const closureMissing = verdictDone ? missingArtifacts(rootDir, goalText) : []

    // evaluator says DONE but the goal's named artifacts never landed →
    // extend instead of declaring victory
    if (verdictDone && closureMissing.length > 0 && round < maxRounds) {
      decide(rootDir, 'closure', `DONE but missing: ${closureMissing.join(', ')} — extending`, cid)
      chat('manager', `验收员判定完成，但缺少产物：${closureMissing.join(', ')} — 延长执行`, undefined, cid)
      tasks = closureMissing.map((f) => `原目标：${goalText}。创建缺失的文件 ${f}（已有内容保持不变）。写入后验证存在，然后报告任务完成。`)
      baseId = evaluation.node.id
      continue
    }

    if (verdictDone || round === maxRounds) {
      const answer = text.replace(/VERDICT:\s*\w+/i, '').trim()
      const wallSec = Math.round((Date.now() - pipelineStart) / 1000)

      // ── cross-model double-check (缺口C): the verifier can be wrong too.
      // A DONE with weak fitness gets ONE re-verification by a DIFFERENT
      // model family before the pipeline may declare victory.
      const fit = Number(/FITNESS:\s*([0-9.]+)/i.exec(text)?.[1] ?? '1')
      if (verdictDone && fit < 0.6 && round < maxRounds && !crossChecked) {
        crossChecked = true
        const chain2 = resolveAgentModelChain(project0?.policy.defaultModel)
        const alt = chain2[1] ?? chain2[0]
        chat('manager', `🔍 验收员也可能错——fitness ${fit.toFixed(2)} < 0.6，换 ${alt.provider.id}/${alt.model} 交叉复核一次`, undefined, cid)
        const eval2 = await createInheritNode(
          rootDir,
          {
            sources: finished.map((id) => ({ from: { nodeId: id }, take: ['outputs' as const] })),
            compose: { mode: 'digest-merge', order: 'explicit', dedupe: true, labelSources: true },
            budget: { maxTokens: project_tokenBudget(rootDir), onOverflow: 'truncate-tail' },
            verify: true,
            workspace: {
              base: { kind: 'snapshot', contentHash: await hashDirFast(rootDir), label: `cross-verify@${new Date().toISOString().slice(0, 16)}`, dir: rootDir },
              apply: [],
              onConflict: 'agent'
            },
            channel: 'brief',
            providerRef: `${alt.provider.id}/${alt.model}`
          },
          {
            parents: [baseId, ...finished],
            kind: 'merge',
            title: `cross-verify r${round}`,
            kickoff:
              `You are the CROSS-CHECK VERIFIER. A previous verifier judged this goal DONE but with weak fitness. ` +
              `Original goal: "${goalText}". Independently re-verify with your own methods; do not trust the prior verdict. ` +
              (planCriteria.length > 0 ? `成功标准（逐条核验）：\n${planCriteria.map((s, i) => `标准${i + 1}: ${s}`).join('\n')}\n` : '') +
              `${EVALUATOR_FORMAT}` + qualityGatesHint(rootDir),
            chatId: cid
          }
        )
        frontier = eval2.node.id
        await waitTerminal(rootDir, [eval2.node.id], 8 * 60 * 1000)
        const eg2 = await getGraph(rootDir)
        const text2 = eg2.nodes[eval2.node.id] ? await lastAssistantText(rootDir, eg2.nodes[eval2.node.id]) : ''
        chat('manager', `🔍 交叉复核：${text2.slice(0, 300)}`, eval2.node.id, cid)
        decide(rootDir, 'cross-verify', text2.slice(0, 250), cid)
        const stillDone = /VERDICT:\s*DONE/i.test(text2)
        if (!stillDone) {
          // the second verifier overruled — continue the loop with its repair task
          const lines2 = text2.split('\n').map((l) => l.trim()).filter((l2) => l2 && !/^VERDICT:/i.test(l2) && !/^FITNESS:/i.test(l2) && !/^标准\d/i.test(l2))
          tasks = lines2.slice(0, 1).length > 0 ? [lines2.slice(0, 1)[0] || `继续完成目标：${goalText}`] : [`继续完成目标：${goalText}`]
          baseId = eval2.node.id
          applied = 0
          prevFitness = fitness
          continue
        }
        text = text2 // confirmed — carry the cross-checked verdict forward
        frontier = eval2.node.id
      }


      // reproduction (C↑): if this was a variant round, record the winning
      // strategy so future same-shape bursts reproduce it first
      if (variantRound && finished.length >= 2) {
        const winMatch = /WINNER:\s*v?([0-9]+)/i.exec(text)
        if (winMatch) {
          const winIdx = Math.min(finished.length, Math.max(1, Number(winMatch[1]))) - 1
          const tag = ['A', 'B', 'C'][winIdx]
          if (tag) {
            const pol = loadSelfPolicy(rootDir)
            pol.preferredStrategy = { ...pol.preferredStrategy, [shape]: tag }
            saveSelfPolicy(rootDir, pol, `reproducing strategy ${tag} for [${shape}] (verifier-picked winner)`)
            chat('manager', `🧬 策略 ${tag} 入选为本形态优选（下次失败重试优先繁殖）`, undefined, cid)
          }
        }
      }

      // improvement delta vs this chat's previous verified pipelines
      // improvement delta vs this chat's previous verified pipelines
      const prevVerified = loadRouting(rootDir, cid).filter((r) => r.chatId === cid && r.verified)
      const prevTok = prevVerified.length
        ? Math.round(prevVerified.reduce((a, r) => a + r.tokens, 0) / prevVerified.length)
        : 0
      let delta = ''
      if (prevTok > 0) {
        const nowK = Math.round(spent / 1000)
        const pct = Math.round(((prevTok - spent) / prevTok) * 100)
        delta = `\n\n(自我评估：本轮 ${wallSec}s / ${nowK}k tokens | 本聊天历史均值 ${Math.round(prevTok / 1000)}k tokens — ${pct >= 0 ? '省 ' + pct + '%' : '多花 ' + -pct + '%'}；验收${verdictDone ? '通过' : '达轮次上限'})`
      }
      chat('final', (answer || '(已完成 — 无最终文本)') + suffixOf(applied) + delta, evaluation.node.id, cid)
      void updateProjectState(rootDir, goalText, 'success', (answer || '').slice(0, 300) + suffixOf(applied))
      decide(rootDir, 'merge-back', `${applied} workspace(s) applied to mainline`, cid)
      await saveFrontier(rootDir, cid, frontier)
      saveRoutingOutcome(rootDir, {
        chatId: cid,
        shape,
        tasks: firstTasks(),
        rounds: round,
        criteria: planCriteria,
        outcome: verdictDone ? 'success' : 'failed',
        tokens: spent,
        wallSec,
        verified: verdictDone,
        verifyCaught: !verdictDone,
        fitness
      })
      return
    }

    // dynamic extension: next subtasks come from the evaluator's lines.
    // If the evaluator just re-issues a task set we already ran, converge.
    // Verdict boilerplate (VERDICT / FITNESS / 标准N) is NOT a task — the
    // criteria lines used to be dispatched as round-2 "sub-tasks" verbatim.
    const next = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^VERDICT:/i.test(l) && !/^FITNESS:/i.test(l) && !/^标准\s*\d/i.test(l) && !l.startsWith('#'))
      .slice(0, 3)
    if (next.length && seenTaskSets.has(normTasks(next))) {
      const answer = text.replace(/VERDICT:\s*\w+/i, '').trim()
      chat('final', (answer || 'worker 报告目标已完成。') + '（重复任务 — 已收敛）', evaluation.node.id, cid)
      return
    }
    // repeat-round gate (确定性 stop-condition): the evaluator circling the
    // SAME objective round after round is how 82% of a passing pipeline's
    // tokens burned post-green (3.38M of 4.17M on one schedule-jitter task).
    // If the repair list re-issues the same HEADLINE as the round we just ran
    // AND fitness did not improve, stop re-dispatching — stop-conditions are
    // the judge, not the model's optimism.
    if (next.length > 0 && lastHeadline && headlineOf(next[0]) === lastHeadline && fitness <= prevFitness) {
      const answer = text.replace(/VERDICT:\s*\w+/i, '').trim()
      decide(
        rootDir,
        'repeat-gate',
        `evaluator re-issued the same headline twice with fitness ${fitness.toFixed(2)} (prev ${prevFitness < 0 ? 'n/a' : prevFitness.toFixed(2)}) — stopping instead of re-dispatching`,
        cid
      )
      chat(
        'final',
        (answer || '验收员判定仍未达标。') +
          '\n\n（重复轮闸门：验收员连续两轮指派同一目标且 fitness 无提升——按确定性判据停止重派。给出新的具体指令即可续跑。）',
        evaluation.node.id,
        cid
      )
      await saveFrontier(rootDir, cid, frontier)
      saveRoutingOutcome(rootDir, {
        chatId: cid,
        shape,
        tasks: firstTasks(),
        rounds: round,
        criteria: planCriteria,
        outcome: 'failed',
        tokens: spent,
        wallSec: Math.round((Date.now() - pipelineStart) / 1000),
        verified: false,
        verifyCaught: true,
        fitness
      })
      roundsUsed = round
      return
    }
    tasks = next.length ? next : [goalText]
    seenTaskSets.add(normTasks(tasks))
    prevFitness = fitness
    baseId = evaluation.node.id // inheritance chain grows through the review node
  }
}

// ───────────────────────── observer (§8.1) ─────────────────────────

const observers = new Set<string>()
// sessionId -?first time we saw the session stuck in provider retry
const retrySince = new Map<string, number>()
const RETRY_TIMEOUT_MS = 5 * 60 * 1000

export function ensureObserver(rootDir: string): void {
  if (observers.has(rootDir)) return
  observers.add(rootDir)

  const applyStatus = async (sessionId: string, type: string | undefined) => {
    // native agent sessions manage their own status transitions
    if (isAgentSession(sessionId)) return
    const graph = await getGraph(rootDir)
    for (const node of Object.values(graph.nodes)) {
      if (node.sessionId !== sessionId) continue
      if (type === 'idle' && node.status === 'running') {
        await transitionNode(rootDir, node.id, 'completed').catch(() => undefined)
      } else if (type === 'busy' && (node.status === 'completed' || node.status === 'awaiting_input')) {
        await transitionNode(rootDir, node.id, 'running').catch(() => undefined)
      } else if (type === 'awaiting' && node.status === 'running') {
        await transitionNode(rootDir, node.id, 'awaiting_input').catch(() => undefined)
      }
      return
    }
  }

  subscribeEvents({
    onEvent: (e) => {
      const props = (e.properties ?? {}) as Record<string, unknown>
      const sid = (props.sessionID ?? props.sessionId) as string | undefined
      const info = props.info as { id?: string } | undefined
      const type = String(e.type ?? '')
      if (sid) {
        if (type.includes('idle')) void applyStatus(sid, 'idle')
        else if (type.includes('busy')) void applyStatus(sid, 'busy')
        else if (type.toLowerCase().includes('permission')) void applyStatus(sid, 'awaiting')
        else if (type.includes('error')) void applyStatus(sid, 'error')
      } else if (info?.id && type.includes('idle')) {
        void applyStatus(info.id, 'idle')
      }
    }
  })

  // reconciliation poll -?events can drop, status must converge (§8.1).
  // GET /session/status only lists ACTIVE sessions: a running node whose
  // session is absent from the map has gone idle -?completed.
  setInterval(() => {
    void (async () => {
      try {
        const graph = await getGraph(rootDir)
        const statuses = await ocApi.getStatus().catch(() => null)
        if (!statuses) return
        for (const node of Object.values(graph.nodes)) {
          if (!node.sessionId) continue
          if (isAgentSession(node.sessionId)) continue // native sessions self-manage
          if (node.status !== 'running' && node.status !== 'awaiting_input' && node.status !== 'provisioning') continue
          const s = statuses[node.sessionId]
          const type = s?.type
          if (type === 'busy') {
            await applyStatus(node.sessionId, 'busy')
          } else if (type === 'awaiting') {
            await applyStatus(node.sessionId, 'awaiting')
          } else if (type === 'retry') {
            // model call failing -?opencode retries on its own; if it never
            // recovers (e.g. provider 403), fail the node instead of ghosting
            const since = retrySince.get(node.sessionId) ?? Date.now()
            retrySince.set(node.sessionId, since)
            if (Date.now() - since > RETRY_TIMEOUT_MS) {
              retrySince.delete(node.sessionId)
              await patchNode(rootDir, node.id, {
                status: 'failed',
                error: 'provider retry timeout -?model call keeps failing (check provider credentials/region)'
              }).catch(() => undefined)
            }
            continue
          } else {
            retrySince.delete(node.sessionId)
            // a stuck session can be ABSENT from the status map (no active
            // turn registered). Only complete when a real assistant turn
            // exists -?otherwise the model never ran (provider failure).
            const msgs = await ocApi.listMessages(node.sessionId).catch(() => [])
            const hasAssistant = msgs.some((m) => m.info?.role === 'assistant')
            if (hasAssistant) {
              await applyStatus(node.sessionId, 'idle')
            } else {
              const key = `${node.sessionId}:noout`
              const since = retrySince.get(key) ?? Date.now()
              retrySince.set(key, since)
              if (Date.now() - since > RETRY_TIMEOUT_MS) {
                retrySince.delete(key)
                await patchNode(rootDir, node.id, {
                  status: 'failed',
                  error: 'no model output -?provider call never produced a turn (check provider credentials/region)'
                }).catch(() => undefined)
              }
            }
          }
        }
      } catch {
        // server down -?ignore this tick
      }
    })()
  }, 8000)
}

export function observerPaths(rootDir: string): ReturnType<typeof occPaths> {
  return occPaths(rootDir)
}
