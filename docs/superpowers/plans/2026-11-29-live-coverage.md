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
| **P4** | 回合在别处被接受、但不在本任务链上 → 保持推迟、run 继续 | `tests/model-rounds.test.ts:325` | ❌ | 💸 需要 B 任务在另一个模型上成功；或在 P3 的假模型场景里让第二个任务跑真模型 |
| **P5** | 有效派发链：被拒条目剔除并显示，绝不派发；精确授权在目录读不到时仍有效 | `tests/budget.test.ts`、`tests/budget-guard.test.ts` | ✅ `smoke.ps1` / `live-phase2.ps1` 离线段 `models` | |
| **P6** | 链走到哪一步只在 attempt 内存里，不再有 `models.json` | `tests/model-fallback.test.ts:328` 起 | ✅ `smoke.ps1 -Live` 实跑通过（2026-11-30，SMOKE PASS） | |
| **P7** | 配额拒绝就是拒绝，没有配额分支 | `tests/model-chain.test.ts:151` | ❌ | 💸 需要一次真实的配额拒绝（会耗到额度耗尽），不建议主动制造 |
| **P8** | 护栏拒绝只有一份记录；watch 从记录时间冷却 | `tests/guard-refusals.test.ts`、`tests/budget-guard.test.ts:645` 起（watch 从记录冷却） | ✅ `live-phase2.ps1` 离线段 | 🆓 未授权模型 `run` 写记录 → 短时 `watch` 无 `claimed` |
| **P9** | 只派发推迟的一轮不算 pass 进展 | `tests/outage.test.ts:162` | ✅ `live-phase2.ps1` 离线段（探针 `run` 写出 `model-deferred`，无 `stopped at the pass budget`，退出 0） | 强证据仍在单测（`maxPasses: 1` 下推迟轮不耗预算）；Live 断言的是真实 adapter 推迟后调度没有走到预算停句 |
| **P10** | `run --batch` 因推迟停下 → 退出 4 | `tests/outage.test.ts:590` | ✅ `live-phase2.ps1` 离线段（探针模型 `taskctl-probe/nonexistent-model-xyz` 触发 deferral，非预写窗口） | 🆓 预写 `model-wait.json` **不会**得到退出 4（批次校验先退出 1）；真证据要靠执行中写入 deferral |
| **P11** | 改链清掉旧推迟窗口，立即重派 | `tests/batch.test.ts:126`、`tests/outage.test.ts:215` | ✅ `live-phase2.ps1` 离线段（探针模型 + 旧链 `model-wait`，断言 `claimed`） | |
| **P12** | `stop --now --task <id>` 只停那一个 attempt | `tests/stop-cli.test.ts:135`、`:157` | ✅ `live-stop.ps1 -Live` 行 12a–12f 实跑通过（2026-11-30，28/28）：task 级 stop 切断 b 的验收门，attempt 结算 stopped by operator、b 回 open retries 0、watch 仍活、task 级请求文件被清、优雅停收尾 | |
| **P13** | Windows 订阅 `SIGBREAK`（Ctrl-Break，149） | `tests/stop.test.ts:172`（`processSignalSource`） | ❌ | 🖐 需要控制台里真的按 Ctrl-Break（脚本无法合成）；手工步骤清单已写好（见下节），待有空按一次 |
| **P14** | 渲染检查可取消，取消要确认进程树 | `tests/render-execution.test.ts`、`tests/lanes.test.ts` | ✅ `live-stop.ps1 -Live` 行 17–21 实跑通过（2026-11-30，28/28）：挂起服务器让 window load 永不触发，stop 落在渲染中途 → `stopped render check; cancellation confirmed`、r 回 open、无 `render.json`/截图、浏览器进程树清零。注：首跑曾撞上 11-28 残留的渲染僵尸浏览器导致 stop 误落在回合开始后 0.3s（取消诚实报无法确认）；行 17/21 已加基线 PID 排除 | |
| **P15** | 结论单通道：`rework.md` 只留状态行，理由不再进提示词 | `tests/rework.test.ts` | ✅ `smoke.ps1 -Live` 实跑通过（2026-11-30，SMOKE PASS）：判据不泄漏进提示词 | |
| **P16** | 没有终端时只有 `complex` 能免签字；来源记 `terminal`/`flag`/`script` | `tests/lane-declared.test.ts`、`tests/cli-add.test.ts` | ✅ `live-phase2.ps1` 离线段（`--quick` 被拒且无 `classification.json`；`askLane` 注入记 `source=script`） | `--quick` 拒写路径不落盘；`script` 只在注入 seam 上可观测 |
| **P17** | `taskctl lanes` 已移除，例子只写日志 | `tests/lane-examples.test.ts:147`（`unknown command "lanes"`） | ✅ `live-phase2.ps1` 离线段 | 
| **P18** | split 子任务继承父车道，每个子任务记一条例子 | `tests/split-plan.test.ts`、`tests/split-flow.test.ts` | ❌ | 💸 需要 planner 会话（真模型）；或在 P16 的假模型场景下让 planner 失败并断言拒绝原因 |
| **P19** | 不在本轮 | — | — | 未建；不在本表范围 |

