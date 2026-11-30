# Live 覆盖表：§18 P2–P18 的真实后端证据

写于 2026-11-29。目的只有一个：**把「已经在真实后端上跑过」和「只在 fake adapter 下跑过」分开**，避免下一次用「跑过 Live」概括全部。

- 现行设计：`docs/superpowers/specs/2026-11-25-model-trouble-and-operator-control-design.md`，§18 是本表的来源。
- 三个真实后端脚本：`scripts/smoke.ps1`、`scripts/live-phase2.ps1`、`scripts/live-stop.ps1`。
- **任何时候都不在没有所有者额度授权的情况下跑 `-Live`**。不加 `-Live` 时：`smoke.ps1` / `live-stop.ps1` 只做准备工作并打印计划；`live-phase2.ps1` 还会跑零派发检查，其中 P10/P11 会对探针模型 `taskctl-probe/nonexistent-model-xyz` 调一次真实 `run --batch`（立刻 turn-failed，**不派发成功回合**）。

## 读法

| 记号 | 含义 |
|---|---|
| ✅ | 今天的 Live 脚本里有对应检查（脚本名 + 行号或检查名） |
| 🟡 | 只有一部分被覆盖，剩下的在「缺口」列 |
| ❌ | 完全没有真实后端证据 |
| 💸 | 要覆盖它必须真的派发一次模型回合（花额度） |
| 🆓 | 可以在不花额度的前提下覆盖（被拒、被挡、或只读判定） |

## 表

