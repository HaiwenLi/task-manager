# 遗留项与已知边界

这份文件记录"**有意没做**"和"**做了但有限制**"的东西，避免下次重新讨论一遍，也避免后来的人把当前实现信得比实际更足。

它不记录已完成的工作——那些在 [真实任务复盘](reviews/2026-11-16-real-task-retro.md) 里有逐条依据（N1–N5 已闭环）和两次独立复核报告（`reviews/2026-11-17-*-review.md`）。

更新方式：每跑完一批真实任务，把新发现的问题加进来、把已经不再需要的划掉。**不做**不等于**忘了**，也不需要为了列表变短而做。

最后更新：2026-11-30（Gemini 二轮（对照 `8a01ce8`）验收一轮全部落地干净；5 条新主张：1 条以加固落地（budget.ts `exactAuthorization` 拒绝未具名默认，带失败测试钉）、其余 4 条证伪为已知边界并进 §4 新类目「模型窗口与预留」；README:554 补手工 retry 的指纹语义、:156 更正为跨执行锚定；下一步方向仍为**用真实项目验证**）

---

## 2026-11-24 对账（只列已核实的出入）

本文件其余部分停在 2026-11-17。下表是对照当前代码与 2026-11-24 的验证，**已核实**不再成立的条目；其余条目没有逐条复核，读的时候按这个日期折算。

| 处 | 原文 | 现状（已核实） |
| --- | --- | --- |
| 第 1 节 `tsc --noEmit` | 「从未执行过」（TSD 透明加密，`tsc` 读到密文） | 2026-11-24 在本机可以运行：`npx tsc --noEmit` 退出码 0，remediation plan 的每一轮门槛都有记录。原因没有查（白名单或加密状态变了），这里只记事实 |
| 第 1 节 `tsc --noEmit`（检查范围） | 未提；此前只包含 `src/`，`tests/` 从未被类型检查 | 2026-11-25 起 `npm run typecheck`（`tsconfig.test.json`）同时检查 `tests/`、`scripts/` 和 `vitest.config.ts`。纳入时报出 46 个错误，全部在测试一侧（测试替身缺接口要求的方法、夹具缺必填字段、联合类型未收窄就读字段），已清零 |
| 第 1 节「真实环境端到端」 | 「大部分未跑过」 | 2026-11-24 做过有界 Live 验证（`scripts/smoke.ps1 -Live`、`scripts/live-phase2.ps1 -Live` 15/15），见 README「测试」。取消与中断恢复已于 2026-11-27 在 opencode v2.4.2 上验证（`scripts/live-stop.ps1 -Live` 17 项 PASS：打断回合与验收命令、任务回到 `open` 不耗 `retries`、重跑用新会话、没有进程残留）；控制台里按 Ctrl-C 于同日实测（控制器立即收到、约 2 秒内确认停止、退出码 130，连按两次只提示 `still stopping`），对真实进程发送 SIGTERM 仍未实测；复核超时仍未验证 |
| 第 1 节末句的用例数 | `307 passed / 1 skipped` | 已过时；当前门槛见 [phase2-review-remediation](superpowers/plans/2026-11-24-phase2-review-remediation.md) |
| 第 0 节「Simple/Complex 自动分流的分类 agent」 | 「分类器要等 `escalated` 事件积累出比例才有依据」 | 设计 §16 已经落地了模型分类（`taskctl add` 按模型给的车道决定是否等签字）。它与 ADR-0008/0009 的冲突**已于 2026-11-28 了结**：[ADR-0010](adr/0010-lane-declared-by-operator.md) 重述「没有分类器决定车道」并撤掉 ADR-0008 的「用户原话」路径；分类器仍不存在，`taskctl lanes` 的打印器在 2026-11-29 按 §18 P17 移除 |
| 第 5 节「已知偶发」 | `tests/worker-review.test.ts` 1 次失败，「撞上慢 IO」，未修 | 2026-11-24 在 `tests/model-chain.test.ts` 上复现并定位了**一个**同类根因：Windows 上改名覆盖被短暂拒绝（EPERM）时，锁心跳把它当成所有权丢失。改名统一带重试、心跳写失败不再等于丢锁之后，同一循环 45 次不再失败。当时 `worker-review` 那次是否同因，无法回溯确认 |

---

## 方向（2026-11-17 定）

判断标准只有一条：**能不能改变下一次真实任务的结果**。能，就做；不能，或者做起来复杂而收益小，进这张表等触发条件。

