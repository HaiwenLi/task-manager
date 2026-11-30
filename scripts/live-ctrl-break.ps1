# Ctrl-Break / Ctrl-C 的排练脚本（设计 §18 P13）：Windows 订阅 SIGBREAK（退出 149），Ctrl-C 对照 130。
#
#   .\scripts\live-ctrl-break.ps1            # 只跑 A 段（空闲看板，不碰后端、不花额度）：Ctrl-Break → 149，Ctrl-C → 130
#   .\scripts\live-ctrl-break.ps1 -Live      # 追加 B 段：回合进行中按 Ctrl-Break（1 个真实 worker 回合）
#
# 退出码：0 全部断言通过；1 有断言失败；2 环境不满足（找不到 opencode、node、tsx）。
#
# 手法：信号经控制台 API（GenerateConsoleCtrlEvent）投递到被控进程自己的控制台进程组——
# 与 conhost 投递真人按键是同一条机制（2026-11-27 的 Ctrl-C 实测用的就是它），不是信号模拟。
# 两个前提（同为 11-27 实测的结论）：
#   1. 被控进程要有自己的控制台：watch 以 CREATE_NEW_CONSOLE 启动（一个最小化窗口），
#      它是自己进程组的组长，事件按组号精确投递；worker 的 agent CLI 由适配器绝缘启动
#      （controllerAdapter insulated），不在该组里，事件只到达控制器，由控制器自己取消回合。
#   2. 本会话进程树继承的「忽略 Ctrl-C」属性必须先清掉再 spawn，否则按键根本到不了被控进程。
#
# 断言的行为事实（代码依据）：信号立即算一次中断（src/stop.ts:141）；CLI 收到信号后写下与
# stop --now 相同的两个持久请求文件（src/cli.ts:211 D2）；SIGBREAK 的退出码是 149、SIGINT 是
# 130，无法确认的被中断 attempt 以 1 优先（src/cli.ts:270-271）。
#
# 收尾（finally）：仍在跑的 watch 先收到 stop 请求文件，60 秒不退出再发 stop --now，
# 最后手段是结束它的进程树；命令行带本项目等待标记的 node.exe 一律清掉。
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
$opencodeName = Split-Path -Leaf $OpencodeExe

