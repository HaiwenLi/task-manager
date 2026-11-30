# stop --now 的排练脚本：先只准备环境（不碰后端、不花额度），再用 -Live 在真实后端上验证
# 操作员的中断确实切断了进行中的回合与验收命令，并把任务原样还回看板。
#
#   .\scripts\live-stop.ps1            # 只准备环境、校验注册，并在真实进程上走一遍 stop --now 与 watch 的拒绝；不调模型
#   .\scripts\live-stop.ps1 -Live      # 28 项断言；通过时打印 LIVE STOP PASS（约 6 个 worker 回合）
#
# 退出码：0 全部断言通过；1 有断言失败；2 环境不满足（找不到 opencode、node、tsx 或浏览器）。
#
# 段划分：
#   行 0–16     看板级 stop --now：切断回合（a）、切断验收门（b）、--resume 重跑。
#   行 12a–12f  task 级 stop（设计 §18 P12）：`stop --now --task b` 只停 b 的 attempt，
#               看板不停（watch 活着、板上没有停止请求、task 级请求被清掉），优雅停收尾。
#   行 17–21    渲染检查的取消（设计 §18 P14）：r.html 引用一个接受连接但永不响应的本地
#               HTTP 服务器，window 的 load 永不触发；stop --now 切断渲染检查后确认
#               浏览器进程树一个不剩，且 render.json / 截图证据一个都没写。
#
# 收尾（finally）：仍在跑的 watch 会被先优雅地停掉（stop）；60 秒内没退出，再发一次 stop --now。
# 两次都可能在被保留下来的临时项目里留下请求文件——`.taskctl\stop.requested`（优雅停）
# 与 `.taskctl\stop-now.requested`（升级到 --now 时）——两者都由 `watch --resume` 清掉。
# 随后脚本会结束：挂起服务器；整台机器上命令行带本项目两个工作进程标记
# （`setTimeout(()=>{},30000)` 与 `gate.go`）的每一个 node.exe；以及命令行带
# `taskctl-render-` 标记的浏览器进程（那是渲染检查的临时 profile，不会碰正常浏览器）。
# 所以在共用机器上跑之前要知道这一点。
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
  # 用 [Console]::Error 而不是 Write-Error：$ErrorActionPreference = "Stop" 下 Write-Error 是终止错误，
  # pwsh 会以 1 退出，下一行的 exit 2（"环境不满足"）永远走不到。
  [Console]::Error.WriteLine("找不到 opencode 可执行文件（.cmd shim 不能被 shell:false 启动）。用 -OpencodeExe 指定真实 exe。")
  exit 2
}
$opencodeName = Split-Path -Leaf $OpencodeExe

$root = Join-Path $env:TEMP ("taskctl-live-stop-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
$bin = Join-Path $root "bin"
$tasks = Join-Path $root "tasks"
$workdir = Join-Path $root "work"
New-Item -ItemType Directory -Force -Path $tasks, $workdir, $bin | Out-Null

# agent 要在自己的回合里调用 taskctl done，所以 PATH 上必须能找到一个 shim
$tsx = Join-Path $repo "node_modules\tsx\dist\cli.mjs"
$entry = Join-Path $repo "src\main.ts"
if (-not (Test-Path $tsx)) { [Console]::Error.WriteLine("缺少 tsx：先在仓库里 npm ci"); exit 2 }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine("找不到 node。"); exit 2 }
Set-Content -Path (Join-Path $bin "taskctl.cmd") -Encoding ascii -Value "@echo off`r`nnode `"$tsx`" `"$entry`" %*`r`n"

# allowedModels 是窄到不能再窄的放行：护栏 (ADR-0012) 会先判每个模型，目录不报"免费"的
# 模型只有被点名才放行。这里点名 -Model，判定本身仍由目录回答，脚本不猜。
# 配置里的两个时限；-Live 的等待也从它们算，免得等待和数据源自己的上限一样长。
$turnBoundMs = 300000
$acceptanceBoundMs = 180000
# 行 12、13、16 等的是"回合 + 验收"这样的一整段工作：两个上限相加再加一分钟，等待总比工作活得久。
$workBoundSeconds = [int](($turnBoundMs + $acceptanceBoundMs) / 1000) + 60

@{
  tasksDir = "tasks"
  workdir = "work"
  opencodeBin = $OpencodeExe
  model = $Model
  parallel = 1
  turnTimeoutMs = $turnBoundMs
  acceptanceTimeoutMs = $acceptanceBoundMs
  retryLimit = 1
  allowedModels = @($Model)
} | ConvertTo-Json | Set-Content (Join-Path $root "taskctl.json") -Encoding utf8

function Write-StopTask([string]$Path, [string]$Id, [string]$Acceptance, [string]$Instruction) {
  $lines = @(
    "---",
    "schema: taskctl/v1",
    "title: create $Id.txt",
    "status: open",
    "verify: mechanical",
    "acceptance: $Acceptance",
    "criteria:",
    "  - C1 $Id.txt exists and its trimmed content is $Id",
    "complexity: simple",
    "sessions: []",
    "retries: 0",
    "review_rounds: 0",
    "---",
    $Instruction
  )
  Set-Content -Path $Path -Value $lines -Encoding utf8
}