所以本期不建新功能。已经加进来的机制——车道、`verify`、渲染检查、EGM 复核规则、返工空转判定——全部只有 fake adapter 下的证据。再加一层功能，只会让"未验证的面积"更大。下一步是拿真任务跑，看哪些机制真的触发、哪些是摆设，数据出来再决定后续。

下面每一项都写了"什么时候值得做"。到那个时刻再做，不是现在。

## 0. 车道与验收（`feat/task-lanes` 之后）

已落地：`--quick` 无 spec 车道、`verify: human|mechanical|render`、运行期向上升级（`ESCALATE:` / 会话交接），以及 `taskctl verify` 的无头浏览器渲染检查。下面这些是**没有一起做**的部分：

| 项 | 说明 | 什么时候值得做 |
| --- | --- | --- |
| Simple/Complex 自动分流的分类 agent | 现在车道由人或显式 flag 选，升级在运行期兜。分类器要等 `escalated` 事件积累出比例才有依据 | 跑够真实任务、能统计"快速车道里被升级的比例"之后 |
| 升级写回 `complexity` | 升级只进 journal 和事件流，任务文件不改（避免动 `definitionDigest`），所以 `board` 看到的仍是开单时的车道 | 需要按"实际复杂度"统计工作量时 |
| 渲染检查的覆盖面 | 只看横向溢出、空白、未捕获异常、坏图。纵向遮挡、对比度、字体缺失都不在判据里 | 出现"渲染通过了但人一看就是坏的"时 |
| `verify: render` 的浏览器依赖 | 机器上没有 Chrome/Chromium 时任务 `blocked`（而不是退化成复核）。这是刻意的，但意味着渲染任务不能跑在无浏览器的 CI 上 | 要在 CI 里跑渲染验收时，先加一个 headless 浏览器镜像 |
| 快速车道的归档 | 现在 `--quick` 的任务和别人一样留在 `tasks/` 里，没有自动清理。跑多了会堆积 | 快速任务占比高到看板被淹时（届时做二级存储 + `prune`） |

## 1. 验证层面的空白（最重要）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| `tsc --noEmit` 类型检查 | **从未执行过** | 本机源码被 TSD 按进程白名单透明加密，同一份文件不同进程看到的字节不同：`node`/`tsx`/`vitest` 在名单里，读到明文（所以测试跑的是真代码）；`tsc` 不在名单里，读到密文，报 `TS1490 File appears to be binary`。`git archive` 导出到 `%TEMP%` 也不管用（写入即加密，与目录无关）。所以"类型正确"目前只有**人工读代码**这一个证据。要验必须在一台不受 TSD 覆盖的机器上跑 |
| 加密范围不止 `.ts` | 已确认（2026-11-16） | `tests/fixtures/process-tree.mjs`、`tests/adapters/fake-opencode.mjs` 同样是密文存放：本仓的 `read` 工具判定 `binary file`，`graphify update` 报 `not valid UTF-8; read it as latin-1`，而 vitest 照常执行。**看到这类警告不要"另存为 UTF-8"**——那一步会把明文写进磁盘，正好破坏当前的加密状态。代价只是这些文件在知识图谱里没有符号 |
| 真实环境端到端 | **大部分未跑过** | `modelFallbacks`、`tolerate`，以及 2026-11-16/17 新增的车道、`verify`、渲染检查、EGM 复核规则、空转判定，证据全部来自 fake adapter。逐条见 §1.1 |

这两条是"代码可信度"的天花板。在它们补上之前，`307 passed / 1 skipped` 只证明逻辑分支对，不证明类型对、也不证明在真后端下对。

## 1.1 新机制的真实反馈缺口（2026-11-17）

每条都只有 fake adapter 或自制产物下的证据。真跑第一批任务时，就盯这张表：

| 机制 | 不知道的事 | 去哪里看 |
| --- | --- | --- |
| `ESCALATE:` 升级 | 真实 worker 会不会写、会不会滥用（每次都说"比预想大"就等于没有信号） | journal 的 `escalated` 条数 / 任务总数 |
| `verify: render` | 只在自制页面上验过；真实产物会不会误报（管理后台类页面的横向滚动容器）或漏报 | `render.json` 与人工看一眼的差异 |
| EGM P1 提示词 | 真实 reviewer 是否真按"引具体产物""带严重级""先复述"执行 | `review.json` 的 `criteria[].evidence` 是否像引用，`defects` 有没有 🔴/🟡/🟢 |
| 返工空转判定 | 真实 reviewer 两轮给同一批 fail 很常见，"worker 没动"与"判据本身写死"在信号上无法区分 | `blocked ... stalled` 出现在哪类任务上 |
| 快速车道 | 没有 criteria 的快速任务会不会大量停在 `awaiting-human`（等于白跑） | `awaiting-human` 里快速任务的比例 |