$root = Join-Path $env:TEMP ("taskctl-live-ctrlbreak-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$bin = Join-Path $root "bin"
$tasks = Join-Path $root "tasks"
$workdir = Join-Path $root "work"
New-Item -ItemType Directory -Force -Path $tasks, $workdir, $bin | Out-Null

$tsx = Join-Path $repo "node_modules\tsx\dist\cli.mjs"
$entry = Join-Path $repo "src\main.ts"
if (-not (Test-Path $tsx)) { [Console]::Error.WriteLine("缺少 tsx：先在仓库里 npm ci"); exit 2 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine("找不到 node。"); exit 2 }
Set-Content -Path (Join-Path $bin "taskctl.cmd") -Encoding ascii -Value "@echo off`r`nnode `"$tsx`" `"$entry`" %*`r`n"

# watch 必须绕开 tsx 的包装进程（2026-11-30 实测）：`node tsx/dist/cli.mjs` 会再生一个
# 子 node（--require preflight.cjs --import loader.mjs），包装进程没有 SIGBREAK 监听，
# Ctrl-Break 按组投递时它当场被 Windows 终止（0xC000013A），有监听器的真身随之死在
# 写完两个停止请求文件之前（请求文件缺席、watch.lock 残留都是它）。包装进程对 SIGINT
# 有转发（11-27 的 Ctrl-C 因此正常到 130），只有 SIGBREAK 被漏掉。用子进程自己的启动
# 参数直跑真身，被跟踪的进程就是装了 SIGBREAK 监听器的那个。
$tsxPreflight = Join-Path $repo "node_modules\tsx\dist\preflight.cjs"
$tsxLoader = "file:///" + ($repo -replace "\\", "/") + "/node_modules/tsx/dist/loader.mjs"
$watchNodeArgs = "--require `"$tsxPreflight`" --import `"$tsxLoader`" `"$entry`""

$turnBoundMs = 300000
@{
  tasksDir = "tasks"
  workdir = "work"
  opencodeBin = $OpencodeExe
  model = $Model
  parallel = 1
  turnTimeoutMs = $turnBoundMs
  acceptanceTimeoutMs = 180000
  retryLimit = 1
  allowedModels = @($Model)
} | ConvertTo-Json | Set-Content (Join-Path $root "taskctl.json") -Encoding utf8

# A 段的看板只有一条 done 任务：没有 open 任务可领，watch 空转，整个 A 段零派发。
Set-Content -Path (Join-Path $tasks "d.md") -Encoding utf8 -Value @(
  "---",
  "schema: taskctl/v1",
  "title: already done",
  "status: done",
  "verify: mechanical",
  "complexity: simple",
  "sessions: []",
  "retries: 0",
  "review_rounds: 0",
  "---",
  "nothing to do"
)

$env:PATH = "$bin;$env:PATH"

function Read-TextFile([string]$Path) {
  # 与 live-stop.ps1 相同：空文件、不存在的文件、正被写入的日志都读成字符串。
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
  # 与 live-stop.ps1 相同：整棵树，孙辈在前；列不出进程表时只停根。绝不抛出。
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

function Invoke-Taskctl([string]$Name, [string]$CliArgs, [int]$TimeoutMs = 0) {
  $outFile = Join-Path $root "$Name.out.log"
  $errFile = Join-Path $root "$Name.err.log"
  $process = Start-Process -FilePath "node" -ArgumentList "`"$tsx`" `"$entry`" $CliArgs" -WorkingDirectory $root -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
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

# 控制台控制事件 P/Invoke。AttachConsole 要求调用方未附着控制台，所以先 FreeConsole；
# 事件按进程组号投递（CREATE_NEW_CONSOLE 让 watch 的 pid 就是它的组号），不到达无关进程。
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class ConsoleCtrl {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool add);
}
"@

# 清掉从本 shell 继承的「忽略 Ctrl-C」属性（2026-11-27 实测：不清就连普通按键都到不了
# 被控进程）。在 spawn 之前清，子进程才继承到「不忽略」。没有控制台时该调用无害。
[void][ConsoleCtrl]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $false)

# 投递一个控制台控制事件；返回 $null 表示已投递，否则返回失败原因。
function Send-ConsoleCtrl([int]$ProcessId, [uint32]$Event, [string]$Label) {
  [void][ConsoleCtrl]::FreeConsole()
  # 新控制台的创建可能略晚于进程启动：附着重试几秒。
  $attached = $false
  $deadline = (Get-Date).AddSeconds(10)
  while (-not $attached -and (Get-Date) -lt $deadline) {
    $attached = [ConsoleCtrl]::AttachConsole([uint32]$ProcessId)
    if (-not $attached) { Start-Sleep -Milliseconds 300 }
  }
  if (-not $attached) { return "AttachConsole($ProcessId) 失败（lastError $([System.Runtime.InteropServices.Marshal]::GetLastWin32Error())）" }
  # 防御：事件若意外派发到本进程所在组，本进程也不被它带走。
  [void][ConsoleCtrl]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $true)
  $sent = [ConsoleCtrl]::GenerateConsoleCtrlEvent($Event, [uint32]$ProcessId)
  $lastError = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
  [void][ConsoleCtrl]::FreeConsole()
  [void][ConsoleCtrl]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $false)
  if (-not $sent) { return "GenerateConsoleCtrlEvent($Label) 失败（lastError $lastError）" }
  return $null
}

# 起一个自有控制台（最小化窗口）里的 watch；句柄拿不到时结束整棵树再抛出，不留没人管的 watch。
# 用 $watchNodeArgs（直跑真身）而不是 tsx 包装——原因见上面 $watchNodeArgs 的注释。
function Start-ConsoleWatch([string]$Name, [string]$ExtraArgs) {
  $outFile = Join-Path $root "$Name.out.log"
  $errFile = Join-Path $root "$Name.err.log"
  $process = Start-Process -FilePath "node" -ArgumentList "$watchNodeArgs watch --config taskctl.json $ExtraArgs" -WorkingDirectory $root -WindowStyle Minimized -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  try { $null = $process.Handle }
  catch {
    Stop-ProcessTree $process.Id
    throw
  }
  return [pscustomobject]@{ Name = $Name; Process = $process; Out = $outFile; Err = $errFile }
}

