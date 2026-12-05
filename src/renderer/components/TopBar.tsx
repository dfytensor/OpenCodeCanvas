import { useEffect, useState } from 'react'
import { useOccStore } from '../store/occStore'

export default function TopBar(): React.ReactElement {
  const serverReady = useOccStore((s) => s.serverReady)
  const project = useOccStore((s) => s.project)
  const models = useOccStore((s) => s.models)
  const busy = useOccStore((s) => s.busy)
  const error = useOccStore((s) => s.error)
  const init = useOccStore((s) => s.init)
  const loadModels = useOccStore((s) => s.loadModels)
  const setDefaultModel = useOccStore((s) => s.setDefaultModel)
  const setEngine = useOccStore((s) => s.setEngine)
  const openProject = useOccStore((s) => s.openProject)
  const closeProject = useOccStore((s) => s.closeProject)
  const createChat = useOccStore((s) => s.createChat)
  const onboardingInfo = useOccStore((s) => s.onboardingInfo)
  const sidebarOpen = useOccStore((s) => s.sidebarOpen)
  const setSidebar = useOccStore((s) => s.setSidebar)
  const [showSettings, setShowSettings] = useState(false)
  const [jevKey, setJevKeyInput] = useState(() => window.localStorage.getItem('occ-jev-key') ?? '')
  const [budgetK, setBudgetK] = useState(() => String(Math.round((project?.policy.budgetTokensPerChat ?? 0) / 1000)))
  const [permMode, setPermMode] = useState<'ask' | 'auto'>(project?.policy.toolPermission ?? 'ask')
  const [rounds, setRounds] = useState(() => String(project?.policy.maxRounds ?? 5))
  const [steps, setSteps] = useState(() => String(project?.policy.maxStepsPerNode ?? 32))
  const [leExe, setLeExe] = useState('')
  const [leModel, setLeModel] = useState('')
  const [lePort, setLePort] = useState('11434')
  const [localOk, setLocalOk] = useState(false)
  const [provId, setProvId] = useState('zhipuai-coding-plan')
  const [provKey, setProvKey] = useState('')
  const [provTest, setProvTest] = useState<string>('')
  // engine / model pickers only matter to power users — hidden unless asked
  const [advanced, setAdvanced] = useState(() => window.localStorage.getItem('occ-ui-advanced') === '1')
  const setHelp = useOccStore((s) => s.setHelp)
  const toggleAdvanced = (): void => {
    setAdvanced((v) => {
      window.localStorage.setItem('occ-ui-advanced', v ? '0' : '1')
      return !v
    })
  }

  useEffect(() => { void init() }, [init])
  useEffect(() => { if (project && !models) void loadModels() }, [project, models, loadModels])
  useEffect(() => {
    const saved = window.localStorage.getItem('occ-jev-key')
    if (saved) void window.electronAPI.occ.setJevKey(saved)
  }, [])
  useEffect(() => {
    if (!showSettings) return
    void window.electronAPI.occ.getSettings().then((s) => {
      if (s.localEngine?.exe) setLeExe(s.localEngine.exe)
      if (s.localEngine?.model) setLeModel(s.localEngine.model)
      if (s.localEngine?.port) setLePort(String(s.localEngine.port))
    })
    void window.electronAPI.occ.localJevStatus().then((st) => setLocalOk(st.ok))
  }, [showSettings])

  const modelValue = project?.policy.defaultModel ?? ''
  const sel = 'rounded-md border border-canvas-border bg-canvas-node px-2 py-1 text-[12px] text-gray-300 outline-none transition-colors focus:border-canvas-accent'
  const ghostBtn = 'rounded-md border border-canvas-border px-2.5 py-1 text-[12px] text-gray-300 transition-colors hover:border-canvas-accent hover:text-canvas-accent'

  return (
    <header className="relative flex h-12 shrink-0 items-center gap-3 border-b border-canvas-border bg-canvas-node/60 px-4">
      {/* logo */}
      <div className="flex items-center gap-2">
        <span className="inline-block h-3 w-3 rounded-full bg-gradient-to-br from-canvas-accent to-canvas-fork" />
        <span className="text-sm font-semibold text-white">OpenCode Canvas</span>
      </div>

      <div className="mx-1 h-5 w-px bg-canvas-border" />

      {project ? (
        <>
          <span className="max-w-[220px] truncate text-[13px] text-gray-200" title={project.rootDir}>📁 {project.name}</span>

          <div className="mx-1 h-5 w-px bg-canvas-border" />

          {advanced ? (
            <>
              <label className="flex items-center gap-1 text-[11px] text-gray-500" title="执行引擎：内置引擎直接调用模型；opencode 引擎走 opencode 服务">
                引擎
                <select className={sel} value={project.policy.engine} onChange={(e) => void setEngine(e.target.value as 'opencode' | 'native')}>
                  <option value="native">内置（推荐）</option>
                  <option value="opencode">opencode</option>
                </select>
              </label>
              <label className="flex items-center gap-1 text-[11px] text-gray-500" title="默认使用的模型">
                模型
                <select className={`${sel} max-w-[220px]`} value={modelValue} onChange={(e) => void setDefaultModel(e.target.value)}>
                  <option value="">自动选择</option>
                  {(models?.providers ?? []).flatMap((p) =>
                    p.models.map((m) => (
                      <option key={`${p.id}/${m.id}`} value={`${p.id}/${m.id}`}>{p.name} · {m.name}</option>
                    ))
                  )}
                </select>
              </label>
            </>
          ) : (
            <span className="text-[11px] text-gray-500" title="当前使用的模型">
              模型：{modelValue === '' ? '自动选择' : modelValue.split('/').pop()}
            </span>
          )}

          <div className="flex-1" />

          {/* running indicator */}
          <RunningBadge />
          <AwaitingBadge />

          {project && onboardingInfo && !onboardingInfo.hasProvider && (
            <button
              data-occ="need-model-chip"
              onClick={() => {
                useOccStore.getState().openOnboarding()
                useOccStore.getState().setOnboardingStep(1)
              }}
              title="还没有配置模型——点击填写 API Key 或启动本地引擎"
              className="rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[12px] text-amber-300 transition-colors hover:bg-amber-500/20"
            >
              ⚙ 还没配置模型
            </button>
          )}

          <button
            className={ghostBtn}
            onClick={() => void createChat().then((id) => { if (id) useOccStore.getState().requestFocus(id) })}
            title="新建一个任务：告诉它你想完成什么"
          >
            ＋ 新任务
          </button>

          <button
            className={`${ghostBtn} ${sidebarOpen ? '!border-canvas-accent/60 !text-canvas-accent' : ''}`}
            onClick={() => setSidebar(!sidebarOpen)}
            title="查看所有任务"
          >
            ☰ 任务列表
          </button>

          <button
            className={ghostBtn}
            onClick={() => void window.electronAPI.occ.openProjectDir()}
            title="在资源管理器中打开项目文件夹"
          >
            文件夹
          </button>

          {/* readiness: the opencode server only matters for the opencode engine —
              showing its red "starting" dot to native-engine users was a false alarm */}
          {project.policy.engine === 'opencode' ? (
            <span
              className={`flex items-center gap-1 text-[11px] ${serverReady ? 'text-emerald-400' : 'text-red-400'}`}
              title={serverReady ? 'opencode 引擎已就绪，可以开始任务' : 'opencode 引擎正在启动，稍等几秒'}
            >
              <span className={`inline-block h-2 w-2 rounded-full ${serverReady ? 'bg-emerald-500' : 'bg-red-500 animate-pulse'}`} />
              {serverReady ? '就绪' : '启动中…'}
            </span>
          ) : (
            <span className="flex items-center gap-1 text-[11px] text-emerald-400" title="内置引擎随时可用；模型是否配置见左侧提示">
              <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
              就绪
            </span>
          )}

          <button className={`${ghostBtn} !text-gray-400`} onClick={() => void closeProject()} title="关闭当前项目（不会删除任何文件）">
            关闭项目
          </button>

          <button
            className={`rounded-md px-1.5 py-1 text-[12px] transition-colors ${advanced ? 'text-canvas-accent' : 'text-gray-500 hover:text-gray-300'}`}
            onClick={toggleAdvanced}
            title={advanced ? '收起引擎 / 模型选择' : '显示引擎 / 模型选择（高级）'}
          >
            ⚙ 高级
          </button>
        </>
      ) : (
        <>
          <span className="text-[13px] text-gray-500">打开一个项目文件夹开始</span>
          <div className="flex-1" />
          <button
            className="rounded-lg bg-canvas-accent px-4 py-1.5 text-[13px] font-medium text-white shadow-sm transition-all hover:brightness-110 hover:shadow-md active:scale-95 disabled:opacity-40"
            disabled={busy}
            onClick={async () => {
              const dir = await window.electronAPI.dialog.pickDirectory()
              if (dir) await openProject(dir)
            }}
          >
            {busy ? '打开中…' : '📂 打开项目'}
          </button>
        </>
      )}

      {error && (
        <button
          className="max-w-[260px] truncate rounded-md border border-red-500/30 bg-red-500/10 px-2 py-0.5 text-[12px] text-red-300"
          title={`${error}（点击关闭）`}
          onClick={() => useOccStore.setState({ error: null })}
        >
          {error} ✕
        </button>
      )}

      {/* settings gear */}
      <button
        data-occ="settings-btn"
        className="rounded-md border border-canvas-border px-2.5 py-1 text-[12px] text-gray-400 transition-colors hover:border-canvas-accent hover:text-canvas-accent"
        onClick={() => setShowSettings((v) => !v)}
        title="设置：模型密钥、预算、权限、轮数"
      >
        设置
      </button>

      <button
        className="rounded-md border border-canvas-border px-2.5 py-1 text-[12px] text-gray-400 transition-colors hover:border-canvas-accent hover:text-canvas-accent"
        onClick={() => setHelp(true)}
        title="这个界面怎么看、常见问题"
      >
        ？帮助
      </button>

      {showSettings && (
        <div className="absolute right-3 top-12 z-50 max-h-[82vh] w-72 overflow-y-auto rounded-lg border border-canvas-border bg-canvas-node p-3 shadow-xl">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500">设置</p>
          <label className="mb-2 block text-[11px] text-gray-400">
            模型服务与 API Key（选一家 → 贴 Key → 测试 → 保存）
            <div className="mt-1 flex gap-1.5">
              <select
                className="min-w-0 flex-1 rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                value={provId}
                onChange={(e) => { setProvId(e.target.value); setProvTest('') }}
              >
                <option value="zhipuai-coding-plan">GLM Coding Plan（智谱）</option>
                <option value="deepseek">DeepSeek</option>
              </select>
              <button
                className="shrink-0 rounded-md border border-canvas-border px-2 py-1 text-[11px] text-gray-300 transition-colors hover:border-canvas-accent hover:text-canvas-accent"
                onClick={() => {
                  setProvTest('测试中…')
                  void window.electronAPI.occ.testProvider(provId).then((r) => {
                    setProvTest(r.ok ? `✅ 连通（${r.model}，${r.ms}ms）` : `❌ ${r.error ?? '失败'}`)
                  })
                }}
              >
                测试
              </button>
            </div>
            <div className="mt-1 flex gap-1.5">
              <input
                type="password"
                className="min-w-0 flex-1 rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                placeholder="API Key"
                value={provKey}
                onChange={(e) => setProvKey(e.target.value)}
              />
              <button
                className="shrink-0 rounded-md bg-canvas-accent px-2.5 py-1 text-[11px] font-medium text-white hover:brightness-110 disabled:opacity-40"
                disabled={!provKey.trim()}
                onClick={() => {
                  void window.electronAPI.occ.setProviderKey(provId, provKey.trim()).then(() => {
                    setProvKey('')
                    setProvTest('已保存 — 点「测试」验证')
                  })
                }}
              >
                保存
              </button>
            </div>
            {provTest && <span className={`mt-1 block text-[11px] ${provTest.startsWith('✅') ? 'text-emerald-400' : provTest === '测试中…' ? 'text-gray-500' : 'text-red-400'}`}>{provTest}</span>}
          </label>
          <label className="mb-2 block text-[11px] text-gray-400">
            OpenRouter API Key（可选，用于低成本的调度决策）
            <input
              type="password"
              className="mt-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
              placeholder="sk-or-…（没有也可以用）"
              value={jevKey}
              onChange={(e) => setJevKeyInput(e.target.value)}
            />
          </label>
          {project && (
            <>
              <label className="mb-2 block text-[11px] text-gray-400">
                单个任务的用量上限（千 token；0 = 不限，超了会先问你）
                <input
                  type="number"
                  min={0}
                  className="mt-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                  value={budgetK}
                  onChange={(e) => setBudgetK(e.target.value)}
                />
              </label>
              <label className="mb-3 block text-[11px] text-gray-400">
                写入文件 / 运行命令之前
                <select
                  className="mt-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                  value={permMode}
                  onChange={(e) => setPermMode(e.target.value as 'ask' | 'auto')}
                >
                  <option value="ask">先问我（默认，更安全）</option>
                  <option value="auto">不用问，直接做（信任本机环境时）</option>
                </select>
              </label>
              <div className="mb-3 flex gap-2">
                <label className="flex-1 text-[11px] text-gray-400">
                  最多验收几轮
                  <input
                    type="number"
                    min={1}
                    max={20}
                    className="mt-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                    value={rounds}
                    onChange={(e) => setRounds(e.target.value)}
                    title="验收不通过时最多继续修改几轮"
                  />
                </label>
                <label className="flex-1 text-[11px] text-gray-400">
                  每个子任务最多几步
                  <input
                    type="number"
                    min={4}
                    max={96}
                    className="mt-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                    value={steps}
                    onChange={(e) => setSteps(e.target.value)}
                    title="每个子任务最多执行多少个操作步骤"
                  />
                </label>
              </div>
              <div className="mb-3 rounded-md border border-canvas-border p-2">
                <div className="mb-1.5 flex items-center gap-1.5">
                  <span className="text-[11px] font-medium text-gray-400">本地决策引擎（高级，可选）</span>
                  <span className={`inline-block h-1.5 w-1.5 rounded-full ${localOk ? 'bg-emerald-500' : 'bg-gray-600'}`} />
                  <span className="text-[11px] text-gray-600">{localOk ? '运行中 · 调度决策不花钱' : '未运行'}</span>
                </div>
                <input
                  className="mb-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                  placeholder="llama-server.exe 完整路径"
                  value={leExe}
                  onChange={(e) => setLeExe(e.target.value)}
                />
                <input
                  className="mb-1 w-full rounded-md border border-canvas-border bg-canvas-bg px-2 py-1 text-[12px] text-gray-300 outline-none focus:border-canvas-accent"
                  placeholder="模型 GGUF 完整路径（如 MiniCPM5-2B-Q4_K_M）"
                  value={leModel}
                  onChange={(e) => setLeModel(e.target.value)}
                />
                <div className="flex items-center gap-1.5">
                  <button
                    className="rounded-md border border-canvas-border px-2 py-0.5 text-[11px] text-gray-300 transition-colors hover:border-canvas-accent hover:text-canvas-accent disabled:opacity-40"
                    onClick={() => {
                      void window.electronAPI.occ.saveLocalEngine({ exe: leExe, model: leModel, port: Number(lePort) || 11434 })
                      void window.electronAPI.occ.localJevStart().then((r) => {
                        void window.electronAPI.occ.localJevStatus().then((st) => setLocalOk(st.ok))
                        if (!r.ok && r.error) useOccStore.setState({ error: r.error })
                      })
                    }}
                  >
                    保存并启动
                  </button>
                  <span className="text-[11px] text-gray-600">启动后调度决策不花钱 · 离线可用</span>
                </div>
              </div>
            </>
          )}
          <button
            className="w-full rounded-md bg-canvas-accent py-1.5 text-[12px] font-medium text-white hover:brightness-110"
            onClick={() => {
              window.localStorage.setItem('occ-jev-key', jevKey)
              void window.electronAPI.occ.setJevKey(jevKey)
              if (project) {
                void window.electronAPI.occ
                  .updatePolicy({
                    budgetTokensPerChat: Math.max(0, Number(budgetK) || 0) * 1000,
                    toolPermission: permMode,
                    maxRounds: Math.min(20, Math.max(1, Number(rounds) || 5)),
                    maxStepsPerNode: Math.min(96, Math.max(4, Number(steps) || 32))
                  })
                  .then((p) => useOccStore.setState({ project: p }))
                  .catch(() => undefined)
              }
              setShowSettings(false)
            }}
          >
            保存
          </button>
        </div>
      )}
    </header>
  )
}

