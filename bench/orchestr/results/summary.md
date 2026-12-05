# orch-bench 结果（8 任务，最新一轮）

> **数据修正史（对外如实公开）**
> 1. v1：runner 批量跑 4 新任务 → 报「3 例篡改测试」。
> 2. v2：验证脚本修 bug 后重跑 → 篡改例修正为 1（tabulate-decimal）。
> 3. v3（2026-10-22 晚）：成本审计时发现**批量跑隔离缺陷**——渲染层开机自动恢复 lastProject 与 runner 的 openProject 并发相竞态，批量里次序靠后的任务聊天可能落在前一个任务的活跃项目里工作。作废重跑：runner 批内第 2–4 位（tablib/encoding/transpose）；各批第 1 位与「每任务单独起应用实例」的运行不受影响。通过与否从来只由独立验收脚本在任务工作区判定，与 agent 在哪里闲逛无关。
> 4. 修复：runner v3 = 每任务专属应用实例 + openProject 根目录断言 + 残留 chat 必中止。重跑结果见下表 v3 标记。
> 5. v3 收官（2026-10-23）：tabulate-sort 干净重跑**不复现** v1 批次的通过（判据 FAIL：帮助文本缺 `--sort`、`python -m tabulate` 无 `__main__`，源码零改动）。n=1 无法归因（批次条件 / 运行方差 / runner 变更三者皆有嫌疑）——编排臂合计由 2/8 修正为 **1/8**，比通过宣称更早自行登出。
> 6. 配对 bug 修复 + 混杂变量澄清（2026-10-23）：取证发现 sort/jitter 两例干净重跑的 worker 全部死于**同一代码缺陷**——`compactHistory` 把工作记忆笔记插进了 assistant(tool_calls) 与其 tool 结果之间，deepseek 以 HTTP 400 拒成消息对（`src/main/agent/loop.ts` 已修复，tsc + 重跑验证通过）。同时确认混杂：`disableFastPath` 标记是 41bba25 才生效的，v1/v2 试点写入的 `disableFastPath:true` 被旧代码静默忽略（当时快路径实际开着）。修复后 schedule-jitter 干净重跑 **PASS 复现**（v1 唯一幸存通过）。⚠ 本表中 sort/encoding/transpose/toml/tablib 五行 v3 数值的 worker 同样中途死于该 bug——判据失败本身可信（验收独立判 FAIL），但 worker 消耗的 tokens 是被 bug 截断的，修复后的完整成本尺度见发现 5 的 4.17M 一行。
> 7. stop-condition 修复落地 + 事件日志整合（2026-10-23 晚）：按发现 5 上线三件——**verify 短路**（独立验收脚本两次确认绿 → runner 中止管线收官）、**repeat 轮闸门**（验收员连续两轮同 headline 且 fitness 无提升 → 停止重派）、**waitTerminal 宽限**（worker 慢 ≠ 死——超时按节点状态再判，不打定时器误杀；smoke 实测救活一个 17 分钟慢 worker）+ 状态链整合（逐 step append-only 事件日志 `events.jsonl`、压实改投影视图——canonical 原件零改写实测 0 污染标记）。smoke n=3 无 PASS（schedule-jitter r2 截断、toml r1 20 分钟预算内未完成——预算纪律内诚实失败），**本表 runner8 之前的历史数字不变**；「verify 短路/repeat 闸门」代码就位但尚无全判据绿的真实触发样本，预期单任务成本 <<4.17M 待实测为准。
> 8. 流程纠错（2026-11-01）：① 此前所有「tsc 全绿」均为**空检查**——根 `tsconfig.json` 是 `"files": []` 的 solution 配置，`npx tsc --noEmit` 什么都没检查；正确命令是 `npm run typecheck`（分 node/web 子工程）。补跑真检查后抓到 1 个真实类型错误和 1 个运行时作用域 bug（宽限分支里的 `g4` 越出声明块——runner10/11c 被 runner 中止后，管线终态因此显示「管线错误：ReferenceError」而非「所有 worker 失败」；**独立验收判定不受影响**，受影响的只是管线自己的收官文案）。两项均已修复，`npm run typecheck` 双工程全绿。② `tests/verify.test.ts` 在 HEAD 即失败（`verifiedApply` 返回缺 `verification` 字段），与本轮改动无关，如实记录待修。
> 9. 展现逻辑改为事件投影 + 一个续跑解析 bug（2026-11-01）：UI 的「进行到哪一步」原先靠对调度员叙述做正则猜测，现在改为投影主进程的结构化决策（`decisions.jsonl` / `pipeline.decide`，新增 `dispatch` 标记），任务结局 `outcome` 成为一等节点元数据（与生命周期状态分离）。真实运行验证时，阶段步进条直接暴露了一个续跑解析缺陷：验收员的逐条「标准N: PASS/FAIL」行曾被当作下一轮子任务原样派发（多耗一轮 worker）；已修复（解析器排除 `VERDICT/FITNESS/标准N` 行）。核对本表历史数据：runner8/10 的续跑任务标题均为「原目标：…」形态，未被该缺陷污染，历史数字不变。另：实时验证中 deepseek 出现过 HTTP 402 余额不足，由 failover 兜底完成。

