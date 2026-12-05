// Presentation logic for "where is this task right now": the orchestrator
// already writes structured decisions (decisions.jsonl / pipeline.decide);
// the phase stepper is a PROJECTION of them — never a regex over narration.
import type { DecisionRecord } from '../../shared/types'

export type Phase = 'plan' | 'run' | 'verify' | 'finish'

export const PHASES: Array<{ key: Phase; label: string; hint: string }> = [
  { key: 'plan', label: '计划', hint: '理解目标、拆成子任务' },
  { key: 'run', label: '执行', hint: '子任务分头干活' },
  { key: 'verify', label: '验收', hint: '独立检查结果是否达标' },
  { key: 'finish', label: '收尾', hint: '改动写回项目、给出结论' }
]

// decision kind → phase. Kinds are the exact strings the executor's decide()
// emits; unknown kinds are ignored (they cannot move the stepper). merge-back
// is special-cased in projectPhase: it happens BEFORE verification too.
const KIND_PHASE: Record<string, Phase> = {
  'plan-jev': 'plan',
  'plan-criteria': 'plan',
  'plan-dag': 'plan',
  plan: 'plan',
  'routing-rule': 'plan',
  'routing-adjust': 'plan',
  'budget-confirm': 'plan',
  dispatch: 'run',
  variants: 'run',
  'worker-grace': 'run',
  'wave-merge': 'run',
  'variant-winner': 'verify',
  'verify-jev': 'verify',
  'verify-skip': 'verify',
  verdict: 'verify',
  'cross-verify': 'verify',
  closure: 'verify',
  'repeat-gate': 'finish'
}

// human phrasing for the note line under the stepper
const KIND_NOTE: Record<string, (text: string) => string> = {
  plan: (t) => (/(\d+)\s*task/.exec(t) ? `已拆成 ${/(\d+)\s*task/.exec(t)![1]} 个子任务` : '已定好计划'),
  'plan-dag': () => '子任务有先后依赖，分阶段执行',
  'plan-criteria': () => '开工前先定好了验收标准',
  'budget-confirm': () => '用量到了上限，等你确认是否继续',
  dispatch: (t) => {
    const m = /(\d+)\s*worker/.exec(t)
    return m ? `已派出 ${m[1]} 个子任务，分头执行` : '子任务已派出，分头执行'
  },
  variants: () => '上一次没成，换 3 种思路并行再试',
  'worker-grace': () => '有子任务比较慢，再等它一会儿',
  'wave-merge': (t) => (/(\d+)\s*workspace/.exec(t) ? `上一阶段的 ${/(\d+)\s*workspace/.exec(t)![1]} 个结果已合并` : '上一阶段结果已合并'),
  'verify-skip': () => '这类任务历史上验收从没抓到问题，这次跳过验收',
  'verify-jev': () => '先用本地小模型快速判断是否达标',
  verdict: () => '验收员给出了结论',
  'cross-verify': () => '结论不够有把握，换一个模型交叉复核',
  closure: () => '验收通过，但目标里点名的文件还缺，继续补',
  'repeat-gate': () => '验收连续两轮没有进展，已停止重派'
}

function workspaces(t: string): string {
  const m = /(\d+)\s*workspace/.exec(t)
  return m ? `${m[1]} 个子任务的改动` : '改动'
}

export interface PhaseProjection {
  phase: Phase
  /** 1-based: how many execute→verify loops have started */
  round: number
  note: string
  /** index of the current phase in PHASES */
  index: number
  /** ISO ts of the decision that set the current phase */
  since: string
  count: number
}

export function projectPhase(decisions: DecisionRecord[]): PhaseProjection {
  let phase: Phase = 'plan'
  let round = 1
  let sawVerdict = false
  let note = '正在理解目标'
  let since = ''
  let count = 0
  for (const d of decisions) {
    // merge-back happens twice in a normal run: BEFORE verification (so the
    // evaluator sees the workers' edits in the workspace) and once at the
    // end. Before a verdict it means "handing over to verification"; after
    // it, "finishing".
    const afterVerdict = sawVerdict
    const ph = d.kind === 'merge-back' ? (afterVerdict ? 'finish' : 'verify') : KIND_PHASE[d.kind]
    if (!ph) continue
    count++
    if (ph === 'verify') {
      sawVerdict = true
    } else if (ph === 'plan' || ph === 'run') {
      if (sawVerdict) {
        round++
        sawVerdict = false
      }
    }
    phase = ph
    note =
      d.kind === 'merge-back'
        ? afterVerdict
          ? `${workspaces(d.text ?? '')}已写回项目`
          : `${workspaces(d.text ?? '')}已合并，交给验收员检查`
        : (KIND_NOTE[d.kind] ?? ((t: string) => t.slice(0, 80)))(d.text ?? '')
    since = d.ts
  }
  return { phase, round, note, index: PHASES.findIndex((p) => p.key === phase), since, count }
}

/** only the decisions of the CURRENT run (a chat accumulates them across runs) */
export function decisionsSince(decisions: DecisionRecord[], sinceMs: number): DecisionRecord[] {
  if (!Number.isFinite(sinceMs)) return decisions
  return decisions.filter((d) => Date.parse(d.ts) >= sinceMs - 1000)
}