# a 的回合先等 30 秒：stop --now 必须落在进行中的回合上，而不是回合之间的空隙。
$aInstruction = '先在工作目录运行 `node -e "setTimeout(()=>{},30000)"`（等待 30 秒），再创建 a.txt（只有一行：a），完成后运行 taskctl done --task a。不要创建其它文件。'
$aAcceptance = 'node -e "process.exit(require(''fs'').readFileSync(''a.txt'',''utf8'').trim()===''a''?0:1)"'
# b 的验收门等 gate.go：它可以被整条切断，之后 gate.go 一出现就立刻通过。
$bAcceptance = 'node -e "const fs=require(''fs'');const t=Date.now();(function w(){if(fs.existsSync(''gate.go''))process.exit(0);if(Date.now()-t>180000)process.exit(2);setTimeout(w,200)})()"'
Write-StopTask (Join-Path $tasks "a.md") "a" $aAcceptance $aInstruction
Write-StopTask (Join-Path $tasks "b.md") "b" $bAcceptance '在工作目录创建 b.txt，文件里只有一行：b。完成后运行 taskctl done --task b。不要创建其它文件。'

$env:PATH = "$bin;$env:PATH"

function Read-TextFile([string]$Path) {
  # 空文件、不存在的文件、以及正被另一个进程写入的文件，都读成字符串：
  # Get-Content -Raw 读 0 字节文件时不产生任何对象（后续的 .Trim() 会撞上 $null），
  # ReadAllText 读不了仍被重定向打开的日志。共享读写方式打开对三者都成立。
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

# 一个进程连同它的整棵进程树都停掉（孙辈在前，根最后）。
# 这里是最后手段：控制器自己的取消是正常路径。Invoke-Taskctl 的有界等待也用它——
# 它等的是 tsx 的 node，而那只是包装进程，真正的命令（watch / models …）是它的孩子。
function Stop-ProcessTree([int]$RootProcessId) {
  # 三个调用点（Invoke-Taskctl 超时、Start-Watch、finally）都把它当最后手段：
  # 列进程表失败时也要继续，函数绝不能抛出。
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
    # 列不出来就只剩根进程可停；[Console]::Error 在 Stop 偏好下不会终止脚本。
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
      # 超时的是包装进程；只停它自己的话，真正的命令（watch 是最要紧的一个）还在跑，
      # 而且没有任何东西再握着它。整棵树都结束，并等包装进程退出后再读日志。
      Stop-ProcessTree $process.Id
      $null = $process.WaitForExit(10000)
      return [pscustomobject]@{ Code = -1; Out = (Read-TextFile $outFile); Err = ((Read-TextFile $errFile) + "`n[脚本等待 $TimeoutMs 毫秒后放弃]") }
    }
  } else {
    $process.WaitForExit()
  }
  return [pscustomobject]@{ Code = $process.ExitCode; Out = (Read-TextFile $outFile); Err = (Read-TextFile $errFile) }
}

Write-Host "临时项目：$root"
Write-Host "opencode：$OpencodeExe"
Write-Host "model：$Model"
Write-Host ""

# 注册守卫不耗模型额度，两种模式都跑（与 smoke.ps1 / live-phase2.ps1 相同的理由）。
$board = Invoke-Taskctl "status" "status --tasks-dir tasks" 30000
Write-Host $board.Out
if ($board.Code -ne 0) {
  Write-Error "status 没有正常结束（exit $($board.Code)），看板内容不可信：$($board.Err.Trim())"
  exit 1
}
if ($board.Out -notmatch "(?m)^\s*a\s+open" -or $board.Out -notmatch "(?m)^\s*b\s+open") {
  Write-Error "任务 a / b 没有注册为 open（看板见上）。"
  exit 1
}
if ($board.Out -match "ignored \(") {
  Write-Error "看板里有被忽略的文件：$($board.Out)"
  exit 1
}

$stopFile = Join-Path $root ".taskctl\stop.requested"
$nowFile = Join-Path $root ".taskctl\stop-now.requested"

if (-not $Live) {
  # 真实的 stop --now：不启动任何控制器，只写两个请求文件。
  $stopNow = Invoke-Taskctl "stop-now" "stop --tasks-dir tasks --now" 60000
  if ($stopNow.Code -ne 0 -or -not (Test-Path $stopFile) -or -not (Test-Path $nowFile)) {
    Write-Error "stop --now 没有留下两个请求文件（exit $($stopNow.Code)）：$($stopNow.Err.Trim())"
    exit 1
  }
  # 没有 --resume 的 watch 必须在读模型目录之前拒绝：这正是这一半不连后端的原因。
  $refused = Invoke-Taskctl "watch-refusal" "watch --config taskctl.json" 120000
  if ($refused.Code -ne 1 -or $refused.Err -notmatch "watch --resume") {
    Write-Error "没有 --resume 的 watch 应被拒绝（exit 1，stderr 提到 watch --resume）：exit $($refused.Code)；stderr $($refused.Err.Trim())"
    exit 1
  }
  # 两个文件都清掉，Task 12 才能在这个项目里直接起一个普通的 watch。
  Remove-Item -Force $stopFile, $nowFile
  if ((Test-Path $stopFile) -or (Test-Path $nowFile)) {
    Write-Error "两个停止请求文件没有删掉。"
    exit 1
  }
  Write-Host ""
  Write-Host "未加 -Live：只准备了环境，并在真实进程上走了一遍 stop --now 与 watch 的拒绝。真跑："
  Write-Host "  pwsh -File scripts/live-stop.ps1 -Live"
  exit 0
}