| 项 | 行为（设计 §18） | 离线回归 | 今天的 Live 证据 | 缺口与最便宜的补法 |
|---|---|---|---|---|
| **P2** | `run` 在活着的 `watch` 锁旁拒绝启动，并说出持有者 | `tests/outage.test.ts`（live/stale watch lock） | ✅ `live-phase2.ps1` 离线段（exit 1 + `live watch` + lock `worker`） | |
| **P3** | 轮次锚定在持久记录上，重启接着数 | `tests/model-rounds.test.ts:211`、`:345` | ✅ `live-phase2.ps1` 离线段（探针模型两次 `run --batch`，`model-wait.json` rounds 递增） | |
| **P4** | 回合在别处被接受、但不在本任务链上 → 保持推迟、run 继续 | `tests/model-rounds.test.ts:325` | ✅ `live-phase3.ps1 -Live`（2026-11-30，9/9）：parallel=2 + 不同 workdir 下两任务同时被领取；a（链上只有探针模型）秒拒满轮，b 在真模型上随后完成 → 结算 `model-deferred`（"glm-5.3-flash served another task, none on this task's chain"），a 保持 open retries 0、`model-wait.json` 留存，run exit 0 | 时序是断言的一部分：结算只认严格晚于 `firstRefusedAt` 的接受（`servedAnywhere`），且 runScheduler 按 workdir 的 `resourceKey` 串行化——真并发需要 `parallel>1` **和**不同 workdir，串行/同目录都只会得到 outage |
| **P5** | 有效派发链：被拒条目剔除并显示，绝不派发；精确授权在目录读不到时仍有效 | `tests/budget.test.ts`、`tests/budget-guard.test.ts` | ✅ `smoke.ps1` / `live-phase2.ps1` 离线段 `models` | |
| **P6** | 链走到哪一步只在 attempt 内存里，不再有 `models.json` | `tests/model-fallback.test.ts:328` 起 | ✅ `smoke.ps1 -Live` 实跑通过（2026-11-30，SMOKE PASS） | |
| **P7** | 配额拒绝就是拒绝，没有配额分支 | `tests/model-chain.test.ts:151` | ❌ | 💸 需要一次真实的配额拒绝（会耗到额度耗尽），不建议主动制造 |
| **P8** | 护栏拒绝只有一份记录；watch 从记录时间冷却 | `tests/guard-refusals.test.ts`、`tests/budget-guard.test.ts:645` 起（watch 从记录冷却） | ✅ `live-phase2.ps1` 离线段 | 🆓 未授权模型 `run` 写记录 → 短时 `watch` 无 `claimed` |
| **P9** | 只派发推迟的一轮不算 pass 进展 | `tests/outage.test.ts:162` | ✅ `live-phase2.ps1` 离线段（探针 `run` 写出 `model-deferred`，无 `stopped at the pass budget`，退出 0） | 强证据仍在单测（`maxPasses: 1` 下推迟轮不耗预算）；Live 断言的是真实 adapter 推迟后调度没有走到预算停句 |
| **P10** | `run --batch` 因推迟停下 → 退出 4 | `tests/outage.test.ts:590` | ✅ `live-phase2.ps1` 离线段（探针模型 `taskctl-probe/nonexistent-model-xyz` 触发 deferral，非预写窗口） | 🆓 预写 `model-wait.json` **不会**得到退出 4（批次校验先退出 1）；真证据要靠执行中写入 deferral |
| **P11** | 改链清掉旧推迟窗口，立即重派 | `tests/batch.test.ts:126`、`tests/outage.test.ts:215` | ✅ `live-phase2.ps1` 离线段（探针模型 + 旧链 `model-wait`，断言 `claimed`） | |
| **P12** | `stop --now --task <id>` 只停那一个 attempt | `tests/stop-cli.test.ts:135`、`:157` | ✅ `live-stop.ps1 -Live` 行 12a–12f 实跑通过（2026-11-30，28/28）：task 级 stop 切断 b 的验收门，attempt 结算 stopped by operator、b 回 open retries 0、watch 仍活、task 级请求文件被清、优雅停收尾 | |
| **P13** | Windows 订阅 `SIGBREAK`（Ctrl-Break，149） | `tests/stop.test.ts:172`（`processSignalSource`） | ✅ `live-ctrl-break.ps1`（2026-11-30）：A 段免费（空闲看板 Ctrl-Break→149、信号写下 `stop.requested`+`stop-now.requested` 两个持久请求、Ctrl-C 对照 130），`-Live` B 段实跑通过（8/8：回合中 Ctrl-Break→149、取消被确认、attempt 结算 stopped by operator、任务回 open retries 0、无残留进程） | 投递手法：`GenerateConsoleCtrlEvent` 进 watch 自己的控制台进程组（与 conhost 投递真人按键同一机制）；**watch 必须绕开 tsx 包装进程直跑**（见下节），否则跟踪到的是没有 SIGBREAK 监听器的包装进程 |
| **P14** | 渲染检查可取消，取消要确认进程树 | `tests/render-execution.test.ts`、`tests/lanes.test.ts` | ✅ `live-stop.ps1 -Live` 行 17–21 实跑通过（2026-11-30，28/28）：挂起服务器让 window load 永不触发，stop 落在渲染中途 → `stopped render check; cancellation confirmed`、r 回 open、无 `render.json`/截图、浏览器进程树清零。注：首跑曾撞上 11-28 残留的渲染僵尸浏览器导致 stop 误落在回合开始后 0.3s（取消诚实报无法确认）；行 17/21 已加基线 PID 排除 | |
| **P15** | 结论单通道：`rework.md` 只留状态行，理由不再进提示词 | `tests/rework.test.ts` | ✅ `smoke.ps1 -Live` 实跑通过（2026-11-30，SMOKE PASS）：判据不泄漏进提示词 | |
| **P16** | 没有终端时只有 `complex` 能免签字；来源记 `terminal`/`flag`/`script` | `tests/lane-declared.test.ts`、`tests/cli-add.test.ts` | ✅ `live-phase2.ps1` 离线段（`--quick` 被拒且无 `classification.json`；`askLane` 注入记 `source=script`） | `--quick` 拒写路径不落盘；`script` 只在注入 seam 上可观测 |
| **P17** | `taskctl lanes` 已移除，例子只写日志 | `tests/lane-examples.test.ts:147`（`unknown command "lanes"`） | ✅ `live-phase2.ps1` 离线段 | 
| **P18** | split 子任务继承父车道，每个子任务记一条例子 | `tests/split-plan.test.ts`、`tests/split-flow.test.ts` | ✅ `live-phase3.ps1 -Live`（2026-11-30，两次实跑均 4/4）：真实 planner 会话拆 `001-bundle`（draft/complex）为 2 个子任务；子任务 `complexity: complex` 继承父车道（不由 planner 的 `execution` 决定）、`open`、带 `parent_id` 与 `split.json`；`.taskctl/lanes.jsonl` 每个落地子任务一条 `lane=complex`；父任务 `split-applied.json` + `depends_on` 链上全部子任务 | |
| **P19** | 不在本轮 | — | — | 未建；不在本表范围 |

## 结论

