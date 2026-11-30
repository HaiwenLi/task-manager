# Gemini review 一轮回应（windows-opencode，2026-11-30）

- 评审来源：`docs/reviews/2026-11-30_gemini_review.md.docx`（Gemini，基于 `main@e561d958` 快照）
- 验证方式：全部 13 条经行号与语义人工核对 + xg-falsifier 对抗证伪（只能删不能加）
- 处置结果：**7 条修复（每条带失败测试钉）、3 条证伪（文档化设计意图）、2 条测试补强、1 条挂账 backlog**

## 总表

| # | 级别 | 发现 | 处置 | 落点 |
|---|---|---|---|---|
| F1 | 🔴 | resourceKey 与预留锁边界分裂 | **已修** | `ownedRange`/`rangesOverlap` 从 workspace.ts 抽出共享判定，scheduler 复用；+2 钉（linked worktree、非 git 父子目录）|
| F2 | 🔴 | 跨进程 firstRefusedAt 污染停机判决 | **证伪** | README:380 明文「跨进程累计」、`tests/model-rounds.test.ts:356-373` 断言该行为是设计；陈旧的 model-wait.ts 注释已更正 |
| F3 | 🔴 | acceptRender 漏 task 级 stop 与渲染后定义校验 | **已修** | 两处手写检查改 `assertNotStopped(r, "render check")`；渲染后补 `requireUnchangedDefinition`；+3 钉（task 级 stop×2、定义漂移）|
| F4 | 🔴 | retryTask 残留 acceptance-failures / 错配 review 窗口 | **证伪** | 两者均为注释+README 明文的设计（worker.ts:1755「survives the attempt on purpose」；README:565「不归档」）|
| F5 | 🟡 | parkReviewFromRecord 锁外改状态 | **已修** | setStatus 移入 `withMutex`，恢复与 `holdForRefusal` 相同的锁契约 |
| F6 | 🟡 | 护栏目录不可读时 exactAuthorization fail-open | **证伪** | budget.ts:335-341 与 README:106 明文设计：目录读不到时「所有者点过名的授权仍有效」；未点名仍 fail-closed |
| F7 | 🟡 | retry --review-only 改链继承旧轮次 | **已修** | `refusedRound` 加链比对（链变即重数）；CLI 按 README:373「改链即失效」删除旧记录；+2 钉 |
| F8 | 🟡 | reconcile 与 retry 口径不一致 | **已修** | reconcileTask 复用「blocked 或推迟 open」前置条件，推迟 open 给 retry-allowed；+1 钉 |
| F9 | 🟡 | 核心测试弱断言 | **已补强** | scheduler 串行化测试加「两任务都跑过」断言（peak 单独会漏饿死）；watch 加 watchQueue 级 watcher-error + 锁释放测试；outage 跨 run 场景随 F2 证伪不需要 |
| F10 | 🟢 | README 测试章节滞后混放 | **已修** | live-phase2 描述改 11 项零派发、live-stop 改 28 项；补 live-phase3/live-ctrl-break；流水账移出「凭据与隐私」 |
| F11 | 🟢 | since null 兜底 + backlog:101 过时 | **已修** | worker.ts outage 行补 `?? record.updatedAt`；backlog:101 更正为「复核链沿用 worker 链」 |
| F12 | 🟢 | parseVerdict 空 evidence 放行 + 锁外清理 | **已修** | 规则 9 落地为代码：pass + 空 evidence → unclear（fail 无证据仍 fail，判据 ID 即返工指令）；四处删除（rework.md / model-wait ×2 / review-pending）包进 `owned()`；+3 钉 |
| F13 | 🟢 | 拆分超长核心文件 | **挂账** | 事实全部核实（行数、缺陷聚集模式）；拆分本身按 backlog 原则等触发：同一类不变量再漏一处时动手 |

## 证伪理由摘录（供二轮核对）

- **F2**：`README.md:380`「轮次和第一次被拒的时间记在推迟记录里、**跨进程累计**」+ `tests/model-rounds.test.ts:356-373`（"continues the round count across a restart, **and keeps the first refusal**"）——继承是 P3 的设计本体，不是残留。你指出的"时间窗与轮次是两个语义"由同一句文档否定：两者一起累计、一起被手工 retry 清零。
- **F4**：`src/worker.ts:1755-1761`「**It survives the attempt on purpose**…A pass deletes it」；`src/reconcile.ts:176-181` 注释「The deferral stays (design §6)」+ `README.md:565`「model-wait.json 不归档」。两条"残留"各有意图注释与 README 段落。
- **F6**：`src/budget.ts:335-341`「**except one the owner has authorized exactly**: a catalogue that is down cannot invalidate 'run this model'」+ `README.md:106` 同义中文。`allowPaidModels: true` 是所有者的显式额度授权，未授权的仍然 fail-closed。

## 附带收获（falsifier 观察项）

- `model-wait.ts:25` 陈旧注释（"this run's first refusal"）是 F2 读起来像 bug 的根源——已更正为跨进程锚定的描述。
- `worker.ts` 第 4 处锁外删除（reviewStage 的 `clearModelWait`，你未列出的同类）与 F12 一起包进 `owned()`。

## 验证纪律

每个修复都验证过"钉测试在无修复时失败"（stash 源码改动 → 恰好对应数量的新测试失败 → 恢复 → 全绿）。全量门禁（npm test / tsc / typecheck / 离线脚本）与 prepush 扫描在提交前跑过，结果见提交历史。