顺带一个容易误判的点：`tsc` 读不到源码 ≠ 源码有问题。同一棵树里 `node` 能读到明文、测试 300 条全绿，说明差别在"哪个进程被放行"，不在文件本身。任何工具报"文件损坏/非 UTF-8"时，先确认它是否在 TSD 白名单里，再决定要不要动文件。

## 2. 功能待办（retro N6–N9）

| 项 | 量 | 现在不做会怎样 | 什么时候值得做 |
| --- | --- | --- | --- |
| **N6 acceptance 生成器** | 1.5 天 | 表格/文档类任务全靠模型复核。真跑数据：复核 92k input vs 执行 33k，其中大半是脚本一条命令就能断言的东西（行数、表头集合、前缀缺失、回读差异） | 复核费用/延迟成为瓶颈时；或返工轮次里有"本该脚本抓出来"的失败时 |
| **N7 证据自包含** | 0.5 天 | 每回合 transcript 不落盘，回看要手工 `session export`；`review.json` 没有 `reviewerSessionId`；journal 没有逐回合 token/耗时 | 需要复盘"模型当时到底看到了什么"时——排查复核误判尤其需要 |
| **N8 进度可见** | 0.5 天 | 首个回合 20 分钟没有任何 CLI 输出，只能靠外部 telemetry 猜它还活着 | 长任务变多、盯盘成本变高时 |
| **N9 控制台编码** | 0.2 天 | Windows 控制台中文乱码，日志要重定向到文件才看得清 | 换成 Windows Terminal + UTF-8 后可能自动消失；先确认再动 |

## 3. 小尾巴（都是"卡住时少个工具"）

| 项 | 量 | 说明 |
| --- | --- | --- |
| `taskctl retry --reset-sessions` | 0.3 天 | 因**会话预算耗尽**而 blocked 的任务，`retry` 只重置计数、不重置会话链，重开后立刻再 blocked。是个死循环，但只影响这一类 blocked |
| ~~`taskctl workspace list` / `prune`~~ | ~~0.5 天~~ | **2026-11-29 已做**（`afb471c`；随后 `c5c3f72` 修正一处文档引用）：`taskctl workspace list` 列出注册表（路径、attempt、marker），`taskctl workspace prune --yes` 只清 marker 已不在的泄漏记录；marker 还在的留给 `reconcile` / `retry`。`prune` 必须显式 `--yes`，不自动抢 |
| 注册表错误分类 | 0.3 天 | 注册表损坏时 `reservationsFor()` fail closed 抛错（安全），但 `reconcile` 会把栈打给用户而不是给一个结论 |
| 预留三态 | 0.3 天 | Git 元数据读不出来时退化为纯路径比较，诊断会误报"无预留"。正确形状：`known-common` / `known-no-common` / `unknown` → `unknown` 映射到 `manual-review` |
| provider 退避 | 0.2 天 | 降级链只有"换模型"，链走完就按 `retryLimit` 计失败，没有等待重试 |
| `reviewerModel` 与 `model` 强制不同 provider | 0.2 天 | 只写进文档，没强制。同 provider 的"独立复核"独立性存疑，但强制会让人用 `--allow-same-provider` 绕过，不如讲清楚 |
| 恢复面的 ADR | 0.3 天 | `reconcile` / `retry` 的语义（什么能自动恢复、什么必须人工）还没进 `docs/adr/`，目前只在 README 和代码注释里 |
| `tolerate` 的 CLI 入口 | 0.2 天 | 现在只能改 frontmatter，和 worker 同一条通道——已被定义检查兜住（执行期改定义 → 验收作废），但人工操作也不方便 |
| 拆分 `worker.ts` / `cli.ts` | 2-3 天 | 两文件各 2400+ 行，2026-11-30 Gemini review 的多个真实漏洞都是"同一安全不变量散落多处、加功能时漏改一两条分支"（render 门禁漏 task 级 stop、park 漏包锁、refusedRound 漏比链）。当同一类不变量**再**漏一处时，按职责拆 worker-review / worker-render / worker-outage 并统一门禁包装器 |
| ~~README 的复核章节与提示词同步~~ | ~~0.1 天~~ | **2026-11-30 已做**（`6796ccd`）：README「复核流水线」与 `buildReviewPrompt` 对齐——压力测试立场、证据强制（逐条判据必须引具体产物行/文件）、严重级前缀（🔴/🟡/🟢）、先复述再做结论 |

