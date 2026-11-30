# 不变量登记簿

**这是什么**：跨切面规则的唯一登记处——「一条规则 → 全部落点 → 钉在哪」。它存在的理由（2026-11-30 复盘，`docs/reviews/2026-11-30-retro-external-review.md`）：只活在代码和注释里的规则会跨会话漂移，Gemini 一轮找到的 7 个真修全部是这类漂移。

**怎么用**：
- 给下面任何概念**新增落点**前，先横向审计——grep 该概念全部既有落点，逐处比对契约，再动手（CONTRIBUTING §2 的强制规则）。
- 改某条规则的判据时，必须同步改它**每一个**落点，并让钉保持全绿。
- 落点写**符号名**，不写行号：行号会漂移（一轮回应的 :565 引用漂移直接引发二轮重诉）；符号名可以 grep。
- 新登记的规则必须带钉（CONTRIBUTING §5 的失败回归纪律同样适用于这里）。

## 登记

### 1. 一个重叠判定，两处共用

**规则**：workdir 重叠只由 workspace.ts 的 `ownedRange` / `rangesOverlap` 判定；调度器与预留层共用，不得各写一套。
**落点**：`src/workspace.ts`（定义）、`src/scheduler.ts` `startAvailable`（排队判定）、`src/workspace.ts` `reserveWorkspace`（预留判定）。
**钉**：`tests/batch.test.ts` / `tests/scheduler.test.ts`（linked worktree、非 git 父子目录——F1 的两个钉）。
**来源**：Gemini 一轮 F1（两套判定漂移：调度器按 path 判、预留按 git 边界判）。

### 2. 每条 settle 路径都查停止与定义漂移

**规则**：验收、渲染验收、复核——每条会结算任务状态的路径都必须过 `assertNotStopped`（任务级）并在关键边界重验定义（`requireUnchangedDefinition`）。
**落点**：`src/worker.ts` 验收路径、渲染验收路径（`acceptRender` 前后的两处）。
**钉**：F3 的三个钉（任务级 stop ×2、渲染后定义漂移）。
**来源**：Gemini 一轮 F3（渲染路径漏抄验收路径的门）。

### 3. 任务状态变更在互斥锁内

**规则**：对任务文件 `setStatus` / 改状态类写入必须发生在 `withMutex`（任务互斥）内——与 `holdForRefusal` 同一锁契约。
**落点**：`src/worker.ts` `holdForRefusal`、`parkReviewFromRecord`、`reviewStage` 及后续任何新的 park/hold 函数。
**钉**：F5 的钉（park 后锁外无写入）。
**来源**：Gemini 一轮 F5（parkReviewFromRecord 把 setStatus 写在锁外）。

### 4. 模型等待与返工文件的删除都走 owned()

**规则**：删除 `model-wait.json`、`rework.md`、`review-pending.json` 的每一处都必须包在 `owned()`（所有权断言）内——包括**将来新增的**第 5、6 处。
**落点**：`src/worker.ts` 的 4 处（rework.md、model-wait ×2、review-pending；第 4 处是一轮 F12 补的）。
**钉**：F12 的钉。
**来源**：Gemini 一轮 F12（第 4 处漂移——规则在前 3 处正确实现的情况下照样漏）。

### 5. 轮次锚定在链上

**规则**：`refusedRound` 只在同链时继承轮次；链被编辑（worker 链或 reviewer 链，看记录的 stage 与链字段）即失效。`retry --review-only` 删除链不匹配的旧记录。
**落点**：`src/worker.ts` `refusedRound`、`src/cli.ts` retry --review-only 路径、`src/model-wait.ts` `pruneModelWaits`。
**钉**：F7 的两个钉。
**来源**：Gemini 一轮 F7（继承不看链 / 删记录不留）。

### 6. reconcile 与 retry 对同一盘面给同一结论

**规则**：只读诊断（`reconcileTask`）与重开（`retryTask`）必须共用「blocked 或推迟 open」前置判定——两个命令不允许对同一盘面给出两个结论。
**落点**：`src/reconcile.ts` `reconcileTask` / `retryTask`。
**钉**：F8 的钉（推迟 open → retry-allowed）。
**来源**：Gemini 一轮 F8。

### 7. 提示词规范必须有代码对应物

**规则**：复核提示词里的每条硬规则（「硬规则」块的规则 9 等）必须在 `parseVerdict` 里有代码实现；提示词改规则 = 代码同步改 + 钉同步加。
**落点**：`src/worker.ts` `parseVerdict`；提示词模板（`buildReviewPrompt`）。
**钉**：F12 的钉（pass + 空 evidence → unclear）。
**来源**：Gemini 一轮 F12 前半（规则 9 只在提示词文本里）。

### 8. 预算护栏永不放行未具名默认

**规则**：未具名的后端默认模型（`(backend default)`）永远拒绝——可读路径经 `unconfirmedDefault()`，不可读路径经 `exactAuthorization` 的 BACKEND_DEFAULT 早退。`allowPaidModels` 不得成为唯一翻板。
**落点**：`src/budget.ts` `unconfirmedDefault` / `exactAuthorization`（`judgeRefs` 的 catch 分支是唯一传它进来的路径）。
**钉**：`tests/budget.test.ts`（88-92 的永拒 + 二轮 R4a 的 catch 分支钉）。
**来源**：Gemini 二轮 R4a（加固）。

### 9. 复用的 pid 宁可误报 uncertain，不可误杀（ADR-0007）

**规则**：任何按 pid 击杀的路径，都必须能证明「这个 pid 还是我们的进程」：已观察到自身退出的根不再发信号（win32 根守卫、POSIX `stopTree` 的 `rootAlive` 门）；列举出的 pid 只报告不补杀。
**落点**：`src/execution.ts` `cancel` 的 win32 早退守卫、`stopTree` 的 ESRCH 回退门（`rootAlive` 参数，`cancel` 传 `!exited`）、`platformTreeControl.killTree`。
**钉**：`tests/execution.test.ts`（C1 传递钉：cancel 把存活事实交给击杀工具）。
**来源**：我方对 Gemini 补丁的对抗审查（C1，`ddc1177`）——它自己写的补丁漏了这条。

## 维护约定

- 新增规则：登记（规则/落点/钉/来源四项齐全）→ 钉先红后绿 → 在同一提交里进本文件。
- 落点增删：改「落点」行 + 对应钉，同提交。
- 每次真实项目复盘（backlog 更新节奏）时过一遍本文件：落点还全吗、钉还绿吗。
