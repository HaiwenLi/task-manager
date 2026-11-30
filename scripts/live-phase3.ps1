# Phase 3 有界 Live 验证（设计 §18 P4、P18）：模型推迟的跨任务语义，与真实 planner 的 split 车道继承。
#
#   .\scripts\live-phase3.ps1            # 只准备两个临时项目并校验注册（不碰后端、不花额度）
#   .\scripts\live-phase3.ps1 -Live      # 真跑（会消耗模型额度：B 的 worker 回合 + 复核回合 + planner 会话，共 3 个回合）
#
# 退出码：0 全部断言通过；1 有断言失败；2 环境不满足（找不到 opencode、node、tsx）。
#
# 段划分：
#   P4（tests/model-rounds.test.ts:336 的真实后端版）：同一块看板上，a 的链上只有探针模型
#     （taskctl-probe/nonexistent-model-xyz：护栏放行、派发即被 provider 拒绝，不花额度），
#     b 用真实模型跑完。结算语义的关键在**时间**（worker.ts:1609、model-wait.ts:198）：
#     回合在**完成时**（exit 0）才记入 run.accepted，而结算只认"严格晚于 a 首次被拒"的接受
#     （servedAnywhere）。所以 b 的回合必须在 a 被拒之后才完成——光 parallel=2 不够：
#     runScheduler 按 workdir 的 resourceKey 串行化（busy.has(key) 就跳过），同 workdir 的
#     任务永远不会并发（2026-11-30 三跑实测：b 跑完了 a 才被领取，接受时间仍早于
#     firstRefusedAt → outage、exit 3）。所以两个任务给不同 workdir：a 秒拒（满轮，结算
#     等到没有在途 attempt 才进行），b 的回合几十秒后才完成、接受时间落在 a 首次被拒之后
#     → model-deferred：a 保持 open、retries 不动、model-wait.json 留存、日志写明
#     "served another task"，run 走完（exit 0）。
#   P18：手写一个 draft 的 complex 父任务 + spec.md，`split --apply` 起真实 planner 会话
#     拆出子任务并发布。断言：子任务继承父车道（complexity: complex，不由 planner 的
#     execution 选择决定）、每个落地子任务在 .taskctl/lanes.jsonl 记一条 lane=complex 的
#     例子、父任务被链上（split-applied.json + dependsOn + 整合一节）、每个子任务有 split.json。
#
# 收尾（finally）：结束仍在跑的 run / split 进程树；命令行带本项目标记的 node.exe 一律清掉。
param(
  [switch]$Live,
  [string]$OpencodeExe = "",
  [string]$Model = "zhipuai-coding-plan/glm-5.3-flash"
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot

if (-not $OpencodeExe) {
  $candidate = Join-Path $env:APPDATA "npm\node_modules\@opencode\cli\bin\opencode.exe"
  if (Test-Path $candidate) { $OpencodeExe = $candidate }
}
if (-not (Test-Path $OpencodeExe)) {
  [Console]::Error.WriteLine("找不到 opencode 可执行文件（.cmd shim 不能被 shell:false 启动）。用 -OpencodeExe 指定真实 exe。")
  exit 2
}

$root = Join-Path $env:TEMP ("taskctl-live-phase3-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$bin = Join-Path $root "bin"
New-Item -ItemType Directory -Force -Path $bin | Out-Null

$tsx = Join-Path $repo "node_modules\tsx\dist\cli.mjs"
$entry = Join-Path $repo "src\main.ts"
if (-not (Test-Path $tsx)) { [Console]::Error.WriteLine("缺少 tsx：先在仓库里 npm ci"); exit 2 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine("找不到 node。"); exit 2 }
Set-Content -Path (Join-Path $bin "taskctl.cmd") -Encoding ascii -Value "@echo off`r`nnode `"$tsx`" `"$entry`" %*`r`n"
$env:PATH = "$bin;$env:PATH"

$probeModel = "taskctl-probe/nonexistent-model-xyz"

function Read-TextFile([string]$Path) {
  # 空文件、不存在的文件、正被写入的日志都读成字符串（与 live-phase2.ps1 相同）。
  if (-not (Test-Path -PathType Leaf $Path)) { return "" }
  $text = $null
  try {
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $reader = New-Object System.IO.StreamReader($stream)
      $text = $reader.ReadToEnd()
      $reader.Close()
    } finally { $stream.Close() }
  } catch { return "" }
  if ($null -eq $text) { return "" }
  return $text
}

function Stop-ProcessTree([int]$RootProcessId) {
  # 整棵树，孙辈在前；列不出进程表时只停根。绝不抛出（与 live-stop.ps1 相同）。
  $ordered = New-Object System.Collections.Generic.List[int]
  try {
    $all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId)
    $byParent = @{}
    foreach ($row in $all) {
      $parentKey = [int]$row.ParentProcessId
      if (-not $byParent.ContainsKey($parentKey)) { $byParent[$parentKey] = New-Object System.Collections.Generic.List[int] }
      $byParent[$parentKey].Add([int]$row.ProcessId)
    }
    $queue = New-Object System.Collections.Generic.Queue[int]
    $queue.Enqueue($RootProcessId)
    while ($queue.Count -gt 0) {
      $current = $queue.Dequeue()
      $children = $byParent[$current]
      if ($null -eq $children) { continue }
      foreach ($child in $children) { $ordered.Add($child); $queue.Enqueue($child) }
    }
  } catch {
    $ordered.Clear()
    [Console]::Error.WriteLine("列出进程树失败，只结束根进程 $RootProcessId：$($_.Exception.Message)")
  }
  for ($i = $ordered.Count - 1; $i -ge 0; $i--) { Stop-Process -Id $ordered[$i] -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $RootProcessId -Force -ErrorAction SilentlyContinue
}

function Invoke-TaskctlAt([string]$Dir, [string]$Name, [string]$CliArgs, [int]$TimeoutMs = 0) {
  $safe = ($Name -replace '[^A-Za-z0-9._-]', '-')
  $outFile = Join-Path $Dir "$safe.out.log"
  $errFile = Join-Path $Dir "$safe.err.log"
  $process = Start-Process -FilePath "node" -ArgumentList "`"$tsx`" `"$entry`" $CliArgs" -WorkingDirectory $Dir -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  if ($TimeoutMs -gt 0) {
    if (-not $process.WaitForExit($TimeoutMs)) {
      Stop-ProcessTree $process.Id
      $null = $process.WaitForExit(10000)
      return [pscustomobject]@{ Code = -1; Out = (Read-TextFile $outFile); Err = ((Read-TextFile $errFile) + "`n[脚本等待 $TimeoutMs 毫秒后放弃]") }
    }
  } else {
    $process.WaitForExit()
  }
  return [pscustomobject]@{ Code = $process.ExitCode; Out = (Read-TextFile $outFile); Err = (Read-TextFile $errFile) }
}

