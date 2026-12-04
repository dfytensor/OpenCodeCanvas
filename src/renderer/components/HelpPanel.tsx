// Plain-language help: what this app does, how to read the canvas, what the
// colours mean, and what to do in the situations a first-time user hits.
import { useOccStore } from '../store/occStore'

const STATUSES: Array<[string, string, string]> = [
  ['bg-gray-500', '待开始', '任务卡建好了，还没发目标'],
  ['bg-canvas-accent', '进行中', '正在规划、执行或验收；卡片上方会显示当前阶段和用时'],
  ['bg-amber-400', '需要你确认', '它想写文件 / 运行命令，或用量到了上限——卡片上有「允许 / 全部允许 / 拒绝」按钮'],
  ['bg-emerald-500', '已完成', '跑完了。结果卡会写明验收是否通过、哪几条标准达成'],
  ['bg-red-500', '失败', '出错了（常见：模型配额、网络）。错误条上有「再试一次」'],
  ['bg-orange-500', '已停止', '你点了停止，或任务被中止'],
  ['bg-slate-400', '已收纳', '完成的任务收起来了，不占画布；「任务列表 → 已收纳」可恢复']
]

const EDGES: Array<[string, string]> = [
  ['<span class="inline-block w-6 border-t-2 border-dashed border-[#a371f7] align-middle"></span>', '紫色虚线：任务拆出来的子任务'],
  ['<span class="inline-block w-6 border-t-2 border-[#2f81f7] align-middle"></span>', '蓝色线：新任务继承了旧任务的上下文'],
  ['<span class="inline-block w-6 border-t-2 border-[#22c55e] align-middle"></span>', '绿色线：子任务的结果汇总到验收']
]

const FAQ: Array<[string, string]> = [
  ['弹出「允许 / 拒绝」是什么？', '它要写入文件或运行命令前会先问你。选「全部允许」后同类操作不再问；选「拒绝」它会放弃这个操作并汇报。这不是报错。'],
  ['怎么停止一个任务？', '任务进行中时，卡片右上角有「■ 停止」。停掉后可以「再试一次」。'],
  ['怎么看它改了哪些文件？', '任务完成后，结果卡下方有「📄 查看改动」；也可以悬停在子任务小卡片上点「查看改动」。'],
  ['验收没通过怎么办？', '结果卡会列出哪几条标准没达成。点「再试一次」用同样的目标重跑，或在输入框里写更具体的要求（比如指出缺什么）。'],
  ['它会不会改坏我的项目？', '子任务在隔离的副本里工作，验收通过后才写回项目文件夹；改写已有测试文件会被完整性检查拦下。所有产物都在你选的文件夹里，可以随时用 git 查看。'],
  ['「用量」是什么？', '模型按 token 计费，用量就是这次任务花掉的 token 数（越少越省）。数字只在结果卡里出现，不影响任务本身。'],
  ['卡片太多看不过来？', '点左上角「⇲ 整理」自动排整齐；「任务列表」里可以「收起已完成的任务」。']
]

export default function HelpPanel(): React.ReactElement | null {
  const open = useOccStore((s) => s.helpOpen)
  const setHelp = useOccStore((s) => s.setHelp)
  const openOnboarding = useOccStore((s) => s.openOnboarding)
  if (!open) return null
  return (
    <div data-occ="help-panel" className="absolute inset-0 z-[85] flex items-center justify-center bg-black/55 backdrop-blur-[2px]" onClick={() => setHelp(false)}>
      <div
        className="max-h-[86vh] w-[640px] overflow-y-auto rounded-2xl border border-canvas-border bg-canvas-node p-6 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-start justify-between">
          <div>
            <h2 className="text-base font-semibold text-white">这个界面怎么看</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-gray-400">
              你给一个目标，它自动拆成子任务、分头执行，最后由独立的验收步骤检查结果并给出证据。
            </p>
          </div>
          <button className="rounded-md border border-canvas-border px-2 py-1 text-[12px] text-gray-400 transition-colors hover:text-gray-200" onClick={() => setHelp(false)}>
            关闭 ✕
          </button>
        </div>

        <section className="mb-4">
          <h3 className="mb-1.5 text-[13px] font-semibold text-gray-200">画布上的卡片</h3>
          <ul className="space-y-1 text-[12px] leading-relaxed text-gray-400">
            <li>🟪 <span className="text-gray-200">大卡片 = 一个任务</span>。你在里面写目标、看进展、看结论。</li>
            <li>□ <span className="text-gray-200">右边的小卡片 = 子任务</span>（标着「子任务」「验收」）。它们是任务被拆出来的步骤，不用逐个点开。</li>
            <li>拖动画布可以移动，滚轮缩放；卡片可以拖到任意位置。</li>
          </ul>
          <ul className="mt-2 space-y-1 text-[12px] text-gray-400">
            {EDGES.map(([line, text]) => (
              <li key={text} className="flex items-center gap-2">
                <span dangerouslySetInnerHTML={{ __html: line }} />
                {text}
              </li>
            ))}
          </ul>
        </section>

        <section className="mb-4">
          <h3 className="mb-1.5 text-[13px] font-semibold text-gray-200">小圆点的颜色</h3>
          <ul className="space-y-1">
            {STATUSES.map(([dot, label, desc]) => (
              <li key={label} className="flex items-start gap-2 text-[12px] leading-relaxed">
                <span className={`mt-1.5 inline-block h-2 w-2 shrink-0 rounded-full ${dot}`} />
                <span><span className="text-gray-200">{label}</span> <span className="text-gray-500">— {desc}</span></span>
              </li>
            ))}
          </ul>
        </section>

        <section className="mb-5">
          <h3 className="mb-1.5 text-[13px] font-semibold text-gray-200">常见情况</h3>
          <dl className="space-y-2">
            {FAQ.map(([q, a]) => (
              <div key={q}>
                <dt className="text-[12px] font-medium text-gray-300">{q}</dt>
                <dd className="text-[12px] leading-relaxed text-gray-500">{a}</dd>
              </div>
            ))}
          </dl>
        </section>

        <div className="flex items-center justify-between border-t border-canvas-border pt-3">
          <button
            className="text-[12px] text-gray-500 transition-colors hover:text-canvas-accent"
            onClick={() => { setHelp(false); openOnboarding() }}
          >
            重新运行新手引导
          </button>
          <button
            className="rounded-lg bg-canvas-accent px-4 py-1.5 text-[12px] font-medium text-white transition-all hover:brightness-110 active:scale-95"
            onClick={() => setHelp(false)}
          >
            知道了
          </button>
        </div>
      </div>
    </div>
  )
}