# 有界等待：条件为真立刻返回；到点返回 $false。
function Wait-Until([int]$TimeoutSeconds, [scriptblock]$Condition, [int]$IntervalMs = 500) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    if (& $Condition) { return $true }
    if ((Get-Date) -ge $deadline) { return $false }
    Start-Sleep -Milliseconds $IntervalMs
  }
}

function Get-Processes([string]$Name) {
  return @(Get-CimInstance Win32_Process -Filter "Name='$Name'" | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
}
function Find-Processes([string]$Name, [string]$Text) {
  return @(Get-Processes $Name | Where-Object { $null -ne $_.CommandLine -and $_.CommandLine.Contains($Text) })
}

function Read-Json([string]$Path) {
  $text = Read-TextFile $Path
  if ($text.Trim().Length -eq 0) { return $null }
  try { return $text | ConvertFrom-Json } catch { return $null }
}

Write-Host "临时项目：$root"
Write-Host "opencode：$OpencodeExe"
Write-Host "model：$Model"
Write-Host ""

# 注册守卫不耗模型额度，两种模式都跑。
$board = Invoke-Taskctl "status" "status --tasks-dir tasks" 30000
Write-Host $board.Out
if ($board.Code -ne 0) {
  Write-Error "status 没有正常结束（exit $($board.Code)），看板内容不可信：$($board.Err.Trim())"
  exit 1
}

$stopFile = Join-Path $root ".taskctl\stop.requested"
$nowFile = Join-Path $root ".taskctl\stop-now.requested"
$watchLock = Join-Path $root ".taskctl\watch.lock"

$checks = New-Object System.Collections.Generic.List[object]
function Add-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  $checks.Add([pscustomobject]@{ Check = $Name; Result = $(if ($Ok) { "PASS" } else { "FAIL" }); Detail = $Detail })
}