# P14 的渲染段要一个真浏览器（src/render.ts 的 findBrowser：TASKCTL_CHROME、
# 两个 Chrome 标准路径、一个 Edge 标准路径）。找不到就在花任何额度之前退出。
$browserCandidates = @()
if ($env:TASKCTL_CHROME) { $browserCandidates += $env:TASKCTL_CHROME }
$browserCandidates += @(
  "C:\Program Files\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
  "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
)
$browser = @($browserCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1)
if ($browser.Count -eq 0) {
  [Console]::Error.WriteLine("找不到 Chrome/Edge（渲染检查段需要浏览器）。设 TASKCTL_CHROME 指向浏览器可执行文件。")
  exit 2
}
$browserName = Split-Path -Leaf $browser[0]

$checks = New-Object System.Collections.Generic.List[object]
function Add-Check([string]$Name, [bool]$Ok, [string]$Detail) {
  $checks.Add([pscustomobject]@{ Check = $Name; Result = $(if ($Ok) { "PASS" } else { "FAIL" }); Detail = $Detail })
}

function Read-Json([string]$Path) {
  $text = Read-TextFile $Path
  if ($text.Trim().Length -eq 0) { return $null }
  try { return $text | ConvertFrom-Json } catch { return $null }
}

# 有界等待：条件为真立刻返回；到点返回 $false，由调用方把"等的是什么"写进断言里。
function Wait-Until([int]$TimeoutSeconds, [scriptblock]$Condition, [int]$IntervalMs = 500) {
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ($true) {
    if (& $Condition) { return $true }
    if ((Get-Date) -ge $deadline) { return $false }
    Start-Sleep -Milliseconds $IntervalMs
  }
}

