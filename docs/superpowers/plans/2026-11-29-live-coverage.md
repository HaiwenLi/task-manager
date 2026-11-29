# Live 覆盖表：§18 P2–P18 的真实后端证据

写于 2026-11-29。目的只有一个：**把「已经在真实后端上跑过」和「只在 fake adapter 下跑过」分开**，避免下一次用「跑过 Live」概括全部。

- 现行设计：`docs/superpowers/specs/2026-11-25-model-trouble-and-operator-control-design.md`，§18 是本表的来源。
- 三个真实后端脚本：`scripts/smoke.ps1`、`scripts/live-phase2.ps1`、`scripts/live-stop.ps1`。
- **任何时候都不在没有所有者额度授权的情况下跑 `-Live`**；不加 `-Live` 时三个脚本只做准备工作并打印计划，不花额度。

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
| **P2** | `run` 在活着的 `watch` 锁旁拒绝启动，并说出持有者 | `tests/outage.test.ts`（live/stale watch lock） | ❌ | 🆓 起一个 `watch` 指向**空看板**（无 `open` 任务，不派发任何东西），再 `run` → 期望退出 1 且输出含持有者 |
| **P3** | 轮次锚定在持久记录上，重启接着数 | `tests/model-rounds.test.ts:211`、`:345` | ❌ | 🆓 若服务把不存在的模型 id 判成 provider 失败：用假模型 id 让链全拒 → 记录跨两次 `run` 累计；先做一次一次性探针确认分类 |
| **P4** | 回合在别处被接受、但不在本任务链上 → 保持推迟、run 继续 | `tests/model-rounds.test.ts:325` | ❌ | 💸 需要 B 任务在另一个模型上成功；或在 P3 的假模型场景里让第二个任务跑真模型 |
| **P5** | 有效派发链：被拒条目剔除并显示，绝不派发；精确授权在目录读不到时仍有效 | `tests/budget.test.ts`、`tests/budget-guard.test.ts` | 🟡 `smoke.ps1` 会打印判定并在被拒时退出 1 | 🆓 `taskctl models` 对「免费链首 + 付费链尾」打印一条放行、一条拒绝并退出 1；~~链首真的跑起来~~要派发，💰 |
| **P6** | 链走到哪一步只在 attempt 内存里，不再有 `models.json` | `tests/model-fallback.test.ts:328` 起 | ❌（没有断言） | 🆓 任何一次 Live 跑完，断言 `tasks/<id>/models.json` 不存在；挂到 `smoke.ps1` 末尾即可 |
| **P7** | 配额拒绝就是拒绝，没有配额分支 | `tests/model-chain.test.ts:151` | ❌ | 💸 需要一次真实的配额拒绝（会耗到额度耗尽），不建议主动制造 |
| **P8** | 护栏拒绝只有一份记录；watch 从记录时间冷却 | `tests/guard-refusals.test.ts`、`tests/budget-guard.test.ts:645` 起（watch 从记录冷却） | ❌ | 🆓 用未授权链让任务被拒（不启动会话）→ `watch` 在冷却期内不再取它（看 `run-*.log` 无 `claimed`） |
| **P9** | 只派发推迟的一轮不算 pass 进展 | `tests/outage.test.ts:162` | ❌ | 🆓 同 P3 的假模型场景：全程推迟的 `run` 不应因 pass 预算耗尽而退出 |
| **P10** | `run --batch` 因推迟停下 → 退出 4 | `tests/outage.test.ts:590` | ❌ | 🆓 给任务目录预写一条未来窗口的 `model-wait.json`，`run --batch <id>` → 期望 4 并打印下次时间 |
| **P11** | 改链清掉旧推迟窗口，立即重派 | `tests/batch.test.ts:126`、`tests/outage.test.ts:215` | ❌ | 🆓 预写旧链窗口，再用新链 `run` → 第一次就领取（不需要真的跑成功；配 P3 的假模型可全程零花费） |
| **P12** | `stop --now --task <id>` 只停那一个 attempt | `tests/stop-cli.test.ts:135`、`:157` | ❌ | 💸 需要那个任务真的在跑；可在 `live-stop.ps1` 里把现有 board 级 stop 扩一项 task 级 |
| **P13** | Windows 订阅 `SIGBREAK`（Ctrl-Break，149） | `tests/stop.test.ts:172`（`processSignalSource`） | ❌ | 🖐 需要控制台里真的按 Ctrl-Break（脚本无法合成），列为手工步骤 |
| **P14** | 渲染检查可取消，取消要确认进程树 | `tests/render-execution.test.ts`、`tests/lanes.test.ts` | ❌ | 💸 需要 Chrome + 一次真实回合；在 `live-stop.ps1` 里加一项渲染任务 |
| **P15** | 结论单通道：`rework.md` 只留状态行，理由不再进提示词 | `tests/rework.test.ts` | 🟡 `smoke.ps1` 跑过一次真复核并通过 | 🆓 给 `smoke.ps1` 加两条断言：`rework.md`（若有）不含判据原文；复核提示词不含 verdict 细节 |
| **P16** | 没有终端时只有 `complex` 能免签字；来源记 `terminal`/`flag`/`script` | `tests/lane-declared.test.ts`、`tests/cli-add.test.ts` | ❌（三个脚本都不调 `add`） | 🆓 脚本里 `taskctl add --quick`（不调模型）+ 无车道 → 期望被拒；`classification.json` 记 `script` |
| **P17** | `taskctl lanes` 已移除，例子只写日志 | `tests/lane-examples.test.ts:147`（`unknown command "lanes"`） | ❌ | 🆓 `taskctl lanes` → 未知命令，退出 2 |
| **P18** | split 子任务继承父车道，每个子任务记一条例子 | `tests/split-plan.test.ts`、`tests/split-flow.test.ts` | ❌ | 💸 需要 planner 会话（真模型）；或在 P16 的假模型场景下让 planner 失败并断言拒绝原因 |
| **P19** | 不在本轮 | — | — | 未建；不在本表范围 |