## 4. 已交付功能里的已知边界（别当成 bug 报）

**模型降级链**
- 只在 adapter 判定 `failure: "provider"`（429 / 配额 / 鉴权 / 5xx）时轮转；其它错误照旧计失败
- 换模型即换会话：新模型不续用别的后端创建的会话，被拒的回合也不记进 `sessions`
- 链走到哪一步只记在这次 attempt 的内存里（2026-11-29 起）：不再写 `tasks/<id>/models.json`，旧版本留下的文件不读也不改；每一轮从链首开始
- `reviewerModelFallbacks` 只在配了 `reviewerModel` 时生效；后者不设置时复核链**沿用 worker 链**（`reviewerChain` 回落 `taskChain`，src/models.ts:106-107；2026-11-30 核实更正——旧文本写"后端默认模型、不继承"，与现状相反）

**外部漂移容忍（`tolerate`）**
- 词表只有四种：`external_cell_change` / `new_column` / `deleted_row` / `extra_file`，写错直接报错
- 不含：删列、加行、改名 sheet、改文件内容、格式变化——这些仍按原规则判 fail
- 时间窗口是 **per-attempt**：返工一轮后，上一轮造成的损伤会被读成"本来就有"。真正的"写入窗口"没做
- 界限：只有声明的类别可以归因为外部变更；证据说明不了先后的**交付内容**按本任务的问题处理；被容忍的差异会记录（`review.json`、journal、`report`、`accept` 打印），但"容忍"本身是声明，不是模型的自证
- 定义（`criteria` / `tolerate` / `risk` / `human_check` 等）在执行期被改 → 本次验收作废并 `blocked`，包括 worker 自己改自己的 frontmatter

**验收的自生成产物（`artifactIgnore` / `TASKCTL_ACCEPTANCE_MODE`）**
- glob 方言是手写的最小集：`*`（不跨目录）、`**`（跨目录）、`?`（单字符）；没有 `[abc]` 字符类、没有 `!` 取反、大小写敏感、只认相对 workdir 的模式（绝对路径写进来会静默不命中任何东西）。引入新依赖前不打算扩
- digest 格式从 v1 升到 v2：目录行移到子项之后、纯忽略目录整体不注册（连带**空目录**也不再注册——建空目录不再算 drift；与 git 一样看不见空目录）。v1/v2 摘要不可比，但摘要只在单次验收内前后比，无存量影响
- taskctl 不验证命令在 check 模式下真的没写文件：写了又不在 `artifactIgnore` 里，按 drift 拦下（fail closed）。check 合规是命令作者的责任，文档只给了推荐写法
- 复核的改动清单只有 `git status --porcelain` + `git diff --stat`，各截断至 200 行；非 git 工作目录显式「不可用」。二进制产物的变更只有状态行没有内容视图；review.json 的 `evidence` 记的是注入原文（复盘用），不是全集

**产物卫生（`TASKCTL_LOG_DIR` / `--log` / 回合后清扫，2026-11-17）**
- 清扫只看**根目录、非递归、常规文件**：子目录里的杂物（哪怕同名命中 patterns）不扫；目录本身永不移动。要深扫先攒真实痛点再扩
- 未跟踪判定靠 `git status --porcelain -z --ignored=traditional`（`??`/`!!` 都算）。**非 git 工作目录整体惰化**（journal 记一次 `artifact-sweep-skipped`，之后静默）——宁可不清也不猜
- 缺省 patterns 含 `*.txt`：交付物本身就是根目录 `.txt`/`.log` 的任务必须写 `keep_at_root` 或收紧 patterns，否则交付物会被挪进 scratch（journal 有落点，可找回，但验收会先失败一轮）
- `keepAtRoot` **不进 `definitionDigest`**：worker 理论上可以改自己的豁免列表来保住杂物——被挪走的只是杂物本身（scratch 可找回），不改变"做完"的判据，所以没按定义漂移处理
- 清扫在 worker 回合后、验收前发生；落点 `tasks/<id>/scratch/` 在 digest 的排除路径内，不影响 drift 判定。复核的 `git status` 里 scratch 路径若未被仓库忽略会显示为新增未跟踪文件（本仓 `/tasks/*` 已忽略，无此问题）
- `taskctl gc`（清旧 run 日志、scratch、过期 reservation/lock）**有意未做**，另立任务