# Windows 上控制器的工作进程各自跑在隐藏控制台里，Get-CimInstance 仍按命令行列出它们。
function Get-Processes([string]$Name) {
  return @(Get-CimInstance Win32_Process -Filter "Name='$Name'" | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
}
function Find-Processes([string]$Name, [string]$Text) {
  return @(Get-Processes $Name | Where-Object { $null -ne $_.CommandLine -and $_.CommandLine.Contains($Text) })
}

# 本运行开始时就存在的渲染浏览器不是本运行的证据（2026-11-30：一个 11-28 的渲染僵尸
# 让行 17 在 r 被领取之前就"看到渲染检查在跑"，stop 落在回合开始后 0.3 秒，三段断言全歪）。
# 行 17/21 只认基线之外新出现的浏览器；finally 也只收本运行的，基线里的原样留下并点名。
$baselineRenderPids = @{}
foreach ($found in @(Find-Processes $browserName "taskctl-render-")) { $baselineRenderPids[$found.ProcessId] = $true }
if ($baselineRenderPids.Count -gt 0) {
  Write-Host "注意：$($baselineRenderPids.Count) 个 taskctl-render- 浏览器进程先于本运行存在（早先运行留下的僵尸？），行 17/21 会将它们排除：$($baselineRenderPids.Keys -join ', ')"
}
function Find-RunRenderBrowsers() {
  return @(Find-Processes $browserName "taskctl-render-" | Where-Object { -not $baselineRenderPids.ContainsKey($_.ProcessId) })
}

# 起一个 watch，并把输出收到自己的日志里；句柄拿不到时结束整棵树再抛出，不留没人管的 watch。
function Start-Watch([string]$Name, [string]$ExtraArgs) {
  $outFile = Join-Path $root "$Name.out.log"
  $errFile = Join-Path $root "$Name.err.log"
  $process = Start-Process -FilePath "node" -ArgumentList "`"$tsx`" `"$entry`" watch --config taskctl.json $ExtraArgs" -WorkingDirectory $root -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  try { $null = $process.Handle }
  catch {
    # 进程已经在跑了；这个触碰失败时 finally 还够不到它，所以先结束整棵树再原样抛出。
    Stop-ProcessTree $process.Id
    throw
  }
  return [pscustomobject]@{ Name = $Name; Process = $process; Out = $outFile; Err = $errFile }
}

# 有界等待 watch 退出；返回退出码，超时返回 $null 并把进程留给 finally。
function Wait-ForWatch($Watch, [int]$TimeoutMs) {
  if ($Watch.Process.WaitForExit($TimeoutMs)) { return $Watch.Process.ExitCode }
  return $null
}

$watches = New-Object System.Collections.Generic.List[object]
$currentWatch = $null
$hangServer = $null
$aborted = ""
try {
  # --- 行 0：护栏放行排练用的模型（只读目录，不启动会话） ---
  $models = Invoke-Taskctl "models" "models --config taskctl.json" 120000
  $modelLine = @(([string]$models.Out) -split "`r?`n" | Where-Object { $_ -match [regex]::Escape($Model) } | Select-Object -First 1)
  $modelAllowed = ($models.Code -eq 0) -and ($modelLine.Count -gt 0 -and $modelLine[0] -match "放行")
  Add-Check "row 0: the guard allows the rehearsal's model" $modelAllowed "exit $($models.Code); $($modelLine -join ' ')"
  if (-not $modelAllowed) {
    throw "护栏不放行 $Model（看行 0）：什么也没跑，先看 taskctl models 的判定。"
  }

  # --- 行 1：a 的回合在进行中时 stop --now ---
  $currentWatch = Start-Watch "watch-a" ""
  $watches.Add($currentWatch)
  $waitState = @{ detail = "" }
  $inFlight = Wait-Until 180 {
    $found = @(Find-Processes "node.exe" 'setTimeout(()=>{},30000)')
    $waitState.detail = "命令行含 setTimeout(()=>{},30000) 的 node.exe：$($found.Count) 个"
    return $found.Count -gt 0
  } 1000
  if (-not $inFlight) {
    Add-Check "row 1: stop --now exits 0 while a's turn is in flight" $false "等了 180 秒，a 的回合没有进入等待（$($waitState.detail)）"
    throw "等了 180 秒，a 的回合仍未进入那 30 秒的等待；无法在回合中途验证 stop --now。"
  }
  $stopA = Invoke-Taskctl "stop-now-a" "stop --tasks-dir tasks --now" 60000
  Add-Check "row 1: stop --now exits 0 while a's turn is in flight" ($stopA.Code -eq 0) "$($waitState.detail)；stop exit $($stopA.Code)；stderr: $($stopA.Err.Trim())"

  # --- 行 2：中断被确认，watch 干净退出 ---
  $watchExitA = Wait-ForWatch $currentWatch 240000
  Add-Check "row 2: watch exits 0 after the confirmed stop" ($watchExitA -eq 0) "exit $watchExitA"
  if ($null -eq $watchExitA) { throw "stop --now 之后 240 秒内 watch 没有退出。" }
  $currentWatch = $null

  # --- 行 3 与行 8：a 回到 open 且不花 retry；b 没被领取 ---
  $statusA = Invoke-Taskctl "status-after-stop" "status --tasks-dir tasks" 30000
  $aOpen = [bool](([string]$statusA.Out) -match "(?m)^\s*a\s+open\s+0(\s|$)")
  Add-Check "row 3: a is open with retries 0" $aOpen ($statusA.Out.Trim())

  # --- 行 4：这次尝试结算为"被操作员停止" ---
  $attemptA = Read-Json (Join-Path $tasks "a\attempt.json")
  $settled = ($null -ne $attemptA) -and ([string]$attemptA.phase -eq "settled") -and ([string]$attemptA.reason -eq "stopped by operator")
  Add-Check "row 4: a's attempt settled as stopped by operator" $settled "phase=$($attemptA.phase) operation=$($attemptA.operation) reason=$($attemptA.reason)"

  # --- 行 5：日志说这次是 stopped ---
  $journalA = Read-TextFile (Join-Path $tasks "a\journal.md")
  Add-Check "row 5: a's journal records worker stopped" ([bool]($journalA -match "worker  stopped")) (($journalA -split "`r?`n" | Where-Object { $_ -match "worker  stopped" }) -join " | ")

  # --- 行 6：被切断的会话记为不干净 ---
  $stateA = Read-Json (Join-Path $tasks "a\execution-state.json")
  $clean = $null
  if ($null -ne $stateA -and $null -ne $stateA.latestWorker) { $clean = $stateA.latestWorker.clean }
  Add-Check "row 6: latestWorker.clean is false" (($null -ne $clean) -and ($clean -eq $false)) "latestWorker.clean=$clean session=$($stateA.latestWorker.sessionId)"

  # --- 行 7：锁与工作区预留都已释放 ---
  $taskLock = Join-Path $tasks "a\lock.json"
  $workspaceLock = Join-Path $workdir ".taskctl-workspace.lock"
  Add-Check "row 7: the task lock and the workspace reservation are gone" ((-not (Test-Path $taskLock)) -and (-not (Test-Path $workspaceLock))) "lock.json: $(Test-Path $taskLock)；workspace lock: $(Test-Path $workspaceLock)"

  # --- 行 8：批次没有继续到 b ---
  $attemptB1 = Join-Path $tasks "b\attempt.json"
  $bIdle = [bool](([string]$statusA.Out) -match "(?m)^\s*b\s+open\s+0(\s|$)") -and -not (Test-Path $attemptB1)
  Add-Check "row 8: b is open and has no attempt record" $bIdle "b attempt.json: $(Test-Path $attemptB1)；$($statusA.Out.Trim())"

  # --- 行 9：被切断的回合没有留下进程 ---
  $tailState = @{ detail = "" }
  $noTail = Wait-Until 20 {
    $clients = @(Find-Processes $opencodeName " run ")
    $waits = @(Find-Processes "node.exe" 'setTimeout(()=>{},30000)')
    $tailState.detail = "$opencodeName run：$($clients.Count) 个；node.exe 等 30 秒：$($waits.Count) 个"
    return ($clients.Count -eq 0 -and $waits.Count -eq 0)
  } 1000
  Add-Check "row 9: no process of the cut turn is left" $noTail $tailState.detail

  # --- 行 10：被切断的会话在服务端已经是空闲的 ---
  $cutSession = ""
  if ($null -ne $stateA -and $null -ne $stateA.latestWorker) { $cutSession = [string]$stateA.latestWorker.sessionId }
  if ($cutSession.Length -eq 0 -and $null -ne $attemptA) { $cutSession = [string]$attemptA.sessionId }
  $idleValue = $null
  $apiExit = $null
  if ($cutSession.Length -gt 0) {
    $apiOut = Join-Path $root "session-get.out.log"
    $apiErr = Join-Path $root "session-get.err.log"
    $api = Start-Process -FilePath $OpencodeExe -ArgumentList "api session.get --param sessionID=$cutSession" -WorkingDirectory $root -NoNewWindow -PassThru -RedirectStandardOutput $apiOut -RedirectStandardError $apiErr
    if ($api.WaitForExit(30000)) {
      $apiExit = $api.ExitCode
      $envelope = $null
      try { $envelope = (Read-TextFile $apiOut) | ConvertFrom-Json } catch { $envelope = $null }
      if ($null -ne $envelope -and $null -ne $envelope.data -and $null -ne $envelope.data.time) { $idleValue = $envelope.data.time.idle }
    } else {
      # 等待到点：opencode 可能已起了自己的孩子，整棵树一起结束，别只结束客户端。
      Stop-ProcessTree $api.Id
    }
  }
  $idleNumeric = ($null -ne $idleValue) -and ($idleValue -is [int] -or $idleValue -is [long] -or $idleValue -is [double] -or $idleValue -is [decimal])
  Add-Check "row 10: the cut session is idle at the service" (($apiExit -eq 0) -and $idleNumeric) "session $cutSession；api exit $apiExit；data.time.idle=$idleValue"

  # --- 行 11：没有 --resume 的 watch 拒绝启动 ---
  $refused = Invoke-Taskctl "watch-refusal" "watch --config taskctl.json" 120000
  Add-Check "row 11: watch without --resume is refused" (($refused.Code -eq 1) -and ([bool]($refused.Err -match "watch --resume"))) "exit $($refused.Code)；stderr: $($refused.Err.Trim())"

  # --- 行 12：--resume 重跑 a，换一个会话并完成 ---
  $currentWatch = Start-Watch "watch-resume" "--resume"
  $watches.Add($currentWatch)
  $resumeState = @{ detail = "" }
  $doneA = Wait-Until $workBoundSeconds {
    Start-Sleep -Milliseconds 1500
    # 循环里也要有界：一个卡住的 status 不能把整个等待拖过期限。
    $snapshot = Invoke-Taskctl "status-resume" "status --tasks-dir tasks" 30000
    $resumeState.detail = ((([string]$snapshot.Out).Trim() -split "`r?`n") | Where-Object { $_.Trim().Length -gt 0 }) -join " | "
    return [bool](([string]$snapshot.Out) -match "(?m)^\s*a\s+done\b")
  } 500
  $stateA2 = Read-Json (Join-Path $tasks "a\execution-state.json")
  $sessionA2 = ""
  if ($null -ne $stateA2 -and $null -ne $stateA2.latestWorker) { $sessionA2 = [string]$stateA2.latestWorker.sessionId }
  # 行 12 的 detail 带上最后一次看板：abort 的说法是"最后看板见行 12"。
  Add-Check "row 12: a is done on a fresh session after --resume" ($doneA -and $sessionA2.Length -gt 0 -and $sessionA2 -ne $cutSession) "a done: $doneA；session $sessionA2；cut session $cutSession；最后看板：$($resumeState.detail)"
  if (-not $doneA) { throw "watch --resume 之后 $workBoundSeconds 秒内 a 没有完成（最后看板见行 12）。" }

  # --- 行 12a–12f：stop --now --task 只停 b 一个 attempt，看板继续跑（设计 §18 P12） ---
  # watch-resume 还活着：a 完成之后它接着领取 b。等 b 的验收门跑起来，再发 task 级 stop。
  $gateState = @{ detail = "" }
  $inGate = Wait-Until $workBoundSeconds {
    $attemptB = Read-Json (Join-Path $tasks "b\attempt.json")
    $gateState.detail = $(if ($null -eq $attemptB) { "b 还没有 attempt.json" } else { "phase=$($attemptB.phase) operation=$($attemptB.operation)" })
    return ($null -ne $attemptB -and [string]$attemptB.operation -eq "acceptance" -and [string]$attemptB.phase -eq "active")
  } 1000
  if (-not $inGate) {
    Add-Check "row 12a: stop --now --task b exits 0 while b's acceptance runs" $false "等了 $workBoundSeconds 秒，b 的验收命令没有在跑（$($gateState.detail)）"
    throw "等了 $workBoundSeconds 秒，b 的验收命令仍未进入执行；无法验证 task 级 stop。"
  }
  $stopTaskB = Invoke-Taskctl "stop-now-task-b" "stop --tasks-dir tasks --now --task b" 60000
  Add-Check "row 12a: stop --now --task b exits 0 while b's acceptance runs" (($stopTaskB.Code -eq 0) -and ([bool]($stopTaskB.Out -match "stop requested now for b"))) "$($gateState.detail)；stop exit $($stopTaskB.Code)；stdout: $($stopTaskB.Out.Trim())"

  # --- 行 12b：b 的 attempt 结算为"被操作员停止"（watch 还活着，要等它自己结算） ---
  $settleState = @{ detail = "" }
  $settledB = Wait-Until 120 {
    $attemptB2 = Read-Json (Join-Path $tasks "b\attempt.json")
    if ($null -ne $attemptB2) { $settleState.detail = "phase=$($attemptB2.phase) operation=$($attemptB2.operation) reason=$($attemptB2.reason)" }
    return ($null -ne $attemptB2 -and [string]$attemptB2.phase -eq "settled" -and [string]$attemptB2.reason -eq "stopped by operator")
  } 1000
  Add-Check "row 12b: b's attempt settled as stopped by operator" $settledB $settleState.detail
  if (-not $settledB) { throw "task 级 stop 之后 120 秒内 b 的 attempt 没有结算（$($settleState.detail)）。" }

  # --- 行 12c：b 原样回到 open，验收证据一个也没写 ---
  $statusB1 = Invoke-Taskctl "status-after-task-stop" "status --tasks-dir tasks" 30000
  $bOpen1 = [bool](([string]$statusB1.Out) -match "(?m)^\s*b\s+open\s+0(\s|$)")
  $acceptanceFileB1 = Join-Path $tasks "b\acceptance.json"
  $failuresFileB1 = Join-Path $tasks "b\acceptance-failures.json"
  Add-Check "row 12c: b is open with retries 0 and no acceptance evidence" ($bOpen1 -and (-not (Test-Path $acceptanceFileB1)) -and (-not (Test-Path $failuresFileB1))) "acceptance.json: $(Test-Path $acceptanceFileB1)；acceptance-failures.json: $(Test-Path $failuresFileB1)；$($statusB1.Out.Trim())"

  # --- 行 12d：看板继续跑：watch 活着，板上没有停止请求，task 级请求已被清掉 ---
  Start-Sleep -Seconds 5
  $taskStopFile = Join-Path $root ".taskctl\stop-now.b.requested"
  $boardQuiet = (-not (Test-Path $stopFile)) -and (-not (Test-Path $nowFile))
  $watchAlive = -not $currentWatch.Process.HasExited
  Add-Check "row 12d: the board keeps running (watch alive, no board request, per-task request cleared)" ($watchAlive -and $boardQuiet -and (-not (Test-Path $taskStopFile))) "watch alive: $watchAlive；stop.requested: $(Test-Path $stopFile)；stop-now.requested: $(Test-Path $nowFile)；stop-now.b.requested: $(Test-Path $taskStopFile)"

  # --- 行 12e：被切断的验收命令没有留下进程 ---
  $gateTail1 = @{ detail = "" }
  $noGate1 = Wait-Until 20 {
    $found = @(Find-Processes "node.exe" "gate.go")
    $gateTail1.detail = "命令行含 gate.go 的 node.exe：$($found.Count) 个"
    return $found.Count -eq 0
  } 1000
  Add-Check "row 12e: no process of the cut acceptance command is left" $noGate1 $gateTail1.detail

  # --- 行 12f：优雅停让看板收尾（b 在这个 watch 的生命里不再被派发，看板无事可做） ---
  $drain = Invoke-Taskctl "stop-graceful" "stop --tasks-dir tasks" 60000
  $watchExitDrain = Wait-ForWatch $currentWatch 120000
  Add-Check "row 12f: a graceful stop drains the board after the task-level interrupt" (($drain.Code -eq 0) -and ($watchExitDrain -eq 0)) "stop exit $($drain.Code)；watch exit $watchExitDrain"
  if ($null -eq $watchExitDrain) { throw "优雅停之后 120 秒内 watch 没有退出。" }
  $currentWatch = $null

  # --- 行 13：b 的验收命令在跑时 stop --now（看板级；新的 watch --resume 重跑 b 的回合） ---
  $currentWatch = Start-Watch "watch-b2" "--resume"
  $watches.Add($currentWatch)
  $gateState2 = @{ detail = "" }
  $inGate2 = Wait-Until $workBoundSeconds {
    $attemptB = Read-Json (Join-Path $tasks "b\attempt.json")
    $gateState2.detail = $(if ($null -eq $attemptB) { "b 还没有 attempt.json" } else { "phase=$($attemptB.phase) operation=$($attemptB.operation)" })
    return ($null -ne $attemptB -and [string]$attemptB.operation -eq "acceptance" -and [string]$attemptB.phase -eq "active")
  } 1000
  if (-not $inGate2) {
    Add-Check "row 13: stop --now cuts the acceptance command and watch exits 0" $false "等了 $workBoundSeconds 秒，b 的验收命令没有在跑（$($gateState2.detail)）"
    throw "等了 $workBoundSeconds 秒，b 的验收命令仍未进入执行；无法验证切断验收命令。"
  }
  $stopB = Invoke-Taskctl "stop-now-b" "stop --tasks-dir tasks --now" 60000
  $watchExitB = Wait-ForWatch $currentWatch 240000
  Add-Check "row 13: stop --now cuts the acceptance command and watch exits 0" (($stopB.Code -eq 0) -and ($watchExitB -eq 0)) "$($gateState2.detail)；stop exit $($stopB.Code)；watch exit $watchExitB"
  if ($null -eq $watchExitB) { throw "切断验收命令之后 240 秒内 watch 没有退出。" }
  $currentWatch = $null

  # --- 行 14：b 原样回到 open，验收证据一个也没写 ---
  $statusB = Invoke-Taskctl "status-after-gate" "status --tasks-dir tasks" 30000
  $bOpen = [bool](([string]$statusB.Out) -match "(?m)^\s*b\s+open\s+0(\s|$)")
  $acceptanceFile = Join-Path $tasks "b\acceptance.json"
  $failuresFile = Join-Path $tasks "b\acceptance-failures.json"
  Add-Check "row 14: b is open with retries 0 and no acceptance evidence" ($bOpen -and (-not (Test-Path $acceptanceFile)) -and (-not (Test-Path $failuresFile))) "acceptance.json: $(Test-Path $acceptanceFile)；acceptance-failures.json: $(Test-Path $failuresFile)；$($statusB.Out.Trim())"

  # --- 行 15：被切断的验收命令没有留下进程 ---
  $gateTail = @{ detail = "" }
  $noGate = Wait-Until 20 {
    $found = @(Find-Processes "node.exe" "gate.go")
    $gateTail.detail = "命令行含 gate.go 的 node.exe：$($found.Count) 个"
    return $found.Count -eq 0
  } 1000
  Add-Check "row 15: no process of the cut acceptance command is left" $noGate $gateTail.detail

  # --- 行 16：门等到了 gate.go，--resume 让 b 一次跑完 ---
  Set-Content -Path (Join-Path $workdir "gate.go") -Encoding ascii -Value "package main`r`n"
  $currentWatch = Start-Watch "watch-gate" "--resume"
  $watches.Add($currentWatch)
  $finalState = @{ detail = "" }
  $doneB = Wait-Until $workBoundSeconds {
    Start-Sleep -Milliseconds 1500
    $snapshot = Invoke-Taskctl "status-gate" "status --tasks-dir tasks" 30000
    $finalState.detail = $snapshot.Out
    return [bool](([string]$snapshot.Out) -match "(?m)^\s*b\s+done\b")
  } 500
  Add-Check "row 16: b is done once gate.go exists" $doneB $finalState.detail

  # --- 行 17–21：渲染检查可取消，取消要确认进程树（设计 §18 P14） ---
  # watch-gate 还活着且空闲：把渲染任务 r 放上板，它会自己领取。r.html 引用一个
  # 接受连接但永不响应的本地 HTTP 服务器，window 的 load 事件永不触发，
  # 浏览器进程就一直活着等我们停它。渲染检查的超时取 turnTimeoutMs（300 秒），
  # 所以它有充足的时间挂在那里。
  $env:HANG_PORT_FILE = Join-Path $root "hang-port.txt"
  $hangScript = Join-Path $root "hang-server.js"
  Set-Content -Path $hangScript -Encoding utf8 -Value @'
const fs = require("fs");
const server = require("http").createServer((req, res) => { /* 永不响应：让页面加载一直等下去 */ });
server.timeout = 0;
server.requestTimeout = 0;
server.listen(0, "127.0.0.1", function () {
  fs.writeFileSync(process.env.HANG_PORT_FILE, String(this.address().port));
});
'@
  $hangOut = Join-Path $root "hang-server.out.log"
  $hangErr = Join-Path $root "hang-server.err.log"
  $hangServer = Start-Process -FilePath "node" -ArgumentList "`"$hangScript`"" -WorkingDirectory $root -NoNewWindow -PassThru -RedirectStandardOutput $hangOut -RedirectStandardError $hangErr
  $hangReady = Wait-Until 15 { Test-Path -PathType Leaf $env:HANG_PORT_FILE } 200
  if (-not $hangReady) {
    Add-Check "row 17: r's render check is running (browser with a taskctl profile)" $false "挂起服务器 15 秒内没有写出端口文件（stderr：$(Read-TextFile $hangErr)）"
    throw "挂起服务器没有起来；无法验证渲染检查的取消。"
  }
  $hangPort = (Read-TextFile $env:HANG_PORT_FILE).Trim()
  $rHtml = @"
<!doctype html>
<html><head><meta charset="utf-8"><title>r</title></head>
<body><p>render cancel rehearsal</p><img src="http://127.0.0.1:$hangPort/hang.png" alt="hang"></body></html>
"@
  Set-Content -Path (Join-Path $workdir "r.html") -Encoding utf8 -Value $rHtml
  $rLines = @(
    "---",
    "schema: taskctl/v1",
    "title: create r.txt",
    "status: open",
    "verify: render",
    "render_targets:",
    "  - r.html",
    "criteria:",
    "  - C1 r.txt exists and its trimmed content is r",
    "complexity: simple",
    "sessions: []",
    "retries: 0",
    "review_rounds: 0",
    "---",
    '在工作目录创建 r.txt，文件里只有一行：r。完成后运行 taskctl done --task r。不要创建或改动其它文件（尤其不要动 r.html）。'
  )
  Set-Content -Path (Join-Path $tasks "r.md") -Value $rLines -Encoding utf8

  # --- 行 17：r 的渲染检查在跑（出现一个带 taskctl 临时 profile 的浏览器进程） ---
  # 只数本运行新出现的浏览器：先于本运行存在的同类进程（僵尸）不算证据。
  $renderState = @{ detail = "" }
  $rendering = Wait-Until $workBoundSeconds {
    $found = @(Find-RunRenderBrowsers)
    $renderState.detail = "命令行含 taskctl-render- 且非基线的 ${browserName}：$($found.Count) 个"
    return $found.Count -gt 0
  } 1000
  Add-Check "row 17: r's render check is running (browser with a taskctl profile)" $rendering $renderState.detail
  if (-not $rendering) { throw "等了 $workBoundSeconds 秒，渲染检查的浏览器进程没有出现（$($renderState.detail)）；无法验证渲染检查的取消。" }

  # --- 行 18：渲染检查在跑时 stop --now，watch 干净退出 ---
  $stopR = Invoke-Taskctl "stop-now-render" "stop --tasks-dir tasks --now" 60000
  $watchExitR = Wait-ForWatch $currentWatch 240000
  Add-Check "row 18: stop --now cuts the render check and watch exits 0" (($stopR.Code -eq 0) -and ($watchExitR -eq 0)) "$($renderState.detail)；stop exit $($stopR.Code)；watch exit $watchExitR"
  if ($null -eq $watchExitR) { throw "切断渲染检查之后 240 秒内 watch 没有退出。" }
  $currentWatch = $null

  # --- 行 19：r 原样回到 open，attempt 结算为"被操作员停止"，日志记 stopped ---
  $statusR = Invoke-Taskctl "status-after-render" "status --tasks-dir tasks" 30000
  $rOpen = [bool](([string]$statusR.Out) -match "(?m)^\s*r\s+open\s+0(\s|$)")
  $attemptR = Read-Json (Join-Path $tasks "r\attempt.json")
  $settledR = ($null -ne $attemptR) -and ([string]$attemptR.phase -eq "settled") -and ([string]$attemptR.reason -eq "stopped by operator")
  $journalR = Read-TextFile (Join-Path $tasks "r\journal.md")
  $journalStopped = [bool]($journalR -match "worker  stopped")
  Add-Check "row 19: r is open with retries 0, its attempt settled as stopped by operator" ($rOpen -and $settledR -and $journalStopped) "open(retries 0): $rOpen；phase=$($attemptR.phase) reason=$($attemptR.reason)；journal stopped: $journalStopped；$($statusR.Out.Trim())"

  # --- 行 20：被取消的检查不判任何东西：没有 render.json，也没有任何截图证据 ---
  $renderJson = Join-Path $tasks "r\render.json"
  $evidenceDir = Join-Path $tasks "r\evidence"
  $screenshots = @(Get-ChildItem -Path $evidenceDir -Filter *.png -File -ErrorAction SilentlyContinue)
  Add-Check "row 20: no render verdict or screenshot evidence was written" ((-not (Test-Path $renderJson)) -and ($screenshots.Count -eq 0)) "render.json: $(Test-Path $renderJson)；evidence png: $($screenshots.Count) 个"

  # --- 行 21：被取消的渲染检查没有留下浏览器进程（取消经进程树确认；基线里的僵尸不算本运行的遗留） ---
  $browserTail = @{ detail = "" }
  $noBrowser = Wait-Until 20 {
    $found = @(Find-RunRenderBrowsers)
    $browserTail.detail = "命令行含 taskctl-render- 且非基线的 ${browserName}：$($found.Count) 个"
    return $found.Count -eq 0
  } 1000
  Add-Check "row 21: no browser process of the cut render check is left" $noBrowser $browserTail.detail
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
  foreach ($marker in @('setTimeout(()=>{},30000)', 'gate.go')) {
    foreach ($found in @(Find-Processes "node.exe" $marker)) {
      Stop-Process -Id $found.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }
  # 挂起服务器是我们起的；带 taskctl 临时 profile 的浏览器是渲染检查起的。都不许留下——
  # 但基线里先于本运行存在的浏览器不是我们的，原样留下（可能是别的并发运行在用的）。
  if ($null -ne $hangServer -and -not $hangServer.HasExited) { Stop-ProcessTree $hangServer.Id }
  foreach ($found in @(Find-RunRenderBrowsers)) {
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

$failed = @($checks | Where-Object { $_.Result -eq "FAIL" }).Count
if ($failed -eq 0 -and $aborted.Length -eq 0 -and $checks.Count -eq 28) {
  Write-Host "LIVE STOP PASS ($($checks.Count) checks)"
  exit 0
}
Write-Host "LIVE STOP FAIL：$failed 项断言失败"
if ($aborted.Length -gt 0) { Write-Host "  排练中途停下：$aborted" }
if ($checks.Count -ne 28) { Write-Host "  只跑了 $($checks.Count) 项断言（应为 28 项）" }
exit 1
