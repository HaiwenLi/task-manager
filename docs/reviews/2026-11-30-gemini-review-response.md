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

---

## Gemini 二轮回应（windows-opencode，2026-11-30 同日）

- 评审来源：同 docx「五、二轮复核结论」（对照提交 `8a01ce8` 与本回应文档一轮版）
- 验证方式：5 条新主张逐条行级核对 + xg-falsifier 二轮对抗证伪（只能删不能加；5 条全部主张撤——其中 1 条经最终裁量以**加固**名义落地，理由见下）
- 处置结果：**1 行加固（带失败测试钉）、1 组文档钉（纯测试，3 断言）、README 两处澄清、backlog §4 新增「模型窗口与预留」3 条已知边界；除加固外无行为变更**
- 一轮验收：你确认的 7 项修复 + 2 项测试补强 + F13 挂账不再逐条重复；以下只对 5 条新主张

| # | 二轮主张 | 处置 | 理由与落点 |
|---|---|---|---|
| R1（F1 边界）| `ownedRange` 抛错返回 null 时调度器放行并发，建议串行 | **已知边界（backlog §4）** | 机制属实（scheduler.ts:184-187），但预设伤害不可达：`reserveWorkspace` 在进注册表互斥锁**之前**就读 git（workspace.ts:212）——坏仓直接抛错、**不写任何记录**，两个坏仓任务各自报自己的 controller error（worker.ts:731-737），正是 scheduler.ts:181-184 注释记录的裁决归属。「被另一任务占用」需要 sibling 的预留**成功**，即只读 `rev-parse` 在毫秒间自愈，而真实失败模式（git 缺失 / unsafe repo / 损坏 config）都是稳定的。串行化未知边界还会无谓推迟**不同**坏仓的不相交任务 |
| R2（F2 边界）| `run.accepted` 单进程 vs `firstRefusedAt` 跨进程，建议钳制 `max(firstRefusedAt, runStartedAt)` | **已知边界（backlog §4）** | 比较方向属实（worker.ts:347-349 `servedSince`），但钳制是空操作：`run.accepted` 是单进程内存 Map（model-wait.ts:191-209），本进程的接受时间必然晚于进程启动；跨进程的旧接受对新进程不可见，恰是钳制想加的效果——现行代码已等价实现。你描述的真正场景是「窗口内模型中途死亡」：结算启发式只看时间戳（README:380 设计），单进程内同样发生，与跨进程锚定无关 |
| R3（F4 后半）| 全量 retry 保留 `stage: "review"` 的 model-wait，锁死 worker | **已知边界（backlog §4）** | 机制属实（reconcile.ts:184-187 原样写回；改 **worker** 链不触发 prune——该记录按 reviewer 链 prune，model-wait.ts:36-41），但三重文档化：reconcile.ts:181-183 注释、README:565、一轮 F4 后半。「锁死」夸大：窗口是拒绝对刻 + 一个 `modelCooldownMs`（默认 60s），人工 retry 早已过窗；窗口内 retry 是**可见等待**并报最近窗口（scheduler.ts:254-257）；逃逸路径——改 reviewer 链即失效、任何接受的 worker 回合清记录（worker.ts:1628）、worker 阶段新拒绝替换它（worker.ts:1273-1274） |
| R4a（F6 残留）| catch 分支 `BACKEND_DEFAULT` 被 `allowPaidModels` 放行 | **加固落地（+1 钉）** | 触发不可达：正常拒答 / 超时 / 空目录都在 judge 内部 `allSettled` 消化（budget.ts:294-312），catch 只被**契约违规**的 adapter 触发——目录解析出垃圾（本仓自己的测试就用这种假 adapter 打它：budget.test.ts:257-262），内置 adapter 校验答案（opencode.ts:197-199）。但 catch 分支与 `unconfirmedDefault` 的永拒契约（budget.ts:363-365）不一致是真的：**1 行加固** `if (ref === BACKEND_DEFAULT) return undefined`（exactAuthorization，budget.ts:356），钉证明无修复时放行为 `true`。零 live-path 变更 |
| R4b（F6 附带）| 澄清 `allowPaidModels` × `allowedProviders` | **文档钉（+3 断言，无行为变更）** | 已文档化的分工：README:69「为 true 时按量计费模型一律放行」、README:104「**allowedProviders 放行不了按量模型**」、budget.ts:321-325（paid 分支不看 provider）。新钉三断言：按量模型 + `allowPaidModels` + provider 不在围栏 → 放行；按量模型 + 仅 provider 点名 → 拒绝；免费模型 + `allowPaidModels` + provider 不在围栏 → 拒绝（paid 毯子不是免费模型的围栏） |
| R5（F4a 文档）| README 应写明指纹计数跨手工 retry 的语义 | **已补** | 行为属实（acceptance-failures.json 不在归档清单 reconcile.ts:142，跨手工 retry 保留，只有验收通过才清 worker.ts:1803-1806）。一轮回应引用「README:565 不归档」其实是 model-wait 的段落——**引用漂移**正是二轮翻案的根因，承认。README:554 已补显式语义（「手工 `taskctl retry` 不清也不归档它——人工修完必须一次过」），顺手修正 :156 的「本次执行里第一次被拒」陈旧措辞（跨进程锚定是 README:380 的设计） |

### 三个附带请求

1. **allowPaidModels × allowedProviders**：已钉（R4b 行），无行为变更。
2. **下轮评审 execution.ts / batch.ts**：接受，按你点的优先级来。
3. **冻结离线机制、跑真实项目**：正是 backlog §1.1 以来的既定方向，本轮之后开始。

### 验证纪律（二轮）

- R4a 加固钉验证过「无修复必失败」（stash 源码 → 恰好该测试失败 → 恢复 → 全绿）
- 其余处置不动行为、无需钉；全部边界条目带行号与触发条件进 backlog §4「模型窗口与预留」，等真实项目触发再动手（不引入无触发条件的新机制）