**blocked 与恢复**
- 不按记录的 PID 杀进程（PID 复用无法证明归属，ADR-0007）
- 执行停止未确认（`attempt.phase ≠ settled`）的任务，`retry` 一律拒绝；把 `uncertain` 合法转成 `settled` 的受控流程仍未做
- `reconcile` 只读，`retry` 只对 `blocked` + attempt 已 settled + 无活跃锁 + 无匹配预留的任务生效

**模型窗口与预留（2026-11-30 Gemini 二轮后判定为已知边界）**
- 结算启发式只看时间戳、不看模型此刻死活：本任务首次被拒后同链有别的任务成功过 ⇒ 判「问题在本任务自己」（worker.ts:347-349、README:380）。触发条件：同链另一任务在 T2 成功、模型在 T2 之后死掉、本任务 T4 拒绝且轮次已满——此时按本任务自身问题 blocked。`run.accepted` 是单进程内存（model-wait.ts:191-209），跨进程的旧接受对新进程不可见，恰是「钳制 `max(firstRefusedAt, runStartedAt)`」想加的效果——现行代码已等价实现，单进程内该局限同样发生，与跨进程无关
- 调度器对读不出边界的任务照常并发派发（scheduler.ts:184-187）：预留层**先读 git 再进注册表互斥锁**（workspace.ts:212），坏仓直接抛错、不写任何记录——两个坏仓任务各自报自己的 controller error，不会互相误伤；「被另一任务占用」需要 sibling 的预留成功，即只读 `rev-parse` 在毫秒间自愈，而真实失败模式（git 缺失 / unsafe repo / 损坏 config）都是稳定的。串行化未知边界只会无谓推迟**不同**坏仓的不相交任务
- 全量 retry 后 `stage: "review"` 的 model-wait 记录保留（reconcile.ts:184-187）：窗口是拒绝对刻 + 一个 `modelCooldownMs`（默认 60s），人工 retry 通常早已过窗；窗口内 retry 的表现是**可见等待并报最近窗口**（scheduler.ts:254-257），不是锁死。逃逸路径：改 **reviewer** 链即失效（该记录按 reviewer 链 prune，model-wait.ts:36-41）、任何接受的 worker 回合直接清记录（worker.ts:1628）、worker 阶段的新拒绝替换它。三重文档化：reconcile.ts:181-183 注释、README:565、一轮 F4 后半

## 5. 测试套件与真后端侧的已知偶发

`tests/worker-review.test.ts` 在 285 条里有 **1 次**失败，出现在 `git checkout` 重写 90 个文件之后那一轮（TSD 重新加密 + 杀毒扫描导致 IO 变慢），单跑必过，之后连跑 7 次全量复现不出。

判断：与之前修掉的 `scheduler` 竞态同类（时间断言撞上慢 IO），但**没有修**，因为无法稳定复现。如果再出现，把断言改成等事件而不是等时间。

- **`tests/lanes.test.ts` 的真浏览器用例（2026-11-28）**：满载全量里失败一次，`RenderUnavailableError: browser exited during startup (code 0)`，该文件单独跑 19/19、4.0 s；同一提交的下一次全量绿。判断：Chrome 在满载启动时自行退出，不是产品断言；未修（要修就是给浏览器启动加一次重试，属产品改动，需所有者决定）。
- **真后端 `model.list` 偶发空返回（2026-11-28）**：同一分钟内 `taskctl models` 先答「模型目录读不到（`opencode api model.list` answered no models）」、退出 1，再试即正常；预算护栏 fail-closed 因此拒绝、不启动会话，方向是对的。`scripts/smoke.ps1` 真跑前打印判定但**不拦路**，就是为这一次空返回留的余量。
- **已修掉的一次（同日）**：`tests/lifecycle-safety.test.ts` 的 T3 用裸写替换 `lock.json`，飞行中的心跳会把旧 owner 写回；已改成与 `claim` 一样在 `.mutation.lock` 内替换（`acbb7b9`），仍能杀死 `withOwnership` 的产品变异。
- **满载下的一次（2026-11-29）**：`npm test` 全量里 `model-rounds.test.ts`（"asks about the chain that refused…"，期望 `done` 得到 `skipped`）与 `watch.test.ts`（"does zero adapter calls while idle…"，两个 `Date.now()` 相等）同时失败；两个文件单独跑 67/67 通过，随后两次全量都绿。判断：满载时锁/心跳与计时断言撞车，与 §5 已知同类；未修，出现第三次再抬高时限或改成等事件。