function RunningBadge(): React.ReactElement | null {
  const graph = useOccStore((s) => s.graph)
  // count TASKS, not their sub-tasks — "2 个任务进行中" for one task + one
  // worker read as two separate jobs
  const running = graph
    ? Object.values(graph.nodes).filter((n) => n.status === 'running' && n.kind === 'root' && n.parents.length === 0).length
    : 0
  if (running === 0) return null
  return (
    <span className="flex items-center gap-1.5 rounded-full border border-canvas-accent/30 bg-canvas-accent/10 px-2.5 py-0.5 text-[12px] text-canvas-accent">
      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-canvas-accent" />
      {running} 个任务进行中
    </span>
  )
}

function AwaitingBadge(): React.ReactElement | null {
  const graph = useOccStore((s) => s.graph)
  const requestFocus = useOccStore((s) => s.requestFocus)
  const waiting = graph ? Object.values(graph.nodes).filter((n) => n.status === 'awaiting_input') : []
  if (waiting.length === 0) return null
  return (
    <button
      className="flex items-center gap-1.5 rounded-full border border-amber-400/40 bg-amber-400/10 px-2.5 py-0.5 text-[12px] text-amber-300 transition-colors hover:bg-amber-400/20"
      onClick={() => requestFocus(waiting[0].id)}
      title="点击定位到等待你确认的任务"
    >
      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-amber-400" />
      {waiting.length} 个任务等你确认
    </button>
  )
}