## 结论

- **仍缺真实后端证据**：P4、P7、P13、P18。
- **脚本已补（离线段）**：P2、P3、P5、P8、P9、P10、P11、P16、P17。
- **已实跑 ✅**：P6、P15（`smoke.ps1 -Live`，2026-11-30 SMOKE PASS）；P12、P14（`live-stop.ps1 -Live` 行 12a–12f / 17–21，共 28 项断言，2026-11-30 全绿）。
- **必须花额度**：P4、P7、P18（P12/P14 已覆盖）。P3/P9/P11 已用探针模型在离线段覆盖。
- **只能手工**：P13（真实 Ctrl-Break），步骤见下节。

## P13 手工步骤（真实 Ctrl-Break，脚本无法合成）

依据：`processSignalSource` 在 Windows 订阅 `SIGINT`/`SIGTERM`/`SIGBREAK`（src/stop.ts:124）；信号立即算一次中断且**不写任何请求文件**（stop.ts:141）；`SIGBREAK` 的退出码是 **149**，被中断 attempt 无法确认时 **1** 优先（src/cli.ts:270-271）。

前置：一个**独立控制台窗口**（conhost / Windows Terminal；IDE 内嵌终端可能吃掉 Ctrl-Break）+ 一个临时项目（准备段与 `live-stop.ps1` 相同：`taskctl.json`、`tasks/`、`work/`）。

**A. 空闲看板（🆓 不花额度）**
1. 板上没有 open 任务（全部 done 或空板），`taskctl watch --config taskctl.json` 空转。
2. 按 Ctrl-Break。
3. 预期：watch 退出；`echo $LASTEXITCODE` = **149**；`.taskctl\` 下**没有** `stop-now.requested`（信号不留文件）；输出没有 `need reconciliation`。

**B. 回合进行中（💸 一个真实回合）**
1. 放一个长跑任务（同 live-stop 的 a：让模型执行 `node -e "setTimeout(()=>{},30000)"`），起 watch。
2. 等回合在跑（`attempt.json` 出现 `phase=active, operation=agent turn`，或看到那个 node.exe）。
3. 在 watch 的控制台按 Ctrl-Break。
4. 预期与 `stop --now` 完全一致：attempt 结算 `stopped by operator`（无法确认则 `uncertain`→blocked→退出 1）；watch 退出 **149**；任务回 open retries 0；无残留进程。
5. 对照：同场景按 Ctrl-C（SIGINT）应得退出 **130**。

通过标准：A 的 3 与 B 的 4 全部符合预期。任何一条不符，按 bug 报（CONTRIBUTING §5）。

## 建议的脚本改动（按性价比）

1. ~~`smoke.ps1` 末尾 P6/P15~~ **已落地**（2026-11-29，仅在 `-Live` 成功跑后断言）。
2. ~~`live-phase2.ps1` 零派发段~~ **已落地**（2026-11-29）：不加 `-Live` 即跑；P10 用探针模型 deferral，不用预写窗口。
3. ~~`live-stop.ps1` 增加一处 task 级 stop（P12）与一处渲染任务的取消（P14）~~ **已落地**（2026-11-29）：行 12a–12f（P12，复用 b 的验收门等待）与行 17–21（P14，挂起服务器让渲染永不完成），`-Live` 断言从 17 项增到 28 项；P13 写成手工步骤清单。
4. ~~一次性探针扩到 P3/P9~~ **已落地**（2026-11-29）：P3 跨两次 `run` 累加 rounds；P9 全程推迟的 `run` 不以 pass 预算退出。

第 2 组（含 P10/P11 探针）会真的调用 CLI、真的读看板，探针会碰到真实 adapter，但**不派发成功回合**；第 3 组（`live-stop.ps1 -Live`）会花额度。