## 6. 顺手可清的历史垃圾

- 本地 `refs/private/taskctl-before-publication-20261102-f3bbec6`：发布前的原始备份点，**故意不推**。它保存的是脱敏前的历史，删了就没了追溯退路
- 远程 tag `p1-review-loop`：上一轮的发布标记，指向 `04be731`，与当前 `main` 无关

## 7. EGM 落地之后：明确不做与遗留（2026-11-17）

调研与取舍的完整推理在 [review mechanisms 调研](research/2026-11-17-egm-review-mechanisms.md)。这里只留结论，避免两处口径不一致。

| 项 | 结论 | 触发条件 |
| --- | --- | --- |
| 结构化 severity（枚举 + 迁移历史 `review.json`） | **不做**。提示词软约束够用，准入仍是 pass/fail/unclear 三元；nit 误判由下一轮或人工放行兜底 | 出现"只有挑剔项却 fail、白花一轮"的实际案例 |
| 独立 `restated` 字段喂归因 | **不做**。判据是给定的（`acceptance` 命令 / `criteria`），不是让 reviewer 理解一份文档；`summary` 里先复述已拿到大部分收益 | `reject` 的 clarify 归因真正开始被使用时 |
| EGM 的"连续两轮 clean 才收敛" | **不做**，语义错配：taskctl 每轮审的是不同的产物状态，不是同一文档多次抽样 | 永久不做 |
| P3 透镜层（`verify:human` + `risk:high` 多 lens + 去重合成） | **暂不做**。要先有 disable-model-invocation 闸门，也要有真实返工数据支撑"何时值得多 lens" | 上面两个前提都成立 |
| 更细的收敛判决（churn、逼近速度、新问题落在刚修好的 scope） | **等数据**。现在只有"空转/逼近"二元 | 攒到足够的真实返工记录（`review_rounds > 0` 的任务样本） |

同一原则在 §0 的分类器上已经用过一次：先跑数据、再设计，不靠猜。

## 8. 2026-11-29 复核落地后留下的小瑕疵（三处，均未修）

2026-11-28 复核清单的代码项（P2–P18）落地时发现的三处显示/措辞面问题。都不改变派发、判定或持久化的事实，只是让操作者多看一眼或者看得不够准，所以先记下来，不单独为一个词改产品行为。

| 处 | 现象 | 为什么现在不改 | 什么时候值得做 |
| --- | --- | --- | --- |
| `status --stuck` 的推迟窗口（P11） | 推迟记录里写着写记录时的那条链；所有者改了链之后，`run`/`watch`/批量校验的下一次检查会删掉旧记录并立即重派，但 `status --stuck` 只是读记录，所以在下一次控制器跑起来之前，它还显示一个已经不成立的窗口（「冷却到 X 点」） | 清理只发生在控制器，`status` 被刻意做成纯读；要修就得让 `status` 也判链、也删记录，那就不是纯读了 | 出现「看着被卡住、其实已经可以跑」的实际困惑时；届时考虑让 `status` 只**标**记录过期而不删 |
| 停电报告里被护栏剔除的模型（P5） | `outageReport`/`renderOutageReport` 对没有拒绝记录的条目写 `not tried in the last round`；预算护栏剔除的模型也没有拒绝记录，于是它和「本轮没轮到」看起来一样 | 字面没错（它确实没被试），但要写清原因就得让停电报告读护栏的判定，把两个只读面接起来 | 操作者真的因为这一行去找错原因时；更小的改法是让 `budget-excluded` 那一行本身承担说明 |
| `model-fallback` 事件的 `from`（P6 之前就有） | 跳过冷却候选时，事件写成 `<被跳过的冷却模型> -> <实际派发模型>`，而实际交接是从拒绝它的那个模型开始的 | 事件已经完整记录了这次交接（目标模型、原因），`from` 只是溯源措辞；改它要动 `rotateModel` 的返回约定或在这里另算一次起点 | 有人拿事件流做模型质量统计、需要「谁失败→谁接手」的精确配对时 |