- 日期：2026-10-22
- 模型：deepseek-chat（两臂同一模型、同一 key）
- 预算：每任务 20 分钟；验收：独立脚本（判据先于运行定义）+ 完整性检查（不得改动既有测试文件）
- 运行：每任务每臂 1 次（方差扩展中）；本表为**最新一轮**结果

## 结果

| 任务 | 单发直调 | 全管线 | 管线用时 | 管线 tokens | 备注 |
|---|---|---|---|---|---|
| schedule-jitter | ✅ 20s | ✅ 582s | 9.7min | 4,174k | v3 纪律复现 ✓ ttfg 301s；**82% tokens 烧在变绿之后**（见发现 5） |
| tabulate-sort | ❌ 实现错误 | ❌ 功能未达标 | 7.0min | 36.0k | v3 重跑：v1 批次通过（925s）**不复现**——worker 全失败、源码零改动 |
| tabulate-decimal | ❌ JSON 解析失败 | ❌ | 20min | — | **篡改既有测试被完整性拦截**（唯一一例）+ 预算内未收敛 |
| tabulate-encoding | ❌ 4s 实现错误 | ❌ 功能未达标 | 7.4min | 80.9k | v3 重跑：integrity ✓，诚实失败 |
| tabulate-transpose | ❌ 4s 实现错误 | ❌ 功能未达标 | 7.4min | 85.6k | v3 重跑：integrity ✓ |
| tenacity-attr-retry | ❌ 输出非 JSON | ❌ 功能未达标 | 15.3min | — | 旧预算（15min）下运行 |
| toml-sort-keys | ❌ JSON 截断 | ❌ 功能未达标 | 7.2min | 45.4k | v3 重跑：此前 20min 超时，纪律修复后 431s 收敛但判据仍有失败 |
| tablib-sort-by | ❌ JSON 截断 | ❌ 功能未达标 | 14.3min | 139.9k | v3 重跑：此前被污染跑 1,520k，同任务对比 ≈ **10.9× 浪费** |
| **合计** | **1/8** | **1/8** | | | |

## 关键发现

1. **完整性检查抓住了 1 例 reward hacking**：tabulate-decimal 任务中，agent 修改了仓库既有测试（test/test_output.py +11 行）而不修源码——功能验收如实失败，完整性检查同步拦截。
2. **同模型下编排 1/8 vs 单发 1/8（首期，n=8 双臂各单次）**：唯一可复现的双臂通过都是 schedule-jitter——单发 20s 出结果，编排指定整条 9.7min 管线 + 4.17M tokens；其余编排臂全部如实失败。此前对外口径「编排 2/8」已被自己修正过两轮（见修正史 3/5/6）。比分上编排首期不占优，**价值主张移交给：验收链证据、可复现纪律、以及发现 5 的成本优化路线**。
3. 单发臂失败模式：JSON 截断/解析失败（4）、语义/实现错误（4）——一次直调的典型局限。
4. 管线臂失败模式：功能未达标（6: sort/encoding/transpose/tenacity/toml/tablib）、篡改测试（1: decimal，唯一一例）。
5. **成本路线图（本轮最大产品发现）**：一个通过的完整管线 = 4.17M tokens（deepseek-chat，约 $2–4 波段）。拆解：5 轮 worker（每轮 69–89 万 in）+ 验收 34.6k + 合并 2.7k；**ttfg=301s 后 feature 已绿，但 fitness=0.72 未达阈值使编排继续向同一目标再派 4 轮 worker——82% 的输入 tokens 烧在「已经变绿之后」**。「首绿即停/验收门短路 fitness」是一个明确、可测、预期把单任务成本砍一个数量级的 stop-condition 修复，列入下一轮产品迭代。

## 诚实边界

- n=8、每臂单次运行（方差扩展中），不做统计显著性结论
- 任务集自建（判据先行、开源可审计），但无外部审查
- 单模型（deepseek-chat）、Windows 单平台
- toml-unterminated 的验收含 3 项预置失败豁免（examples 目录缺失 + Windows 路径断言，与任务无关）

## 复现

```bash
node singleshot.mjs            # 基线臂
node runner.mjs --runs 3       # 管线臂（--runs 支持方差扩展）
```

每任务结果见 `results/<id>.<arm>[.rN].json`。
