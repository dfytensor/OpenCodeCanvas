import { ipcMain, dialog, BrowserWindow } from 'electron'
import { join } from 'path'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import type {
  InheritPlan,
  NodeID,
  NodeKind,
  InheritChannel,
  AgentEngine,
  ProjectPolicy,
  DecisionRecord
} from '../shared/types'
// ── engine & graph services ──
import { ensureServer, getServer } from './opencode/server'
import { probeCapabilities } from './opencode/probe'
import { ocApi } from './opencode/api'
import { openProjectWithGraph, recoverOrphanNodes } from './project/lifecycle'
import { getActiveProject, setActiveProject, updatePolicy } from './project/registry'
import { getGraph, propagateTaint, summarizeNodes } from './graph/store'
import { onOccEvent } from './graph/events'
import {
  createInheritNode,
  inspectNodeManifest,
  freezeNode,
  unfreezeNode,
  archiveNode,
  sendToNode,
  abortNode,
  applyNodeToMainline,
  ensureObserver
} from './inherit/executor'
import { diffDirs } from './workspace/diff'
// ── chat ──
import { createChat, chatSend, chatLog } from './chat'
import { readSettings, writeSettings } from './settings'

function requireProject(): string {
  const p = getActiveProject()
  if (!p) throw new Error('no project open')
  return p.rootDir
}