- **仍缺真实后端证据**：P7（真实配额拒绝；不建议主动制造）。
- **脚本已补（离线段）**：P2、P3、P5、P8、P9、P10、P11、P16、P17。
- **已实跑 ✅**：P6、P15（`smoke.ps1 -Live`，2026-11-30 SMOKE PASS）；P12、P14（`live-stop.ps1 -Live` 行 12a–12f / 17–21，共 28 项断言，2026-11-30 全绿）；P13（`live-ctrl-break.ps1 -Live` 8/8，2026-11-30；手法与 tsx 陷阱见下节）；P4、P18（`live-phase3.ps1 -Live` 9/9，2026-11-30）。
- **必须花额度**：P7（其余曾经 💸 的项都已覆盖）。

## P13 已脚本化（2026-11-30）：投递手法与 tsx 包装进程陷阱

依据：`processSignalSource` 在 Windows 订阅 `SIGINT`/`SIGTERM`/`SIGBREAK`（src/stop.ts:124）；信号立即算一次中断，并写下与 `stop --now` 相同的两个持久请求文件（src/cli.ts:211 D2；注意 stop.ts:141 注释里的「信号不写文件」说的是 `createStopNow` 层，CLI 层会写——本节旧版据此写错了）；`SIGBREAK` 的退出码是 **149**，被中断 attempt 无法确认时 **1** 优先（src/cli.ts:270-271）。

**投递手法**（`scripts/live-ctrl-break.ps1`）：`GenerateConsoleCtrlEvent` 按进程组号投递到 watch 自己的控制台（`CREATE_NEW_CONSOLE` 使 watch 的 pid 就是组号）——与 conhost 投递真人 Ctrl-Break 是同一条机制（2026-11-27 实测用的就是它），不是信号模拟。两个前提同为 11-27 的结论：投递方在 spawn 前清掉继承的「忽略 Ctrl-C」属性；worker 的 agent CLI 由适配器绝缘，事件只到达控制器。最小探针（裸 node + `process.on('SIGBREAK')`）验证：监听器在时 CTRL_BREAK_EVENT 不终止进程，退出码可由 JS 控制。

**tsx 包装进程陷阱**（2026-11-30 实测，踩过）：`node tsx/dist/cli.mjs …` 会再生一个子 node（`--require preflight.cjs --import loader.mjs`），事件按组投递时父子都收到——子进程（taskctl 真身）有 SIGBREAK 监听、打印了接收行，但**包装进程没有监听器**，被 Windows 当场终止（退出码 `0xC000013A`，即 -1073741510）；真身的优雅收尾随包装进程的死一起中断（请求文件没写出、watch.lock 残留）。SIGINT 不受此影响：包装进程转发 Ctrl-C（11-27 的 Ctrl-C 实测退出码 130 正常），唯独漏了 SIGBREAK。解法：用子进程自己的参数直跑（`node --require …/preflight.cjs --import …/loader.mjs src/main.ts`），脚本里 `$watchNodeArgs` 就是这么来的。手工在控制台按 Ctrl-Break 时若控制器是经 tsx 包装起的（开发模式），会撞上同一个坑；生产入口 `dist/main.js` 是单进程，无此问题。

通过证据：A 段（空闲看板，免费）3/3——Ctrl-Break→149、两个请求文件落盘、Ctrl-C→130；B 段（`-Live`，1 个真实回合）8/8——回合中 Ctrl-Break→149、`cancellation confirmed`、attempt 结算 `stopped by operator`、任务回 open retries 0、无残留进程。

## 建议的脚本改动（按性价比）

1. ~~`smoke.ps1` 末尾 P6/P15~~ **已落地**（2026-11-29，仅在 `-Live` 成功跑后断言）。
2. ~~`live-phase2.ps1` 零派发段~~ **已落地**（2026-11-29）：不加 `-Live` 即跑；P10 用探针模型 deferral，不用预写窗口。
3. ~~`live-stop.ps1` 增加一处 task 级 stop（P12）与一处渲染任务的取消（P14）~~ **已落地**（2026-11-29）：行 12a–12f（P12，复用 b 的验收门等待）与行 17–21（P14，挂起服务器让渲染永不完成），`-Live` 断言从 17 项增到 28 项；P13 写成手工步骤清单。
4. ~~一次性探针扩到 P3/P9~~ **已落地**（2026-11-29）：P3 跨两次 `run` 累加 rounds；P9 全程推迟的 `run` 不以 pass 预算退出。

第 2 组（含 P10/P11 探针）会真的调用 CLI、真的读看板，探针会碰到真实 adapter，但**不派发成功回合**；第 3 组（`live-stop.ps1 -Live`）会花额度。
