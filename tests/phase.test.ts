/**
 * 阶段投影测试 — decisions.jsonl → 计划/执行/验收/收尾 步进条
 * 运行: npx tsx tests/phase.test.ts
 */
import type { DecisionRecord } from '../src/shared/types'

const PASS: string[] = []
const FAIL: string[] = []

function test(name: string, fn: () => void | Promise<void>) {
  const p = fn()
  if (p instanceof Promise) {
    return p.then(() => { PASS.push(name); console.log(`  ✓ ${name}`) })
      .catch(e => { FAIL.push(`${name}: ${e.message}`); console.error(`  ✗ ${name}: ${e.message}`) })
  }
  PASS.push(name); console.log(`  ✓ ${name}`)
  return Promise.resolve()
}

function expect_eq(actual: unknown, expected: unknown, msg = '') {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`expect ${JSON.stringify(expected)} got ${JSON.stringify(actual)} ${msg}`)
  }
}

function expect_true(cond: boolean, msg = '') {
  if (!cond) throw new Error(`expect true ${msg}`)
}

const d = (kind: string, text = '', tsOffset = 0): DecisionRecord => ({
  ts: new Date(Date.UTC(2026, 0, 1, 0, 0, tsOffset)).toISOString(),
  kind,
  text
})

async function main() {
  const { projectPhase, decisionsSince, PHASES } = await import('../src/renderer/lib/phase')

  await test('空决策 → 停在计划', () => {
    const p = projectPhase([])
    expect_eq(p.phase, 'plan')
    expect_eq(p.round, 1)
    expect_eq(p.count, 0)
  })

  await test('单轮顺利：计划 → 执行 → 验收 → 收尾', () => {
    const p = projectPhase([d('plan', 'build: 2 task(s)'), d('wave-merge', '2 workspace(s) merged'), d('verdict', 'VERDICT: DONE'), d('merge-back', '2 workspace(s) applied')])
    expect_eq(p.phase, 'finish')
    expect_eq(p.index, 3)
    expect_eq(p.round, 1)
    expect_true(p.note.includes('写回项目'), p.note)
  })

  await test('验收没过再派一轮：轮次 = 2', () => {
    const p = projectPhase([d('plan'), d('verdict', 'VERDICT: CONTINUE'), d('variants', '3 strategy variants'), d('worker-grace'), d('verdict', 'VERDICT: DONE'), d('merge-back')])
    expect_eq(p.round, 2, '第二个执行段应使轮次 +1')
    expect_eq(p.phase, 'finish')
  })

  await test('真实运行序列：派工 → 验收前合并 → 验收 → 收尾', () => {
    // the exact shape observed live: merge-back occurs BEFORE the verdict too
    const p = projectPhase([d('plan-criteria'), d('plan', 'build: 1 task(s)'), d('dispatch', 'round 1: 1 worker(s) for 1 task(s)'), d('merge-back', '1 workspace(s) applied to mainline'), d('verdict', 'VERDICT: DONE'), d('merge-back', '1 workspace(s) applied to mainline')])
    expect_eq(p.phase, 'finish')
    expect_eq(p.round, 1)
    expect_true(p.note.includes('写回项目'), p.note)
    // mid-run: the pre-verify merge must read as "handing to verification", not "finishing"
    const mid = projectPhase([d('plan'), d('dispatch', 'round 1: 1 worker(s) for 1 task(s)'), d('merge-back', '1 workspace(s) applied to mainline')])
    expect_eq(mid.phase, 'verify', mid.phase)
    expect_true(mid.note.includes('验收员'), mid.note)
    const run = projectPhase([d('plan'), d('dispatch', 'round 1: 2 worker(s) for 1 task(s)')])
    expect_eq(run.phase, 'run')
    expect_true(run.note.includes('2 个子任务'), run.note)
  })

  await test('未知决策类型不移动步进条', () => {
    const p = projectPhase([d('plan'), d('something-new', '???')])
    expect_eq(p.phase, 'plan')
    expect_eq(p.count, 1)
  })

  await test('预算确认属于计划阶段，备注人话', () => {
    const p = projectPhase([d('budget-confirm', 'round 1 est ~30k')])
    expect_eq(p.phase, 'plan')
    expect_true(p.note.includes('上限'), p.note)
  })

  await test('decisionsSince 只取本次运行（上一轮的决策被截掉）', () => {
    const all = [d('plan', '', 0), d('verdict', '', 10), d('plan', '', 100), d('verdict', '', 110)]
    const t0 = Date.UTC(2026, 0, 1, 0, 0, 90)
    const cur = decisionsSince(all, t0)
    expect_eq(cur.length, 2)
    expect_eq(projectPhase(cur).round, 1, '截取后应从第 1 轮重新计数')
  })

  await test('四个阶段顺序固定', () => {
    expect_eq(PHASES.map((p) => p.key), ['plan', 'run', 'verify', 'finish'])
  })

  console.log(`\n${PASS.length} passed, ${FAIL.length} failed`)
  if (FAIL.length > 0) {
    for (const f of FAIL) console.error('FAIL: ' + f)
    throw new Error(`${FAIL.length} test(s) failed`)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