export function registerIpc(): void {
  // ---- project ----
  ipcMain.handle('dialog:pickDirectory', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return res.canceled ? null : res.filePaths[0]
  })

  ipcMain.handle('occ:serverStatus', async () => {
    const h = await getServer()
    if (h) return { ready: true, port: h.port, managed: h.managed }
    const caps = await probeCapabilities().catch(() => null)
    return { ready: false, version: caps?.version, managed: false }
  })

  ipcMain.handle('occ:setJevKey', async (_e, key: string) => {
    process.env.OPENROUTER_API_KEY = key
    writeSettings({ openrouterKey: key })
    return { ok: true }
  })

  ipcMain.handle('occ:lastProject', async () => {
    return readSettings().lastProject ?? null
  })

  ipcMain.handle('occ:flash', async () => {
    for (const win of BrowserWindow.getAllWindows()) win.flashFrame(true)
    return { ok: true }
  })

  ipcMain.handle('occ:openProjectDir', async () => {
    const { shell } = await import('electron')
    return shell.openPath(requireProject())
  })

  // ── local decision engine (llama-server) ──
  ipcMain.handle('occ:localJevStatus', async () => {
    const s = readSettings()
    const port = s.localEngine?.port ?? 11434
    try {
      const ctrl = new AbortController()
      const kill = setTimeout(() => ctrl.abort(), 1500)
      const r = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: ctrl.signal })
      clearTimeout(kill)
      return { ok: r.ok, port }
    } catch {
      return { ok: false, port }
    }
  })

  ipcMain.handle('occ:localJevStart', async () => {
    const s = readSettings()
    const exe = s.localEngine?.exe
    const model = s.localEngine?.model
    const port = s.localEngine?.port ?? 11434
    if (!exe || !model || !existsSync(exe) || !existsSync(model)) {
      return { ok: false, error: '请在设置里先填写 llama-server.exe 与模型 GGUF 的完整路径' }
    }
    const dir = require('path').dirname(exe)
    const cmd =
      `cd /d "${dir}" && llama-server.exe -m "${model}" --port ${port} --host 127.0.0.1 -c 8192 -ngl 99 --no-reasoning-preserve --jinja > llama-server.log 2>&1`
    const { spawn } = await import('child_process')
    // detached so the server outlives UI hiccups; log goes next to the exe
    const child = spawn('cmd.exe', ['/c', 'start', '', 'cmd', '/c', cmd], { windowsHide: true, detached: true, stdio: 'ignore' })
    child.unref()
    // give it a moment, then report status
    await new Promise((r) => setTimeout(r, 4000))
    try {
      const ctrl = new AbortController()
      const kill = setTimeout(() => ctrl.abort(), 1500)
      const r2 = await fetch(`http://127.0.0.1:${port}/v1/models`, { signal: ctrl.signal })
      clearTimeout(kill)
      return { ok: r2.ok }
    } catch {
      return { ok: false, error: '已启动但端口未就绪——首次加载模型可能需要更久，稍后重试状态刷新' }
    }
  })

  ipcMain.handle('occ:renameNode', async (_e, nodeId: NodeID, title: string) => {
    const { patchNode } = await import('./graph/store')
    await patchNode(requireProject(), nodeId, { title: title.slice(0, 60) })
    return { ok: true }
  })

  ipcMain.handle('occ:saveLocalEngine', async (_e, cfg: { exe?: string; model?: string; port?: number }) => {
    writeSettings({ localEngine: cfg })
    return { ok: true }
  })

  ipcMain.handle('occ:getSettings', async () => {
    return readSettings()
  })

  // ── first-run guide: state probe / completion flag / demo project ──
  ipcMain.handle('occ:onboardingState', async () => {
    const s = readSettings()
    const { resolveAgentModelChain } = await import('./agent/providers')
    let hasProvider = false
    try {
      hasProvider = resolveAgentModelChain(undefined).length > 0
    } catch { /* provider config unreadable — treat as unconfigured */ }
    return {
      done: !!s.onboardingDone,
      hasProvider,
      localEngineConfigured: !!(s.localEngine?.exe && s.localEngine?.model),
      lastProject: s.lastProject ?? null
    }
  })

  ipcMain.handle('occ:completeOnboarding', async () => {
    writeSettings({ onboardingDone: true })
    return { ok: true }
  })

  ipcMain.handle('occ:createDemoProject', async (_e, arg?: { dir?: string }) => {
    let dir = arg?.dir?.trim()
    if (!dir) {
      const { app } = await import('electron')
      dir = join(app.getPath('documents'), 'OpenCodeCanvas-Demo')
    }
    const { mkdirSync } = await import('fs')
    mkdirSync(dir, { recursive: true })
    const readme = join(dir, 'README.md')
    if (!existsSync(readme)) {
      writeFileSync(
        readme,
        [
          '# OpenCodeCanvas 示例项目',
          '',
          '这是一个空文件夹示例——每一次任务都会在这里产生真实文件。',
          '',
          '建议的第一个任务：',
          '- 创建一个 hello.py，打印当前时间，运行它并给出输出证据',
          '- 写一个计算器 calc.py，附 3 个测试并全部跑通',
          '- 读一遍 README.md，把项目结构写进「结构」小节',
          '',
          '小提示：写入文件前会弹「允许 / 全部允许 / 拒绝」——那是请你把关，不是报错。',
          ''
        ].join('\n'),
        'utf8'
      )
    }
    return { dir }
  })

  // ── acceptance report card: structured outcome for a chat ──
  ipcMain.handle('occ:chatStats', async (_e, chatId: NodeID) => {
    const rootDir = requireProject()
    const file = join(rootDir, '.occ', 'orchestrator', 'routing.jsonl')
    let rec: Record<string, unknown> | null = null
    try {
      if (existsSync(file)) {
        const raw = readFileSync(file, 'utf8')
        for (const l of raw.split('\n').filter(Boolean)) {
          try {
            const o = JSON.parse(l) as Record<string, unknown>
            if (o.chatId === chatId) rec = o
          } catch { /* skip malformed line */ }
        }
      }
    } catch { /* best-effort */ }
    const g = await getGraph(rootDir)
    const workers = Object.values(g.nodes).filter((n) => n.parents.includes(chatId) && n.kind === 'fork').length
    if (!rec) return { workers, fastPath: false }
    return { ...rec, workers }
  })

  // ── phase stepper history: the orchestrator's structured decisions for one chat ──
  ipcMain.handle('occ:decisions', async (_e, chatId: NodeID) => {
    const rootDir = requireProject()
    const file = join(rootDir, '.occ', 'orchestrator', 'decisions.jsonl')
    const out: DecisionRecord[] = []
    try {
      if (existsSync(file)) {
        const raw = readFileSync(file, 'utf8')
        for (const l of raw.split('\n').filter(Boolean)) {
          try {
            const o = JSON.parse(l) as DecisionRecord
            if (o.chatId === chatId) out.push({ ts: o.ts, kind: String(o.kind), text: String(o.text ?? ''), chatId: o.chatId })
          } catch { /* skip malformed line */ }
        }
      }
    } catch { /* best-effort */ }
    return out.slice(-200)
  })

  // ── provider setup wizard ──
  ipcMain.handle('occ:setProviderKey', async (_e, providerId: string, key: string, baseURL?: string) => {
    const { homedir } = await import('os')
    const cfgPath = join(homedir(), '.config', 'opencode', 'opencode.json')
    let cfg: Record<string, unknown> = {}
    try {
      cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
    } catch { /* fresh config */ }
    const providers = (cfg.provider ?? {}) as Record<string, unknown>
    const existing = (providers[providerId] as { options?: Record<string, unknown> }) ?? {}
    providers[providerId] = {
      ...existing,
      options: { ...existing.options, apiKey: key, ...(baseURL ? { baseURL } : {}) }
    }
    cfg.provider = providers
    const { mkdirSync } = await import('fs')
    mkdirSync(join(homedir(), '.config', 'opencode'), { recursive: true })
    writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8')
    // providers cache in providers.ts must refresh to see the new key
    const { listAgentProviders } = await import('./agent/providers')
    listAgentProviders(true)
    return { ok: true }
  })

  ipcMain.handle('occ:testProvider', async (_e, providerId: string) => {
    const { resolveAgentModel } = await import('./agent/providers')
    const { completeChat } = await import('./agent/loop')
    const resolved = resolveAgentModel(`${providerId}/`)
    if (!resolved) return { ok: false, error: `provider '${providerId}' 没有配置 key 或 baseURL` }
    const t0 = Date.now()
    try {
      await completeChat({
        provider: resolved.provider,
        model: resolved.model,
        messages: [{ role: 'user', content: '回复两个字母：OK' }]
      })
      return { ok: true, ms: Date.now() - t0, model: resolved.model }
    } catch (e) {
      return { ok: false, error: String(e).slice(0, 140) }
    }
  })

  ipcMain.handle('occ:capabilities', async () => {
    return probeCapabilities()
  })

  // projects already recovery-swept in this process — re-opens must never
  // sweep again or they would fail live pipelines
  const sweptProjects = new Set<string>()

  // 项目开/关必须串行：并发 openProject（如开机自动恢复 lastProject 与用户/自动化
  // 的显式 openProject 相撞）会在 registry 里交错，谁后完成谁赢，且中途读到 null。
  let projectOpChain: Promise<unknown> = Promise.resolve()
  const serializeProjectOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = projectOpChain.then(fn, fn)
    projectOpChain = run.catch(() => undefined)
    return run
  }

  ipcMain.handle('occ:openProject', (_e, rootDir: string) =>
    serializeProjectOp(async () => {
    // the opencode server is only needed by the opencode engine; native runs
    // without it. A missing/broken CLI must never block opening a project.
    try {
      await ensureServer(rootDir)
    } catch (e) {
      console.error('[occ] opencode serve unavailable (native engine unaffected):', String(e).slice(0, 140))
    }
    if (!sweptProjects.has(rootDir)) {
      sweptProjects.add(rootDir)
      try {
        const orphans = await recoverOrphanNodes(rootDir)
        if (orphans > 0) console.error(`[occ] recovered ${orphans} orphaned node(s) in ${rootDir}`)
      } catch { /* recovery is best-effort */ }
    }
    await openProjectWithGraph(rootDir)
    try {
      ensureObserver(rootDir)
    } catch { /* observer only matters for server-managed sessions */ }
    writeSettings({ lastProject: rootDir })
    const project = getActiveProject()
    const graph = await getGraph(rootDir)
    return { project, graph }
    })
  )

  ipcMain.handle('occ:closeProject', () => serializeProjectOp(async () => {
    setActiveProject(null)
  }))

  ipcMain.handle('occ:getGraph', async () => {
    const p = getActiveProject()
    return p ? getGraph(p.rootDir) : null
  })

  ipcMain.handle('occ:nodeSummaries', async () => {
    const p = getActiveProject()
    if (!p) return []
    const g = await getGraph(p.rootDir)
    return summarizeNodes(g)
  })

  // ---- policy ----
  ipcMain.handle('occ:models', async () => {
    const p = getActiveProject()
    const native = p?.policy.engine === 'native'
    const [serverProv, agents] = await Promise.all([
      native ? Promise.resolve([]) : ocApi.listProviders().catch(() => []),
      native ? Promise.resolve([]) : ocApi.listAgents().catch(() => [])
    ])
    const { agentCatalog } = await import('./agent/session')
    const own = agentCatalog()
    const providers = native
      ? own
      : [...own, ...serverProv.filter((s) => !own.some((a) => a.id === s.id))]
    return { providers, agents }
  })

  ipcMain.handle('occ:updatePolicy', async (_e, patch: Partial<ProjectPolicy>) => {
    return updatePolicy(requireProject(), patch)
  })

  ipcMain.handle('occ:setEngine', async (_e, engine: AgentEngine) => {
    return updatePolicy(requireProject(), { engine })
  })

  // ---- nodes ----
  ipcMain.handle(
    'occ:createNode',
    async (
      _e,
      plan: InheritPlan | null,
      opts: { parents: NodeID[]; kind: NodeKind; title?: string; kickoff?: string; channel?: InheritChannel }
    ) => {
      return createInheritNode(requireProject(), plan, opts)
    }
  )

  ipcMain.handle('occ:inspectNode', async (_e, nodeId: NodeID) => {
    return inspectNodeManifest(requireProject(), nodeId)
  })

  ipcMain.handle('occ:freezeNode', async (_e, nodeId: NodeID) => {
    return freezeNode(requireProject(), nodeId)
  })

  ipcMain.handle('occ:unfreezeNode', async (_e, nodeId: NodeID) => {
    return unfreezeNode(requireProject(), nodeId)
  })

  ipcMain.handle('occ:archiveNode', async (_e, nodeId: NodeID) => {
    return archiveNode(requireProject(), nodeId)
  })

  ipcMain.handle('occ:taintNode', async (_e, nodeId: NodeID, level: 'suspicious' | 'confirmed') => {
    return propagateTaint(requireProject(), nodeId, level)
  })

  ipcMain.handle('occ:sendToNode', async (_e, nodeId: NodeID, message: string) => {
    await sendToNode(requireProject(), nodeId, message)
  })

  ipcMain.handle('occ:abortNode', async (_e, nodeId: NodeID) => {
    await abortNode(requireProject(), nodeId)
  })

  ipcMain.handle('occ:nodeDiff', async (_e, nodeId: NodeID) => {
    const rootDir = requireProject()
    const g = await getGraph(rootDir)
    const node = g.nodes[nodeId]
    if (!node?.workDir || !node?.snapshotDir) return ''
    return diffDirs(node.snapshotDir, node.workDir)
  })

  ipcMain.handle('occ:applyNode', async (_e, nodeId: NodeID) => {
    return applyNodeToMainline(requireProject(), nodeId)
  })

  ipcMain.handle(
    'occ:runPipeline',
    async (
      _e,
      opts: { parentId: NodeID; tasks: string[]; title?: string; kickoff?: string; channel?: 'fork' | 'brief'; timeoutMs?: number }
    ) => {
      const { runParallelPipeline } = await import('./inherit/executor')
      return runParallelPipeline(requireProject(), opts)
    }
  )

  ipcMain.handle(
    'occ:runAdaptive',
    async (_e, opts: { parentId: NodeID; goal: string; maxRounds?: number; channel?: 'fork' | 'brief' }) => {
      const { startAdaptivePipeline } = await import('./inherit/executor')
      startAdaptivePipeline(requireProject(), opts)
      return { started: true }
    }
  )

  // ---- chat nodes ----
  ipcMain.handle('occ:createChat', async () => {
    return createChat(requireProject())
  })

  ipcMain.handle('occ:chatSend', async (_e, chatId: NodeID, text: string) => {
    await chatSend(requireProject(), chatId, text)
  })

  ipcMain.handle('occ:chatLog', async (_e, chatId: NodeID) => {
    return chatLog(requireProject(), chatId)
  })

  // push internal occ events to every renderer window
  onOccEvent((event) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('occ:event', event)
    }
  })
}