function New-CheckProject([string]$Name, [hashtable]$Config) {
  $dir = Join-Path $root $Name
  $tasksDir = Join-Path $dir "tasks"
  $workDir = Join-Path $dir "work"
  New-Item -ItemType Directory -Force -Path $tasksDir, $workDir | Out-Null
  $full = @{
    tasksDir = "tasks"
    workdir = "work"
    opencodeBin = $OpencodeExe
    parallel = 1
    turnTimeoutMs = 180000
    acceptanceTimeoutMs = 60000
    retryLimit = 1
  }
  foreach ($key in $Config.Keys) { $full[$key] = $Config[$key] }
  $full | ConvertTo-Json | Set-Content (Join-Path $dir "taskctl.json") -Encoding utf8
  return [pscustomobject]@{ Root = $dir; Tasks = $tasksDir; Work = $workDir; Config = (Join-Path $dir "taskctl.json") }
}

function Write-BoardTask([string]$Path, [string]$Id, [string]$ModelRef, [string]$TaskWorkdir = "") {
  $file = "${Id}.txt"
  $lines = @(
    "---",
    "schema: taskctl/v1",
    "title: create $file",
    "status: open",
    "verify: mechanical",
    "model: $ModelRef"
  )
  if ($TaskWorkdir -ne "") { $lines += "workdir: $TaskWorkdir" }
  $lines += @(
    "acceptance: node -e `"process.exit(require('fs').readFileSync('$file','utf8').trim()==='$Id'?0:1)`"",
    "criteria:",
    "  - C1 $file exists and its trimmed content is $Id",
    "complexity: simple",
    "sessions: []",
    "retries: 0",
    "review_rounds: 0",
    "---",
    "在当前工作目录创建 $file，文件里只有一行：$Id。不要创建其它文件。完成后运行 taskctl done --task $Id 请求完成。"
  )
  Set-Content -Path $Path -Value $lines -Encoding utf8
}

$checks = New-Object System.Collections.Generic.List[object]
function Add-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  $checks.Add([pscustomobject]@{ Check = $Name; Result = $(if ($Ok) { "PASS" } else { "FAIL" }); Detail = $Detail })
}

# --- 项目一（P4）：b 排前（真模型），a 排后（探针，链上只有它）。配置不写顶层 model：
# 顶层 model 会追加进每个任务的链（taskChain），那样 a 在探针被拒后会落到真模型上跑通，
# 推迟就不发生了。两条链完全由任务文件自己的 model 字段决定。
$p4 = New-CheckProject "check-p4" @{
  parallel = 2
  modelRounds = 1
  modelCooldownMs = 60000
  allowedModels = @($probeModel, $Model)
}
Write-BoardTask (Join-Path $p4.Tasks "001-b.md") "001-b" $Model "work-b"
Write-BoardTask (Join-Path $p4.Tasks "002-a.md") "002-a" $probeModel "work-a"
# 不同 workdir 才会真并发（resourceKey 串行化，见头部注释）；目录先建好。
New-Item -ItemType Directory -Force -Path (Join-Path $p4.Work "work-b"), (Join-Path $p4.Work "work-a") | Out-Null

# --- 项目二（P18）：draft 的 complex 父任务 + spec.md，等真实 planner 来拆。
$p18 = New-CheckProject "check-p18" @{
  model = $Model
  allowedModels = @($Model)
}
$parentId = "001-bundle"
$parentFile = Join-Path $p18.Tasks "$parentId.md"
@(
  "---",
  "schema: taskctl/v1",
  "title: bundle 目录与两个文件",
  "status: draft",
  "verify: mechanical",
  "acceptance: node -e `"const fs=require('fs');process.exit(fs.readFileSync('bundle/one.txt','utf8').trim()==='one'&&fs.readFileSync('bundle/two.txt','utf8').trim()==='two'?0:1)`"",
  "criteria:",
  "  - C1 bundle/one.txt exists and its trimmed content is one",
  "  - C2 bundle/two.txt exists and its trimmed content is two",
  "complexity: complex",
  "execution: iterative",
  "risk: normal",
  "sessions: []",
  "retries: 0",
  "review_rounds: 0",
  "---",
  "在工作目录创建 bundle 目录，里面放两个文件：one.txt（内容为一行 one）和 two.txt（内容为一行 two）。"
) | Set-Content -Path $parentFile -Encoding utf8
New-Item -ItemType Directory -Force -Path (Join-Path $p18.Tasks $parentId) | Out-Null
@(
  "## 目标",
  "创建 bundle 目录与两个文件：one.txt（内容一行 one）、two.txt（内容一行 two）。",
  "",
  "## 验收标准",
  "- C1 bundle/one.txt exists and its trimmed content is one",
  "- C2 bundle/two.txt exists and its trimmed content is two"
) | Set-Content -Path (Join-Path $p18.Tasks "$parentId\spec.md") -Encoding utf8

Write-Host "临时项目：$root"
Write-Host "opencode：$OpencodeExe"
Write-Host "model：$Model（探针：$probeModel）"
Write-Host ""

# 注册守卫不耗模型额度，两种模式都跑。
$board4 = Invoke-TaskctlAt $p4.Root "status-p4" "status --tasks-dir tasks" 30000
$board18 = Invoke-TaskctlAt $p18.Root "status-p18" "status --tasks-dir tasks" 30000
Write-Host "P4 看板:"; Write-Host $board4.Out
Write-Host "P18 看板:"; Write-Host $board18.Out
$registered = ($board4.Code -eq 0 -and $board4.Out -match "(?m)^\s*001-b\s+open" -and $board4.Out -match "(?m)^\s*002-a\s+open" `
  -and $board18.Code -eq 0 -and $board18.Out -match "(?m)^\s*001-bundle\s+draft")
if (-not $registered) {
  [Console]::Error.WriteLine("看板注册不符合预期（见上），不继续。")
  exit 1
}

if (-not $Live) {
  Write-Host "未加 -Live：两个项目已备好（P4：001-b 真模型 / 002-a 探针；P18：001-bundle draft + spec.md），未碰后端。真跑："
  Write-Host "  pwsh -File scripts/live-phase3.ps1 -Live"
  exit 0
}

# --- P4：一个 run 之内，b 先被服务（链外模型）+ a 随后满轮被拒 → a 保持推迟，run 走完 ---
$p4Run = Invoke-TaskctlAt $p4.Root "p4-run" "run --config taskctl.json" 900000
$p4Text = ($p4Run.Out + "`n" + $p4Run.Err).Trim()

$boardAfter = Invoke-TaskctlAt $p4.Root "status-after" "status --tasks-dir tasks" 30000
$bDone = [bool](([string]$boardAfter.Out) -match "(?m)^\s*001-b\s+done\s")
$aOpen = [bool](([string]$boardAfter.Out) -match "(?m)^\s*002-a\s+open\s+0(\s|$)")

$waitPath = Join-Path $p4.Tasks "002-a\model-wait.json"
$wait = $null
if (Test-Path -PathType Leaf $waitPath) {
  try { $wait = (Read-TextFile $waitPath) | ConvertFrom-Json } catch { $wait = $null }
}
$waitOk = ($null -ne $wait) -and ([int]$wait.rounds -ge 1) -and (@($wait.refusals) | Where-Object { $_.model -eq $probeModel }).Count -ge 1

$journalA = Read-TextFile (Join-Path $p4.Tasks "002-a\journal.md")
# model-deferred（而不是 outage）的判词：后端活着——它刚在 a 的链之外服务了 b。
$deferredLine = $journalA -match "served another task" -or $p4Text -match "served another task"
$notOutage = $journalA -notmatch "model-outage" -and $p4Text -notmatch "model-outage"

Add-Check "P4-1 run finishes normally with deferred work left" ($p4Run.Code -eq 0) "exit $($p4Run.Code)"
Add-Check "P4-2 b is done on the real model" $bDone ($boardAfter.Out.Trim())
Add-Check "P4-3 a stays open with retries 0" $aOpen ($boardAfter.Out.Trim())
Add-Check "P4-4 a's model-wait.json persists, naming the probe model" $waitOk "rounds=$($wait.rounds) refusals=$(@($wait.refusals) | ForEach-Object { $_.model })"
Add-Check "P4-5 settled as model-deferred (served another task), not outage" ($deferredLine -and $notOutage) "journal: $($journalA.Trim())"

# --- P18：真实 planner 拆 draft 父任务并发布；子任务继承父车道，每个记一条例子 ---
$p18Run = Invoke-TaskctlAt $p18.Root "p18-split" "split --task $parentId --apply --config taskctl.json" 600000
$p18Text = ($p18Run.Out + "`n" + $p18Run.Err).Trim()
$applied = $p18Run.Code -eq 0 -and $p18Text -match "split applied"
Add-Check "P18-1 split --apply succeeds with a real planner" $applied "exit $($p18Run.Code); $(($p18Text -split "`r?`n" | Select-Object -Last 2) -join ' | ')"

$children = @()
if ($applied) {
  $children = @(Get-ChildItem $p18.Tasks -Filter "*.md" -File | Where-Object { $_.BaseName -ne $parentId })
}
$childChecksOk = $applied -and $children.Count -ge 2
$laneDetail = @()
foreach ($child in $children) {
  $raw = Read-TextFile $child.FullName
  $cid = $child.BaseName
  $isOpen = $raw -match "(?m)^status:\s*open\s*$"
  $isComplex = $raw -match "(?m)^complexity:\s*complex\s*$"
  $notQuick = $raw -notmatch "(?m)^quick:\s*true\s*$"
  $hasParent = $raw -match "(?m)^parent_id:\s*$([regex]::Escape($parentId))\s*$"
  $hasSplitJson = Test-Path -PathType Leaf (Join-Path $p18.Tasks "$cid\split.json")
  if (-not ($isOpen -and $isComplex -and $notQuick -and $hasParent -and $hasSplitJson)) { $childChecksOk = $false }
  $laneDetail += "$cid(open=$isOpen complex=$isComplex quick=$(-not $notQuick) parent=$hasParent split.json=$hasSplitJson)"
}
Add-Check "P18-2 children inherit the parent's lane (complex), open, linked to the parent" $childChecksOk ($laneDetail -join "; ")

$lanesPath = Join-Path $p18.Root ".taskctl\lanes.jsonl"
$lanesOk = $false
$lanesDetail = "lanes.jsonl 不存在"
if (Test-Path -PathType Leaf $lanesPath) {
  $lines = @((Read-TextFile $lanesPath) -split "`r?`n" | Where-Object { $_.Trim().Length -gt 0 })
  $entries = @($lines | ForEach-Object { try { $_ | ConvertFrom-Json } catch { $null } } | Where-Object { $null -ne $_ })
  $childIds = @($children | ForEach-Object { $_.BaseName })
  $matched = @($entries | Where-Object { $_.lane -eq "complex" -and $childIds -contains $_.id })
  $lanesOk = $applied -and $children.Count -ge 2 -and $matched.Count -eq $children.Count
  $lanesDetail = "children=$($children.Count) lanes.jsonl 行数=$($entries.Count) 命中=$($matched.Count)"
}
Add-Check "P18-3 one lane=complex example per landed child in lanes.jsonl" $lanesOk $lanesDetail

$appliedPath = Join-Path $p18.Tasks "$parentId\split-applied.json"
$parentRaw = Read-TextFile $parentFile
# dependsOn 的 YAML 写法是一行一个 - 项；逐个查比猜格式稳。
$depHits = 0
foreach ($child in $children) { if ($parentRaw -match "(?m)^\s+-\s*$([regex]::Escape($child.BaseName))\s*$") { $depHits++ } }
$parentLinked = (Test-Path -PathType Leaf $appliedPath) -and ($depHits -eq $children.Count) -and $children.Count -ge 2
Add-Check "P18-4 parent linked: split-applied.json + every child in dependsOn" $parentLinked "split-applied.json: $(Test-Path -PathType Leaf $appliedPath); dependsOn 命中 $depHits/$($children.Count)"

Write-Host ""
$checks | Format-Table -AutoSize -Wrap | Out-String -Width 200 | Write-Host
Write-Host "P4 run 输出尾部:"
Write-Host (($p4Text -split "`r?`n" | Select-Object -Last 12) -join "`n")
Write-Host "P18 split 输出尾部:"
Write-Host (($p18Text -split "`r?`n" | Select-Object -Last 12) -join "`n")

$failed = @($checks | Where-Object { $_.Result -eq "FAIL" }).Count
if ($failed -eq 0 -and $checks.Count -eq 9) {
  Write-Host "LIVE PHASE3 PASS ($($checks.Count) checks)"
  exit 0
}
Write-Host "LIVE PHASE3 FAIL：$failed 项断言失败"
if ($checks.Count -ne 9) { Write-Host "  只跑了 $($checks.Count) 项断言（应为 9 项）" }
exit 1