## 结论

- **完全没有任何真实后端证据**：P2、P3、P4、P6（无断言）、P7、P8、P9、P10、P11、P12、P13、P14、P16、P17、P18。
- **零花费就能补上**：P2、P6、P8、P10、P11、P16、P17，加上 P5 的判定面与 P15 的断言（后两项挂在已有花费的跑次上）。这些可以写进脚本，**跑之前仍要额度授权**。
- **必须花额度**：P4、P7、P12、P14、P18；P3/P9/P11 只有在「假模型 id 被判定为 provider 失败」成立时才是零花费——先做一次一次性探针再决定。
- **只能手工**：P13（真实 Ctrl-Break）。

## 建议的脚本改动（按性价比）

1. `smoke.ps1` 末尾：断言没有 `tasks/<id>/models.json`（P6）；断言 `rework.md` 与复核提示词没有判据原文（P15）。
2. `live-phase2.ps1` 新增一段「不派发」的检查组：空看板 `watch` + `run`（P2）、未授权链被拒后 `watch` 冷却（P8）、`taskctl models` 的放行/拒绝两行（P5）、`taskctl lanes` 退出 2（P17）、无终端 `add --quick` 被拒（P16）、预写窗口的 `run --batch` 退出 4（P10）、改链后立即领取（P11）。
3. `live-stop.ps1` 增加一处 task 级 stop（P12）与一处渲染任务的取消（P14）；P13 写成手工步骤清单。
4. 一次性探针：假模型 id 的失败分类（决定 P3/P9 能否零花费覆盖）。

写脚本前先确认一件事：上面第 2 组会真的调用 CLI、真的读看板，但**不派发成功回合**；第 3 组和探针会花额度。