$watches = New-Object System.Collections.Generic.List[object]
$currentWatch = $null
$aborted = ""
try {
  # --- A 段（空闲看板，零派发，不花额度） ---
  # 行 A1：watch 空转时按 Ctrl-Break → 退出 149。
  $currentWatch = Start-ConsoleWatch "watch-idle-break" ""
  $watches.Add($currentWatch)
  $lockReady = Wait-Until 60 { Test-Path -PathType Leaf $watchLock } 500
  if (-not $lockReady) {
    $procState = "HasExited=$($currentWatch.Process.HasExited)"
    if ($currentWatch.Process.HasExited) { $procState += " ExitCode=$($currentWatch.Process.ExitCode)" }
    Add-Check "row A1: Ctrl-Break exits 149 on an idle board" $false "60 秒内 watch 锁没有出现（$procState；stderr：$((Read-TextFile $currentWatch.Err).Trim())；stdout：$((Read-TextFile $currentWatch.Out).Trim())）"
    throw "watch 没有起来（$procState）；无法投递 Ctrl-Break。"
  }
  # 锁出现说明启动已越过信号订阅（createControllerStop 在领取锁之前建好）；再留一点余量。
  Start-Sleep -Seconds 3
  $sendError = Send-ConsoleCtrl $currentWatch.Process.Id 1 "CTRL_BREAK_EVENT"
  if ($null -ne $sendError) {
    Add-Check "row A1: Ctrl-Break exits 149 on an idle board" $false $sendError
    throw $sendError
  }
  $exitA1 = $null
  if ($currentWatch.Process.WaitForExit(90000)) { $exitA1 = $currentWatch.Process.ExitCode }
  Add-Check "row A1: Ctrl-Break exits 149 on an idle board" ($exitA1 -eq 149) "exit $exitA1"
  $currentWatch = $null
  if ($null -eq $exitA1) { throw "Ctrl-Break 之后 90 秒内 watch 没有退出。" }

  # 行 A2：信号写下与 stop --now 相同的两个持久请求文件（src/cli.ts:211 D2）。
  Add-Check "row A2: the signal leaves the same two durable requests stop --now writes" ((Test-Path $stopFile) -and (Test-Path $nowFile)) "stop.requested: $(Test-Path $stopFile)；stop-now.requested: $(Test-Path $nowFile)"

  # 行 A3：对照——Ctrl-C（SIGINT）退出 130。--resume 清掉 A1 写下的请求文件后再起。
  $currentWatch = Start-ConsoleWatch "watch-idle-ctrlc" "--resume"
  $watches.Add($currentWatch)
  $lockReady2 = Wait-Until 60 { Test-Path -PathType Leaf $watchLock } 500
  if (-not $lockReady2) {
    Add-Check "row A3: Ctrl-C exits 130 on an idle board" $false "60 秒内 watch 锁没有出现（stderr：$((Read-TextFile $currentWatch.Err).Trim())）"
    throw "第二个 watch 没有起来；无法投递 Ctrl-C。"
  }
  Start-Sleep -Seconds 3
  $sendError = Send-ConsoleCtrl $currentWatch.Process.Id 0 "CTRL_C_EVENT"
  if ($null -ne $sendError) {
    Add-Check "row A3: Ctrl-C exits 130 on an idle board" $false $sendError
    throw $sendError
  }
  $exitA3 = $null
  if ($currentWatch.Process.WaitForExit(90000)) { $exitA3 = $currentWatch.Process.ExitCode }
  Add-Check "row A3: Ctrl-C exits 130 on an idle board" ($exitA3 -eq 130) "exit $exitA3"
  $currentWatch = $null
  if ($null -eq $exitA3) { throw "Ctrl-C 之后 90 秒内 watch 没有退出。" }

  if (-not $Live) {
    Write-Host ""
    Write-Host "未加 -Live：A 段（空闲看板）已跑完，零派发、未碰后端。B 段（回合中按 Ctrl-Break）会花 1 个真实 worker 回合："
    Write-Host "  pwsh -File scripts/live-ctrl-break.ps1 -Live"
  } else {
    # --- B 段（回合进行中按 Ctrl-Break；1 个真实 worker 回合） ---
    # a 的回合先等 30 秒：Ctrl-Break 必须落在进行中的回合上，而不是回合之间的空隙。
    Set-Content -Path (Join-Path $tasks "a.md") -Encoding utf8 -Value @(
      "---",
      "schema: taskctl/v1",
      "title: create a.txt",
      "status: open",
      "verify: mechanical",
      "acceptance: node -e `"process.exit(require('fs').readFileSync('a.txt','utf8').trim()==='a'?0:1)`"",
      "criteria:",
      "  - C1 a.txt exists and its trimmed content is a",
      "complexity: simple",
      "sessions: []",
      "retries: 0",
      "review_rounds: 0",
      "---",
      '先在工作目录运行 `node -e "setTimeout(()=>{},30000)"`（等待 30 秒），再创建 a.txt（只有一行：a），完成后运行 taskctl done --task a。不要创建其它文件。'
    )

    # 行 B1：a 的回合在进行中（出现那个等 30 秒的 node.exe）。
    $currentWatch = Start-ConsoleWatch "watch-turn-break" "--resume"
    $watches.Add($currentWatch)
    $waitState = @{ detail = "" }
    $inFlight = Wait-Until 180 {
      $found = @(Find-Processes "node.exe" 'setTimeout(()=>{},30000)')
      $waitState.detail = "命令行含 setTimeout(()=>{},30000) 的 node.exe：$($found.Count) 个"
      return $found.Count -gt 0
    } 1000
    Add-Check "row B1: a's turn is in flight" $inFlight $waitState.detail
    if (-not $inFlight) { throw "等了 180 秒，a 的回合仍未进入那 30 秒的等待；无法在回合中途验证 Ctrl-Break。" }

    # 行 B2：回合中按 Ctrl-Break → watch 退出 149（取消被确认）。
    $sendError = Send-ConsoleCtrl $currentWatch.Process.Id 1 "CTRL_BREAK_EVENT"
    if ($null -ne $sendError) {
      Add-Check "row B2: Ctrl-Break mid-turn exits 149" $false $sendError
      throw $sendError
    }
    $exitB2 = $null
    if ($currentWatch.Process.WaitForExit(240000)) { $exitB2 = $currentWatch.Process.ExitCode }
    # 149 = SIGBREAK 自己的号；1 = 被中断 attempt 无法确认时优先（src/cli.ts:270-271）。
    # 后者不是脚本失败，但意味着取消没确认，行 B3 会把 blocked 记进 detail。
    Add-Check "row B2: Ctrl-Break mid-turn exits 149" ($exitB2 -eq 149) "exit $exitB2（149=确认；1=无法确认；stdout 尾部：$(((Read-TextFile $currentWatch.Out).Trim() -split "`r?`n" | Select-Object -Last 2) -join ' | ')）"
    $currentWatch = $null
    if ($null -eq $exitB2) { throw "回合中 Ctrl-Break 之后 240 秒内 watch 没有退出。" }

    # 行 B3：attempt 结算为「被操作员停止」，a 原样回到 open、不花 retry。
    $attemptA = Read-Json (Join-Path $tasks "a\attempt.json")
    $settled = ($null -ne $attemptA) -and ([string]$attemptA.phase -eq "settled") -and ([string]$attemptA.reason -eq "stopped by operator")
    $statusA = Invoke-Taskctl "status-after-break" "status --tasks-dir tasks" 30000
    $aOpen = [bool](([string]$statusA.Out) -match "(?m)^\s*a\s+open\s+0(\s|$)")
    Add-Check "row B3: the attempt settles as stopped by operator; a is open with retries 0" ($settled -and $aOpen) "phase=$($attemptA.phase) operation=$($attemptA.operation) reason=$($attemptA.reason)；$($statusA.Out.Trim())"

    # 行 B4：两个持久请求文件在板上（信号 == stop --now 的持久效果）。
    Add-Check "row B4: the two durable requests are on the board" ((Test-Path $stopFile) -and (Test-Path $nowFile)) "stop.requested: $(Test-Path $stopFile)；stop-now.requested: $(Test-Path $nowFile)"

    # 行 B5：被切断的回合没有留下进程。
    $tailState = @{ detail = "" }
    $noTail = Wait-Until 20 {
      $clients = @(Find-Processes $opencodeName " run ")
      $waits = @(Find-Processes "node.exe" 'setTimeout(()=>{},30000)')
      $tailState.detail = "$opencodeName run：$($clients.Count) 个；node.exe 等 30 秒：$($waits.Count) 个"
      return ($clients.Count -eq 0 -and $waits.Count -eq 0)
    } 1000
    Add-Check "row B5: no process of the cut turn is left" $noTail $tailState.detail
  }
} catch {
  $aborted = $_.Exception.Message
} finally {
  # 无论中途出了什么错，都不能留下一个常驻的 watch 或它切断一半的回合。
  if ($null -ne $currentWatch -and -not $currentWatch.Process.HasExited) {
    $null = Invoke-Taskctl "cleanup-stop" "stop --tasks-dir tasks" 60000
    if (-not $currentWatch.Process.WaitForExit(60000)) {
      $null = Invoke-Taskctl "cleanup-stop-now" "stop --tasks-dir tasks --now" 60000
      if (-not $currentWatch.Process.WaitForExit(30000)) { Stop-ProcessTree $currentWatch.Process.Id }
    }
  }
  foreach ($found in @(Find-Processes "node.exe" 'setTimeout(()=>{},30000)')) {
    Stop-Process -Id $found.ProcessId -Force -ErrorAction SilentlyContinue
  }
}

Write-Host ""
$checks | Format-Table -AutoSize -Wrap | Out-String -Width 200 | Write-Host
foreach ($watch in $watches) {
  $outText = Read-TextFile $watch.Out
  if ($outText.Trim().Length -gt 0) { Write-Host "$($watch.Name) stdout:"; Write-Host $outText }
  $errText = Read-TextFile $watch.Err
  if ($errText.Trim().Length -gt 0) { Write-Host "$($watch.Name) stderr:"; Write-Host $errText }
}

$expected = $(if ($Live) { 8 } else { 3 })
$failed = @($checks | Where-Object { $_.Result -eq "FAIL" }).Count
if ($failed -eq 0 -and $aborted.Length -eq 0 -and $checks.Count -eq $expected) {
  Write-Host "$(if ($Live) { 'LIVE CTRL-BREAK PASS' } else { 'CTRL-BREAK REHEARSAL PASS' }) ($($checks.Count) checks)"
  exit 0
}
Write-Host "$(if ($Live) { 'LIVE CTRL-BREAK FAIL' } else { 'CTRL-BREAK REHEARSAL FAIL' })：$failed 项断言失败"
if ($aborted.Length -gt 0) { Write-Host "  排练中途停下：$aborted" }
if ($checks.Count -ne $expected) { Write-Host "  只跑了 $($checks.Count) 项断言（应为 $expected 项）" }
exit 1
