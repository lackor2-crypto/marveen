# marvin-code-worker -- the Windows half of the VS Code Claude Code bridge.
#
# WHAT IT DOES
#   1. Discovers the Claude Code sessions on this machine by reading
#      %USERPROFILE%\.claude\projects\<encoded-cwd>\<session>.jsonl AND every
#      installed WSL distro's own \\wsl.localhost\<distro>\home\*\.claude\projects
#      (see "WSL DISCOVERY" below), and reports them to Marveen (project alias
#      -> sessionId + workspace path).
#   2. Claims one queued task at a time from Marveen.
#   3. Runs the EXISTING session headless:
#        claude.exe -p --resume <sessionId> --output-format json
#      (or, for a WSL-side session, `wsl.exe -d <distro> -- claude ...` -- see
#      "WSL DISCOVERY")
#      in the project's own folder, so the conversation history, the project
#      knowledge and the workspace context are all the ones that session already
#      has. No --fork-session, no --session-id: nothing new is created.
#   4. Posts the result back. Marveen sends the short Telegram ping from there,
#      programmatically -- no model is asked to summarise anything.
#
# WSL DISCOVERY (kartya c795a495)
#   A VS Code Claude Code EGY WSL Remote ablakban is futhat -- ekkor a `claude`
#   folyamat NEM ezen a Windows gepen fut, hanem a WSL disztribucion BELUL, es a
#   transcriptje a disztribucio SAJAT fajlrendszereben keletkezik
#   (`~/.claude/projects/`), SOHA nem a fenti %USERPROFILE% alatt. A regi
#   felderites ezert soha nem latta ezeket a beszelgeteseket -- Boss szavaival
#   "nem lat oda". A WSL fajlrendszer viszont a Windows oldalrol UNC-uton ERHETO
#   EL (`\\wsl.localhost\<distro>\...`), ezt bejarva a felderites ugyanugy
#   megtalalja oket, mint a windowsos mappakat -- lasd Get-WslDistros,
#   ConvertFrom-WslUncPath, ConvertTo-WslUncPath es Get-ProjectsSources.
#   A vegrehajtaskor (Invoke-CodeTask) egy WSL-es feladatot NEM ez a gep futtat
#   -- a `wsl.exe -d <distro> --cd <posix-ut> -- claude ...` inditja a linuxos
#   `claude`-ot a sajat disztribucion belul.
#
# WHY THE WORKER POLLS INSTEAD OF LISTENING
#   Marveen runs in WSL and cannot reach Windows: /mnt/c and /mnt/d return EIO on
#   this machine and there is no passwordless sudo to remount them. The reverse
#   works (Windows -> 127.0.0.1:<port> -> WSL, and \\wsl.localhost for files), so
#   all traffic is OUTBOUND from here. Nothing listens on Windows: no port, no
#   firewall rule, nothing reachable from the network.
#
# NO GUI AUTOMATION: no AutoHotKey, no mouse, no keystrokes, no clipboard, no
# window focus. This is a plain CLI child process.

[CmdletBinding()]
param(
  [string]$BaseUrl = 'http://127.0.0.1:3420',
  [string]$TokenPath = '\\wsl.localhost\Ubuntu\home\boss\marveen\store\.dashboard-token',
  [string]$Token = '',
  [int]$PollSeconds = 3,
  [int]$DiscoverSeconds = 60,
  # HARD CEILING for one task. Until 2026-09-29 this was the ONLY limit (3600 s,
  # wall clock), and it killed productive work: measured on task d98f6284, the
  # transcript was written continuously for the full hour (942 rows, the largest
  # gap 266 s) and the run was cut mid-edit. What a stuck run looks like is
  # SILENCE, not length -- that is `TaskIdleSeconds` below. This ceiling only
  # catches a run that stays busy forever.
  [int]$TaskTimeoutSeconds = 14400,
  # Kill a task whose transcript has not grown for this long. A Claude Code tool
  # call is capped at 10 minutes, so 30 minutes of silence is not work.
  [int]$TaskIdleSeconds = 1800,
  [switch]$Once,
  [switch]$DiscoverOnly,
  # #433: 'chat' = the chat lane. A second process next to the main worker that
  # claims ONLY Workbench chat tasks, so a chat message no longer waits behind a
  # long development task (one worker runs one task at a time). It does no
  # discovery and no self-update; it answers folder browse requests (the main
  # lane is slow at that while a task runs). The main worker starts it and
  # restarts it after an update (Start-ChatLane).
  [string]$Lane = '',
  # #998: chat lane number. Lane 1 is kept running; a higher one is opened when a
  # typed message waits because every lane is busy, and leaves after 10 idle minutes.
  [int]$Slot = 1,
  # #1005: serve ONE programmer only (the project alias shown on its dashboard card). Such a worker has its own
  # state folder, log, mutex and chat lanes, so it runs next to the shared worker and the other project workers.
  # Empty = the shared worker, which takes every project that has no worker of its own.
  [string]$Project = ''
)

$ErrorActionPreference = 'Stop'
# A SAJAT verzioja. A szkript a felhasznalo gepen egy MASOLATBAN fut, es egy
# elavult masolat nem hibazik: nemaan regi adatot kuld. Ezert megy fel minden
# felderitesi korrel, es ezert veti ossze Marveen a repoban levo fajlbol
# kiolvasott vart verzioval (src/web/code-worker-version.ts). Ha itt valtozik
# valami, amit a szervernek is tudnia kell, EZT A SORT is emelni kell.
$script:WorkerVersion = '2026-12-04.1'
$script:HostId = $env:COMPUTERNAME
if (-not $script:HostId) { $script:HostId = 'windows' }
$script:Project = $Project.Trim()
$script:ProjectKey = $script:Project -replace '[^A-Za-z0-9._-]', '_'
if ($script:Project) { $script:HostId = $script:HostId + '#' + $script:Project }

$script:StateDir = Join-Path $env:LOCALAPPDATA 'marvin-code-worker'
if ($script:Project) { $script:StateDir = Join-Path $script:StateDir ('p-' + $script:ProjectKey) }
if (-not (Test-Path $script:StateDir)) { New-Item -ItemType Directory -Force -Path $script:StateDir | Out-Null }

# Where the bridge is: remembered per worker, so the scheduled task only has to name the project (`schtasks /tr`
# is short) and a restart cannot fall back to the defaults. The token itself is never written here.
$script:BridgeFile = Join-Path $script:StateDir 'bridge.json'
$script:GivenBridge = @{}
foreach ($k in 'BaseUrl', 'TokenPath') { if ($PSBoundParameters.ContainsKey($k)) { $script:GivenBridge[$k] = $PSBoundParameters[$k] } }
try {
  $saved = $null
  if (Test-Path -LiteralPath $script:BridgeFile) { $saved = Get-Content -Raw -Encoding UTF8 -LiteralPath $script:BridgeFile | ConvertFrom-Json }
  if (-not $script:GivenBridge.ContainsKey('BaseUrl') -and $saved.BaseUrl) { $BaseUrl = [string]$saved.BaseUrl }
  if (-not $script:GivenBridge.ContainsKey('TokenPath') -and $saved.TokenPath) { $TokenPath = [string]$saved.TokenPath }
  if ($script:GivenBridge.Count -gt 0) {
    [System.IO.File]::WriteAllText($script:BridgeFile, (@{ BaseUrl = $BaseUrl; TokenPath = $TokenPath } | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false)))
  }
} catch { Write-Host ('bridge.json: ' + $_.Exception.Message) }

# The command line of a further copy of this worker (chat lane, restart after an update): the same project and
# bridge. Start-Process joins the list with spaces, so values are quoted here.
function Get-SelfArguments {
  param([string[]]$Extra = @())
  $list = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"{0}"' -f $PSCommandPath))
  if ($script:Project) { $list += @('-Project', ('"{0}"' -f $script:Project)) }
  foreach ($k in $script:GivenBridge.Keys) { $list += @(('-' + $k), ('"{0}"' -f $script:GivenBridge[$k])) }
  if ($Token) { $list += @('-Token', ('"{0}"' -f $Token)) }
  return $list + $Extra
}

# #1005: the request bodies name the project, so the bridge hands this worker that project's tasks only.
function Add-WorkerProject {
  param([hashtable]$Body)
  if ($script:Project) { $Body['project'] = $script:Project }
  return $Body
}
$script:LogFile = Join-Path $script:StateDir 'worker.log'

# The login `claude.exe` runs under (the e-mail in %USERPROFILE%\.claude.json), sent with every claim: the
# bridge keeps a "limit reached" note per login and drops it the moment the login is another one (Boss, 2026-10-13:
# a note of the previous account kept the queue waiting after a re-login). Empty = not readable, never a guess.
function Get-ClaudeLogin {
  try {
    $f = Join-Path $env:USERPROFILE '.claude.json'
    if (-not (Test-Path $f)) { return '' }
    $j = Get-Content -Raw -Encoding UTF8 $f | ConvertFrom-Json
    $e = [string]$j.oauthAccount.emailAddress
    if ($e) { return $e.Trim() }
  } catch { }
  return ''
}

function Write-Log {
  param([string]$Message, [string]$Level = 'INFO')
  $line = '{0} [{1}] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Level, $Message
  Write-Host $line
  try {
    # Keep the log from growing without bound: past ~2 MB, start over.
    if ((Test-Path $script:LogFile) -and ((Get-Item $script:LogFile).Length -gt 2MB)) {
      Move-Item -Force $script:LogFile ($script:LogFile + '.1')
    }
    Add-Content -Path $script:LogFile -Value $line -Encoding UTF8
  } catch { }
}

# ---- auth ---------------------------------------------------------------

function Get-BridgeToken {
  if ($Token) { return $Token.Trim() }
  if ($env:MARVEEN_DASHBOARD_TOKEN) { return $env:MARVEEN_DASHBOARD_TOKEN.Trim() }
  if (Test-Path $TokenPath) { return ((Get-Content -Path $TokenPath -Raw).Trim()) }
  throw "No dashboard token: pass -Token, set MARVEEN_DASHBOARD_TOKEN, or make $TokenPath readable"
}

function Send-BridgeRequest {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string]$Method = 'GET',
    $Body = $null,
    [string]$RawBody = $null,
    [Parameter(Mandatory = $true)][string]$Bearer
  )
  $headers = @{ Authorization = 'Bearer ' + $Bearer }
  $uri = $BaseUrl.TrimEnd('/') + $Path
  if ($RawBody -or $null -ne $Body) {
    # RawBody is for shapes ConvertTo-Json cannot be trusted with (see
    # Publish-Sessions and the one-element array trap).
    $jsonBody = if ($RawBody) { $RawBody } else { $Body | ConvertTo-Json -Depth 12 -Compress }
    # PS 5.1 sends strings as ISO-8859-1 by default, which mangles every accented
    # character on the way in. Bytes + explicit charset keeps UTF-8 intact.
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($jsonBody)
    return Invoke-RestMethod -Uri $uri -Method $Method -Headers $headers -Body $bytes -ContentType 'application/json; charset=utf-8' -TimeoutSec 120
  }
  return Invoke-RestMethod -Uri $uri -Method $Method -Headers $headers -TimeoutSec 120
}

# The HTTP status of a failed Invoke-RestMethod, or 0 when there was no answer
# (refused, timeout). PS 5.1 carries it on a WebException's HttpWebResponse,
# PS 7 on an HttpResponseException's HttpResponseMessage; both expose
# .Response.StatusCode, which casts to the number.
function Get-BridgeHttpStatus {
  param($ErrorRecord)
  try {
    $resp = $ErrorRecord.Exception.Response
    if ($null -ne $resp -and $null -ne $resp.StatusCode) { return [int]$resp.StatusCode }
  } catch { }
  return 0
}

# 401 = the dashboard no longer accepts the token this process read at start.
# Kartya #415 (2026-09-27): the token was replaced under a running worker, and
# every heartbeat and result POST bounced until the lease expired and the task
# went back to the queue -- at 03:05 the bridge stood still for the same reason.
# The token lives in a file this worker can read again, so on 401 it does, and
# tries ONCE more with the fresh value. The fresh value is kept only if that
# retry gets through: a file caught mid-damage must not replace a token that
# still works (the next 401 reads the file again anyway).
function Invoke-Bridge {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [string]$Method = 'GET',
    $Body = $null,
    [string]$RawBody = $null
  )
  try {
    return Send-BridgeRequest -Path $Path -Method $Method -Body $Body -RawBody $RawBody -Bearer $script:BridgeToken
  } catch {
    $first = $_
    if ((Get-BridgeHttpStatus $first) -ne 401) { throw }
    $fresh = ''
    try { $fresh = [string](Get-BridgeToken) } catch { $fresh = '' }
    # Nothing new to try: the same token would earn the same 401.
    if (-not $fresh -or $fresh -eq $script:BridgeToken) { throw $first }
    Write-Log ('401 a hidtol ({0}) -- a token-fajlban mas token all, egyszer ujraprobalom azzal' -f $Path) 'WARN'
    $answer = Send-BridgeRequest -Path $Path -Method $Method -Body $Body -RawBody $RawBody -Bearer $fresh
    $script:BridgeToken = $fresh
    if ($script:Life) { $script:Life.Token = $fresh }
    Write-Log 'az uj tokennel sikerult, mostantol azt hasznalom' 'WARN'
    return $answer
  }
}

# ---- session discovery ---------------------------------------------------

function Get-ClaudeProjectsDir {
  $dir = Join-Path $env:USERPROFILE '.claude\projects'
  if (Test-Path $dir) { return $dir }
  return $null
}

# ---- WSL felderites (kartya c795a495) ------------------------------------
#
# A telepitett WSL disztribuciok listaja. A `wsl.exe -l -q` kimenete UTF-16LE-
# ben erkezik es null-bajtokkal tarkitott PowerShell 5.1 alatt -- ezt kezzel
# kell tisztitani, kulonben egyetlen nev sem fog egyezni semmivel (a szellem-
# karakterek a String-osszehasonlitast is elrontjak).
function Get-WslDistros {
  try {
    $raw = & wsl.exe -l -q 2>$null
  } catch {
    return @()
  }
  if (-not $raw) { return @() }
  $names = New-Object System.Collections.ArrayList
  foreach ($line in @($raw)) {
    $clean = ([string]$line -replace "`0", '').Trim()
    if ($clean) { [void]$names.Add($clean) }
  }
  return $names.ToArray()
}

# `\\wsl.localhost\Ubuntu\home\boss\marveen` -> @{ Distro='Ubuntu'; Posix='/home/boss/marveen' }
# `$null`, ha az utvonal nem ilyen alaku (windowsos vagy meghajtobetus ut).
# #1055: the conversation-size ceiling for a task run. The dashboard sends the
# number (`autocompactTokens`); it is passed only to a claude that knows the
# flag, because an unknown flag would fail every task. A failed --help is not
# remembered, so one bad moment does not switch the ceiling off for good.
$script:AutocompactSupport = @{}
function Get-AutocompactArg($Wsl, $Tokens) {
  $n = 0
  if (-not [int]::TryParse([string]$Tokens, [ref]$n) -or $n -lt 100000) { return '' }
  $key = if ($Wsl) { 'wsl:' + $Wsl.Distro } else { 'windows' }
  if (-not $script:AutocompactSupport.ContainsKey($key)) {
    try {
      $help = if ($Wsl) {
        & wsl.exe -d $Wsl.Distro --shell-type login -- claude --help | Out-String
      } else {
        & (Resolve-ClaudeExe) --help | Out-String
      }
      if ([string]::IsNullOrWhiteSpace($help)) { throw 'claude --help gave no output' }
      $script:AutocompactSupport[$key] = $help.Contains('--autocompact')
    } catch {
      Write-Log ("could not ask claude whether it knows --autocompact: {0}" -f $_.Exception.Message) 'WARN'
      return ''
    }
  }
  if ($script:AutocompactSupport[$key]) { return ' --autocompact ' + $n }
  return ''
}

function ConvertFrom-WslUncPath {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
  if ($Path -notmatch '^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(\\.*)?$') { return $null }
  $distro = $Matches[1]
  $rest = if ($Matches[2]) { ($Matches[2] -replace '\\', '/') } else { '/' }
  return @{ Distro = $distro; Posix = $rest }
}

# @{ Distro='Ubuntu'; Posix='/home/boss/marveen' } -> `\\wsl.localhost\Ubuntu\home\boss\marveen`
# A forditott irany a ConvertFrom-WslUncPath-hoz: a transcript SAJAT (POSIX)
# cwd-jet kell UNC-alakra hoznunk, mielott jelentjuk vagy Test-Path-eljuk --
# a windowsos oldal (dashboard, Test-DispatchableWorkspace) csak azt ismeri fel.
function ConvertTo-WslUncPath {
  param([string]$Distro, [string]$Posix)
  $winPart = ($Posix.TrimStart('/')) -replace '/', '\'
  return '\\wsl.localhost\' + $Distro + '\' + $winPart
}

# Minden forras, ahonnan session-transcript szarmazhat: a sajat Windows
# .claude\projects, PLUSZ minden telepitett WSL disztribucio minden
# felhasznalojanak .claude\projects mappaja, UNC-uton (`\\wsl.localhost\...`).
#
# MIERT UNC ES NEM `wsl.exe` HIVAS FAJLONKENT: a `\\wsl.localhost\<distro>\...`
# sima Windows-fajlrendszer-muveletkent viselkedik (Test-Path, Get-ChildItem),
# es a disztribucio elerese automatikusan elinditja azt, ha epp allt -- ez a 9P
# fajlrendszer dokumentalt, szokasos viselkedese. Ez gyorsabb es megbizhatobb,
# mint percenkent uj `wsl.exe` folyamatot inditani minden transcript-fajlhoz.
#
# `*` = barmelyik user home-ja -- nem talalgatjuk a felhasznalonevet, a
# Get-ChildItem wildcard-glob mindet bejarja, amelyik alatt tenyleg letezik a
# `.claude\projects` mappa.
function Get-ProjectsSources {
  $out = New-Object System.Collections.ArrayList
  $winDir = Get-ClaudeProjectsDir
  if ($winDir) { [void]$out.Add(@{ Path = $winDir; Distro = $null }) }
  foreach ($distro in (Get-WslDistros)) {
    $pattern = '\\wsl.localhost\' + $distro + '\home\*\.claude\projects'
    try {
      foreach ($hit in (Get-ChildItem -Path $pattern -Directory -ErrorAction SilentlyContinue)) {
        [void]$out.Add(@{ Path = $hit.FullName; Distro = $distro })
      }
    } catch { }
  }
  return $out.ToArray()
}

# The transcript's own `cwd` field is the authority on which folder a session
# belongs to -- the directory name is a lossy encoding (accents become dashes),
# so `d--T-zsde-...` and `d--Tozsde-...` can both exist for the same drive.
#
# The TITLE is read in the same pass, because a session id tells the owner
# nothing: picking between `3cfe9212` and `877ffe44` is not a choice a human
# can make. The transcript carries `{"type":"ai-title","aiTitle":"..."}` -- the
# very caption VS Code prints on the tab -- and the first user message is the
# fallback for a conversation too young to have been titled yet.
# ---- #425: discovery must never stop the executor ------------------------
#
# Measured 2026-09-27 (worker.log + powershell.exe timing): a discovery pass
# took ~7 minutes, and the loop ran it BEFORE asking for work. Between two
# tasks the executor therefore sat idle 7-8 minutes (10:45:09 -> 10:54:46,
# 11:08:50 -> 11:16:54, ...), and since it neither claimed nor heartbeat in
# that time, the dashboard called it offline. Get-OpenSessionIds alone took
# 37.9 s: 470 leftover session files in the WSL ~/.claude/sessions, each read
# over the \\wsl.localhost share on every pass.
#
# Two fixes live here:
#  - a per-file cache: a file whose size and mtime did not change is not read
#    again (session json, transcript head, transcript tail);
#  - Test-WorkWaiting: discovery asks for work every $ClaimDuringDiscoverySec.
#    A claimed task is parked in $script:PendingTask and discovery stops at
#    once; the loop runs the task before anything else.
$script:FileCache = @{}
$script:PendingTask = $null
$script:LastDiscoveryClaim = Get-Date
$script:ClaimDuringDiscoverySec = 15
$script:DiscoveryInterrupted = 'MARVIN-DISCOVERY-INTERRUPTED'
# While a task runs, discovery (it also runs from the task's wait loop) must
# not claim a second task -- it keeps THIS task's lease alive instead.
$script:InTaskId = $null
$script:InTaskRunSessionId = $null
$script:IsChatLane = ($Lane -eq 'chat')
$script:SlotSuffix = $(if ($Slot -gt 1) { '-' + $Slot } else { '' })
$script:AliveFile = Join-Path $script:StateDir $(if ($script:IsChatLane) { 'alive-chat' + $script:SlotSuffix + '.txt' } else { 'alive.txt' })
$script:LastExtraLaneStart = [DateTime]::MinValue
$script:ExtraLaneIdleSec = 600
$script:ChatAliveFile = Join-Path $script:StateDir 'alive-chat.txt'
$script:LastChatLaneCheck = [DateTime]::MinValue
$script:LastAlive = [DateTime]::MinValue
# A worker that wrote no sign of life for this long is taken over by the next
# scheduled start (see the entry section).
$script:StallTakeoverSec = 180

# Sign of life on disk, at most every 10 s: "<pid> <utc ticks>". The next
# scheduled start reads it to tell a busy worker from a stuck one.
function Update-Alive {
  # The main thread's own progress, read by the life thread below.
  if ($script:Life) { $script:Life.MainBeat = (Get-Date).ToUniversalTime().Ticks }
  if (((Get-Date) - $script:LastAlive).TotalSeconds -lt 10) { return }
  $script:LastAlive = Get-Date
  try { [System.IO.File]::WriteAllText($script:AliveFile, ('{0} {1}' -f $PID, (Get-Date).ToUniversalTime().Ticks)) } catch { }
  Start-ChatLane
}

# THE LIFE THREAD (TG 2468, measured 2026-10-06).
#
# The sign of life above is written by the MAIN thread, which also runs the
# discovery pass: one cold pass reads hundreds of files over \\wsl.localhost and
# measured 40 s to more than 4.5 minutes while a development task loaded WSL.
# During that time nothing wrote the sign of life, and nothing sent the task's
# heartbeat either. The next scheduled start (every 5 minutes) then read "no
# sign of life for 180+ s", declared this worker stuck and killed it -- the
# worker.log holds 123 such take-overs since 2026-10-02 (56 on 10-05). When one
# hit a running task, the task lost its heartbeat, the lease ran out, and every
# kill burnt one of the task's 3 attempts: "worker stopped responding after 3
# attempt(s)" for a task that was doing fine.
#
# A separate runspace now writes the sign of life and the running task's
# heartbeat on its own clock. It stops vouching when the main thread itself has
# made no progress for $script:LifeMaxStallSec, so a really hung worker is still
# taken over -- only a SLOW one is no longer mistaken for a dead one.
$script:Life = $null
$script:LifeMaxStallSec = 1200
function Start-LifeThread {
  if ($DiscoverOnly) { return }
  $script:Life = [hashtable]::Synchronized(@{
    Stop = $false; TaskId = $null; RunSession = $null; Token = $script:BridgeToken; StopTask = $false
    MainBeat = (Get-Date).ToUniversalTime().Ticks
  })
  $rs = [runspacefactory]::CreateRunspace()
  $rs.Open()
  $ps = [powershell]::Create()
  $ps.Runspace = $rs
  [void]$ps.AddScript({
    param($L, $AliveFile, $BaseUrl, $HostId, $MaxStall)
    $lastBeat = [DateTime]::MinValue
    while (-not $L.Stop) {
      try {
        $nowTicks = (Get-Date).ToUniversalTime().Ticks
        $stall = ([TimeSpan]::new($nowTicks - [int64]$L.MainBeat)).TotalSeconds
        if ($stall -lt $MaxStall) {
          [System.IO.File]::WriteAllText($AliveFile, ('{0} {1}' -f $PID, $nowTicks))
          $tid = $L.TaskId
          if ($tid -and ((Get-Date) - $lastBeat).TotalSeconds -ge 45) {
            $lastBeat = Get-Date
            $body = @{ host = $HostId; runSessionId = $L.RunSession } | ConvertTo-Json -Compress
            $bytes = [System.Text.Encoding]::UTF8.GetBytes($body)
            # Plain HttpWebRequest, not Invoke-RestMethod: the 401 re-read lives in Invoke-Bridge (main thread);
            # a rejected token here just means this beat is skipped and the main thread's own beat carries on.
            $req = [System.Net.HttpWebRequest]::Create($BaseUrl.TrimEnd('/') + '/api/code/tasks/' + $tid + '/heartbeat')
            $req.Method = 'POST'
            $req.Timeout = 20000
            $req.ContentType = 'application/json; charset=utf-8'
            $req.Headers.Add('Authorization', 'Bearer ' + $L.Token)
            $req.ContentLength = $bytes.Length
            $st = $req.GetRequestStream(); $st.Write($bytes, 0, $bytes.Length); $st.Close()
            $resp = $req.GetResponse()
            # #774: the owner took this run back -- the main loop kills claude.exe on its next tick.
            $rd = New-Object System.IO.StreamReader($resp.GetResponseStream())
            if ($rd.ReadToEnd() -match '"stop"\s*:\s*true') { $L.StopTask = $true }
            $rd.Close(); $resp.Close()
          }
        }
      } catch { }
      Start-Sleep -Seconds 5
    }
  }).AddArgument($script:Life).AddArgument($script:AliveFile).AddArgument($BaseUrl).AddArgument($script:HostId).AddArgument($script:LifeMaxStallSec)
  [void]$ps.BeginInvoke()
}

# #433: the main worker keeps the chat lane running. Called from Update-Alive,
# which also runs during a long task, so the lane is (re)started even while the
# main worker is busy. Checked at most every 60 s; a lane with a fresh sign of
# life is left alone, and a duplicate start exits silently on its own mutex.
function Start-ChatLane {
  if ($script:IsChatLane -or $DiscoverOnly -or $Once) { return }
  if (((Get-Date) - $script:LastChatLaneCheck).TotalSeconds -lt 60) { return }
  $script:LastChatLaneCheck = Get-Date
  try {
    if (Test-Path -LiteralPath $script:ChatAliveFile) {
      $parts = ([System.IO.File]::ReadAllText($script:ChatAliveFile)).Trim().Split(' ')
      $age = ((Get-Date).ToUniversalTime() - [DateTime]::new([int64]$parts[1], [DateTimeKind]::Utc)).TotalSeconds
      if ($age -lt 60) { return }
    }
    Start-Process -FilePath 'powershell.exe' -WindowStyle Minimized -ArgumentList (Get-SelfArguments -Extra @('-Lane', 'chat'))
    Write-Log 'chat lane: elinditva (a chat-uzenet nem all be a fejlesztesi feladat moge)'
  } catch {
    Write-Log ('chat lane: az inditas nem sikerult: ' + $_.Exception.Message) 'WARN'
  }
}

# #998: a typed message waits although a lane polls every few seconds, so every
# lane is busy. Open the lowest numbered lane that shows no sign of life; a
# duplicate start exits on its own mutex. One start per 20 s per process.
function Start-ExtraChatLane {
  param($Reply)
  if ($DiscoverOnly -or $Once) { return }
  if (-not $Reply -or [int]$Reply.ownerWaiting -le 0) { return }
  if (((Get-Date) - $script:LastExtraLaneStart).TotalSeconds -lt 20) { return }
  $script:LastExtraLaneStart = Get-Date
  try {
    $n = 1
    while ($true) {
      $name = if ($n -gt 1) { 'alive-chat-' + $n + '.txt' } else { 'alive-chat.txt' }
      $file = Join-Path $script:StateDir $name
      if (-not (Test-Path -LiteralPath $file)) { break }
      $parts = ([System.IO.File]::ReadAllText($file)).Trim().Split(' ')
      if (((Get-Date).ToUniversalTime() - [DateTime]::new([int64]$parts[1], [DateTimeKind]::Utc)).TotalSeconds -ge 60) { break }
      $n++
    }
    Start-Process -FilePath 'powershell.exe' -WindowStyle Minimized -ArgumentList (Get-SelfArguments -Extra @('-Lane', 'chat', '-Slot', $n))
    Write-Log ('chat lane {0}: elinditva (egy beirt uzenet var, minden sav foglalt)' -f $n)
  } catch {
    Write-Log ('chat lane: a tovabbi sav inditasa nem sikerult: ' + $_.Exception.Message) 'WARN'
  }
}

function Get-CachedFileValue {
  param($File, [string]$Kind, [scriptblock]$Compute)
  $key = $Kind + '|' + $File.FullName
  $stamp = '{0}|{1}' -f $File.Length, $File.LastWriteTimeUtc.Ticks
  $hit = $script:FileCache[$key]
  if ($hit -and $hit.Stamp -eq $stamp) { return $hit.Value }
  $value = & $Compute
  $script:FileCache[$key] = @{ Stamp = $stamp; Value = $value }
  return $value
}

function Test-WorkWaiting {
  Update-Alive
  # -DiscoverOnly promises "discover, take no task" (docs/code-bridge.md). It
  # runs before the one-worker mutex, next to the real worker, and nothing on
  # its path catches the discovery interrupt: a claim here would lease a task,
  # die with the interrupt, and leave the task stuck for LEASE_MS at the cost
  # of one of its attempts (#425 verification).
  if ($DiscoverOnly) { return }
  if ($null -ne $script:PendingTask) { throw $script:DiscoveryInterrupted }
  if (((Get-Date) - $script:LastDiscoveryClaim).TotalSeconds -lt $script:ClaimDuringDiscoverySec) { return }
  $script:LastDiscoveryClaim = Get-Date
  if ($null -ne $script:InTaskId) {
    try {
      $hb = Invoke-Bridge -Path ('/api/code/tasks/' + $script:InTaskId + '/heartbeat') -Method 'POST' -Body @{ host = $script:HostId; runSessionId = $script:InTaskRunSessionId }
      if ($hb -and $hb.stop) { $script:StopTaskRequested = $true }
      Start-ExtraChatLane -Reply $hb
    } catch { }
    return
  }
  $claim = $null
  try {
    $claim = Invoke-Bridge -Path '/api/code/tasks/claim' -Method 'POST' -Body (Add-WorkerProject @{ host = $script:HostId; workerVersion = $script:WorkerVersion; account = (Get-ClaudeLogin) })
  } catch { return }
  if ($claim -and $claim.browseRequests) { Invoke-BrowseRequests -Requested $claim.browseRequests }
  Start-ExtraChatLane -Reply $claim
  if ($claim -and $claim.task) {
    $script:PendingTask = $claim
    throw $script:DiscoveryInterrupted
  }
}

function Read-TranscriptInfo {
  param([string]$Path, [int]$MaxLines = 200)
  $info = @{ cwd = $null; title = $null }
  $reader = $null
  try {
    $reader = New-Object System.IO.StreamReader($Path, [System.Text.Encoding]::UTF8)
    $firstUser = $null
    for ($i = 0; $i -lt $MaxLines; $i++) {
      $line = $reader.ReadLine()
      if ($null -eq $line) { break }
      if ($line.Length -lt 2) { continue }

      if (-not $info.cwd -and $line -match '"cwd"') {
        try {
          $obj = $line | ConvertFrom-Json
          if ($obj.cwd) { $info.cwd = [string]$obj.cwd }
        } catch { }
      }
      # A LEGUTOLSO cim nyer, nem az elso. Boss, 2026-08-23: "mellesleg a neve
      # sem egyezik! mert nezd meg a marvinban az van hogy ... a vscode ugynok
      # kartya tesztelese. es a vscode ban pedig csak vscode ugynok tesztelese."
      # Merve ugyanabban a transcriptben: a 12. sor "VS Code ugynok kartya
      # tesztelese", a 13. sortol vegig "VS Code ugynok tesztelese" -- a
      # beszelgetes ATNEVEZODOTT, es a regi kod az ELSO cimnel megallt.
      if ($line -match '"ai-title"') {
        try {
          $obj = $line | ConvertFrom-Json
          if ($obj.aiTitle) { $info.title = [string]$obj.aiTitle }
        } catch { }
      }
      if (-not $firstUser -and $line -match '"type":"user"') {
        try {
          $obj = $line | ConvertFrom-Json
          $content = $obj.message.content
          # The content is an array of typed blocks in the normal case and a
          # bare string in the oldest transcripts -- handle both.
          if ($content -is [array]) {
            $content = ($content | Where-Object { $_.type -eq 'text' } | Select-Object -First 1).text
          }
          if ($content -and ($content -is [string])) {
            $firstUser = ($content -replace '\s+', ' ').Trim()
          }
        } catch { }
      }
      # A cwd az elso sorokban megvan, a cim viszont KESOBB is valtozhat, ezert
      # itt mar nem lepunk ki -- a $MaxLines sor vegigolvasasa a hatar. Az
      # atnevezes tipikusan a beszelgetes elejen tortenik (a Claude Code az
      # elso valaszok utan cimez), a kesobbi atnevezest a farok-olvasas fogja.
      if ($info.cwd -and $info.title -and $i -ge 60) { break }
    }
    if (-not $info.title -and $firstUser) {
      $info.title = if ($firstUser.Length -gt 80) { $firstUser.Substring(0, 80).TrimEnd() + '...' } else { $firstUser }
    }
  } catch {
    return $info
  } finally {
    if ($reader) { $reader.Dispose() }
  }
  # A beszelgetes a KESOBBIEKBEN is atnevezodhet, azt pedig az elso par szaz sor
  # nem arulja el. A fajl VEGET olvassuk meg hozza -- egy 15 MB-os transcriptbol
  # az utolso 256 KB-ot, nem az egeszet: percenkent, minden fulre az egesz fajl
  # vegigolvasasa mar merheto terheles lenne.
  try {
    $fs = [System.IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    try {
      $tailBytes = 262144
      if ($fs.Length -gt $tailBytes) { [void]$fs.Seek(-$tailBytes, 'End') }
      $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
      # Az elso sor a seek utan csonka lehet -- eldobjuk.
      if ($fs.Length -gt $tailBytes) { [void]$sr.ReadLine() }
      while ($null -ne ($line = $sr.ReadLine())) {
        if ($line -match '"ai-title"') {
          try {
            $obj = $line | ConvertFrom-Json
            if ($obj.aiTitle) { $info.title = [string]$obj.aiTitle }
          } catch { }
        }
      }
    } finally { $fs.Dispose() }
  } catch { }
  return $info
}

# How much context this conversation is using RIGHT NOW, in tokens.
#
# Boss, 2026-08-23: "meg kiiratni hogy jelenleg mennyi a token amit hasznlal.
# kontextus." The number is not something we estimate: every assistant line in
# the transcript carries the API's own `usage`, and the context size is
# `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` on the
# LAST one -- the same arithmetic Claude Code puts in its own status line.
#
# Read from the END: the first 200 lines say what the conversation was at
# birth, not what it is now. One bounded read of the last 1 MB, NOT
# `Get-Content -Tail` -- see the measurement inside the function.
#
# Returns $null, never 0, when there is nothing to measure (no assistant reply
# yet, unreadable file, older format). A live conversation never has 0 tokens,
# so 0 would be a lie the dashboard could not tell apart from a real reading.
# Ugyanaz a sor a MODELLT is elarulja (`message.model`, pl. `claude-opus-5`),
# ezert egy olvasasbol adjuk vissza mindkettot. Boss, 2026-08-23: "alul a
# beallitasok felett latom hogy claude code, de oda nem azt kellene tenni hogy
# a claude code on belul milyen modelt hasznlalunk?" -- de igen, es nem kell
# talalgatni: a beszelgetes sajat naploja megmondja.
#
# Mindket mezo $null lehet: az azt jelenti, hogy NEM LATUNK ODA.
function Read-TranscriptUsage {
  param([string]$Path, [int]$TailLines = 60)
  # A `lastActivity` a naplo SAJAT utolso idobelyege -- NEM a fajl mtime-ja.
  #
  # Boss, 2026-08-30: "nem a friss chatet latom a marveenban." Merve ugyanekkor
  # a Fejlesztes mappajaban: OT naplo mtime-ja ezredmasodpercre azonos volt
  # (1788044767588 es ...600), mikozben a tenyleges utolso uzenetuk 08-28
  # 11:00-tol 08-29 19:48-ig szort. Valami tomegesen hozzajuk nyult, es ettol a
  # "melyik a frissebb" sorrend ezen a csoporton belul veletlenszeru lett.
  #
  # A fajl mtime-ja azt meri, mikor NYULTAK a fajlhoz; a naplo utolso
  # idobelyege azt, mikor DOLGOZTAK vele. A feluleten a masodik a kerdes.
  # `$null` = nem talaltunk idobelyeget = NEM LATUNK ODA; a szerver ilyenkor
  # esik vissza az mtime-ra, es ezt kulon agon kezeli.
  $out = @{ tokens = $null; model = $null; lastActivity = $null }
  # NEM `Get-Content -Tail`. Merve 2026-10-06 a tulaj gepen: egy 2,1 MB-os
  # transcriptnel, aminek az utolso 60 soraban ket 611 KB-os sor allt (base64
  # kepernyokep egy tool-eredmenyben), a PowerShell 5.1 `Get-Content -Tail 60`
  # 189 MASODPERCIG tartott; ugyanennek a fajlnak a vegere ugro olvasas 0,35
  # mp. Az az egy fajl tobb mint $StallTakeoverSec-ig megallitotta a
  # felderitest, a kovetkezo utemezett inditas FELADAT KOZBEN leallitotta a
  # workert, es 2026-10-04 ota minden feladat haromszor futott le, majd
  # "worker stopped responding after 3 attempt(s)"-szel vegzodott.
  #
  # Ezert: EGY korlatos olvasas a fajl vegerol, ugyanugy, mint a
  # Read-TranscriptInfo farok-olvasasa. Az ablaknal hosszabb sor kiesik (nem
  # olvassuk vegig) -- a keresett, legfrissebb assistant-sor UTANA all.
  $lines = New-Object System.Collections.Generic.List[string]
  try {
    $fs = [System.IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
    try {
      $tailBytes = 1048576
      if ($fs.Length -gt $tailBytes) { [void]$fs.Seek(-$tailBytes, 'End') }
      $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
      # Az elso sor a seek utan csonka lehet -- eldobjuk.
      if ($fs.Length -gt $tailBytes) { [void]$sr.ReadLine() }
      while ($null -ne ($line = $sr.ReadLine())) {
        $lines.Add($line)
        if ($lines.Count -gt $TailLines) { $lines.RemoveAt(0) }
      }
    } finally { $fs.Dispose() }
  } catch {
    return $out
  }
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    $line = $lines[$i]
    if (-not $line) { continue }

    if ($null -eq $out.lastActivity -and $line -match '"timestamp"\s*:\s*"([^"]{10,40})"') {
      try {
        $ts = [DateTimeOffset]::Parse($Matches[1], [System.Globalization.CultureInfo]::InvariantCulture,
          [System.Globalization.DateTimeStyles]::RoundtripKind)
        $out.lastActivity = [int64]$ts.ToUnixTimeMilliseconds()
      } catch { }
    }

    if ($line -notmatch '"usage"') { continue }
    try {
      $obj = $line | ConvertFrom-Json
      $u = $obj.message.usage
      if (-not $u) { $u = $obj.usage }
      if (-not $u) { continue }
      $sum = 0
      foreach ($k in 'input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens') {
        $v = $u.$k
        if ($v -is [int] -or $v -is [long] -or $v -is [double]) { $sum += [int]$v }
      }
      if ($sum -gt 0) {
        $out.tokens = $sum
        if ($obj.message.model) { $out.model = [string]$obj.message.model }
        elseif ($obj.model) { $out.model = [string]$obj.model }
        # Nem lepunk ki azonnal: az idobelyeg meg hianyozhat, es ugyanezt a
        # tombot jarnank be ujra erte.
        if ($null -ne $out.lastActivity) { return $out }
      }
    } catch { }
  }
  return $out
}

# MELYIK BESZELGETES VAN TENYLEG NYITVA a VS Code-ban.
#
# Boss, 2026-08-23: "a vscode kartyan latok vagy 5 chat fulet. a vscode ban meg
# 2 van. (...) amit a vscode ban kitorolnek azt a maveen kartyaja se mutassa!"
#
# A transcript-fajlbol ez NEM derul ki: a bezart (es a feluleten torolt) ful
# `.jsonl`-je ott marad a lemezen (merve 2026-08-23: 20 fajl a Fejlesztes
# mappajaban, kozben 2 nyitott ful). A nyitott peldanyokat viszont a Claude Code
# maga nyilvantartja: `~/.claude/sessions/<pid>.json`, benne `sessionId`, `cwd`
# es `pid`.
#
# Ezek a fajlok TULELIK az osszeomlast, ezert a PID eleteben is meg kell
# gyozodni -- kulonben egy halott peldany orokre "nyitott fulnek" latszana.
# Ha a mappa nem letezik/nem olvashato, `$null` a valasz: olyankor NEM TUDJUK,
# mi van nyitva, es ezt a szerver mashogy kezeli, mint a "semmi nincs nyitva".
# EGY WSL DISZTRIBUCIO FUTO FOLYAMATAI, egyetlen hivasbol.
#
# A windowsos `Get-Process` a linux PID-eket NEM latja: kulon PID-nevter. Ezert
# a WSL-oldali ellenorzes `wsl.exe`-n megy -- de NEM PID-enkent (az percenkent
# tucatnyi uj folyamat lenne), hanem EGY `ps` hivassal disztronkent, es a
# valaszt hasheljuk. `$null` = nem tudtuk megnezni (nem indult el a disztro,
# nincs `ps`): ez MAS, mint az ures lista, es a hivo kulon agon kezeli.
function Get-WslRunningPids {
  param([string]$Distro)
  try {
    $raw = & wsl.exe -d $Distro -- ps -eo pid=,comm= 2>$null
  } catch {
    return $null
  }
  if (-not $raw) { return $null }
  $map = @{}
  foreach ($line in @($raw)) {
    $clean = ([string]$line -replace "`0", '').Trim()
    if (-not $clean) { continue }
    # "  1234 node" -> pid + folyamatnev
    $m = [regex]::Match($clean, '^(\d+)\s+(\S+)$')
    if (-not $m.Success) { continue }
    $map[[int]$m.Groups[1].Value] = [string]$m.Groups[2].Value
  }
  if ($map.Count -eq 0) { return $null }
  return $map
}

# MELYIK BESZELGETES FUT -- a WINDOWS ES a WSL oldalon egyarant.
#
# Kartya c795a495 (negyedik kor). A felderitest kiterjesztettuk a WSL-re, de EZT
# a merest nem: a fuggveny csak a windowsos `%USERPROFILE%\.claude\sessions`-t
# olvasta, ezert MINDEN WSL-beli beszelgetes `live = $false`-nak latszott. Ennek
# ket kovetkezmenye volt a tulaj feluleten (merve 2026-09-13):
#   * a `repointStale` (elavult bekotes atallitasa) SOSEM teljesult, ezert a
#     kartya egy TEGNAPI, mar lezart beszelgetest mutatott (haiku) a MOSTANI,
#     epp futo helyett (opus) -- holott a tulaj kifejezetten azt kerte, hogy
#     "automatikusan az legyen jelolve amit a agent hasznal";
#   * a "most itt dolgozik" jelzes sosem gyulhatott ki WSL-beli munkanal.
#
# A WSL-ben ugyanaz a nyilvantartas all, mint Windowson:
# `~/.claude/sessions/<pid>.json` (sessionId + pid + cwd), UNC-n olvashato.
#
# A VISSZATERES ERTEKE STRUKTURA (`@{ Pid; Distro }`), nem puszta PID: a
# `Distro` nelkul egy WSL-PID-et kesobb windowsos PID-kent olnenk meg -- lasd a
# `Close-RequestedSessions` biztonsagi agat. `$null` tovabbra is azt jelenti,
# hogy NEM TUDTUK MEGNEZNI (se windowsos, se WSL-oldali forras).
function Get-OpenSessionIds {
  $open = @{}
  $sawAny = $false

  # --- Windows oldal (valtozatlan viselkedes) ---
  $dir = Join-Path $env:USERPROFILE '.claude\sessions'
  if (Test-Path -LiteralPath $dir) {
    $sawAny = $true
    foreach ($f in @(Get-ChildItem -LiteralPath $dir -Filter '*.json' -File -ErrorAction SilentlyContinue)) {
      $o = Get-CachedFileValue $f 'session' { try { Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json } catch { $null } }
      if (-not $o -or -not $o.sessionId -or -not $o.pid) { continue }
      # A PID ujrahasznosulhat, ezert a folyamat nevet is nezzuk: a Claude Code
      # node.exe vagy claude.exe alatt fut. Ennel tobbet ez a fajl nem arul el.
      $p = Get-Process -Id ([int]$o.pid) -ErrorAction SilentlyContinue
      if (-not $p) { continue }
      if ($p.ProcessName -notmatch '^(node|claude)$') { continue }
      # A PID-et is megjegyezzuk, nem csak azt, hogy nyitva van: enelkul a
      # feluletrol nem lehetne bezarni egy olyan beszelgetest, aminek a fulet a
      # VS Code-ban mar nem talalod (Boss, 2026-08-23).
      $open[[string]$o.sessionId] = @{ Pid = [int]$o.pid; Distro = $null }
    }
  }

  # --- WSL oldal ---
  foreach ($distro in (Get-WslDistros)) {
    $running = Get-WslRunningPids -Distro $distro
    # `$null` = nem lattunk oda ebbe a disztroba. Ilyenkor NEM allitunk semmit
    # az ottani beszelgetesekrol -- a "nem tudom" nem lehet "nem fut".
    if ($null -eq $running) { continue }
    $sawAny = $true
    $pattern = '\\wsl.localhost\' + $distro + '\home\*\.claude\sessions'
    try {
      foreach ($sdir in (Get-ChildItem -Path $pattern -Directory -ErrorAction SilentlyContinue)) {
        foreach ($f in @(Get-ChildItem -LiteralPath $sdir.FullName -Filter '*.json' -File -ErrorAction SilentlyContinue)) {
          Test-WorkWaiting
          $o = Get-CachedFileValue $f 'session' { try { Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json } catch { $null } }
          if (-not $o -or -not $o.sessionId -or -not $o.pid) { continue }
          $lpid = [int]$o.pid
          if (-not $running.ContainsKey($lpid)) { continue }
          # Ugyanaz a nev-ellenorzes, mint Windowson: a PID ujrahasznosul.
          if ([string]$running[$lpid] -notmatch '^(node|claude)$') { continue }
          $open[[string]$o.sessionId] = @{ Pid = $lpid; Distro = $distro }
        }
      }
    } catch { }
  }

  if (-not $sawAny) { return $null }
  return $open
}

# ============================================================================
# NE OLVASD UJRA A VS CODE `state.vscdb`-JET. EZ AZ UT ZSAKUTCA.
#
# 2026-08-30-ig itt allt egy ~170 soros blokk, ami a
#   %APPDATA%\<VS Code>\User\workspaceStorage\<hash>\state.vscdb
#   -> ItemTable['agentSessions.model.cache']
# kulcsot olvasta winsqlite3-mal, es abbol adta a `vscodeOpen` mezot. A szerver
# ezt tekintette DONTONEK ("A VS CODE LISTAJA A DONTO", 2026-08-29).
#
# EZ A KULCS NEM ERRE VALO. Az Anthropic sajat hibajegye, claude-code#74894:
#   "agentSessions.model.cache in state.vscdb: Contains entries exclusively
#    from a different provider (openai-codex), with no Claude Code entries.
#    This is NOT a reliable source."
#   "the actual session index appears to live in extension-host memory and does
#    not get correctly rebuilt/rehydrated on reopen"
# A `memento/webviewView.claudeVSCodeSessionsList` kulcs sem session-lista,
# csak UI-allapot (ossze van-e csukva a panel).
#
# MERVE ITT, 2026-08-30 12:02-kor: a kulcs pontosan ket azonositot tartalmazott
# (be83a34f, 635961c4), mindketto utoljara 08-29-en dolgozott, es a KET EPPEN
# FUTO beszelgetes (pid 8664 es 16548) egyiket sem tartalmazta. A kartya ezert
# mutatott elavult sort, es ezert hianyzott rola az, amiben a tulajdonos eppen
# irt. Ugyanez a hiba jott vissza 12 koron at, valtakozva "tul keves" es "tul
# sok" alakban -- mert a forras volt rossz, nem a szuro.
#
# AMIT A FELHASZNALO LAT A PANELEN, AZT KIVULROL NEM LEHET MEGMERNI. Ezert a
# worker mostantol csak azt jelenti, ami TENYLEG merheto:
#   * `live` + `pid`      -- fut-e a folyamat (Get-OpenSessionIds);
#   * `lastActivity`      -- mikor dolgoztak vele utoljara (a naplo idobelyege).
# A "nyitott ful" fogalma szandekosan nincs tobbe. Ha valaki megis vissza
# akarja hozni: a tamogatott ut a Claude Code SessionStart/SessionEnd hookja
# (push, hivatalos), NEM a VS Code belso allapotfajlja.
# ============================================================================

# Not every transcript belongs to a project. A `claude` started in the home
# root, in C:\Windows\system32 (the default cwd of a shortcut) or in a temp
# folder leaves one behind just the same, and publishing those puts junk
# aliases like `lszl` or `system32` into /projects -- dispatchable, meaningless,
# and impossible to get rid of, because the next discovery pass re-adds them.
# A workspace that no longer exists is dropped for a harder reason: claude.exe
# cannot start there, so every task addressed to it would burn all 3 attempts
# before failing.
function Test-DispatchableWorkspace {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
  # Kartya c795a495 (masodik kor, elesben mert hiba): a Test-Path egy UNC-uton
  # (pl. \\wsl.localhost\...) NEM MINDIG "nem letezik"-et ad vissza -- ha a
  # tavoli vegpont (a WSL disztribucio) eppen nem valaszol, VALODI kivetelt
  # dob (UnauthorizedAccessException, "Access is denied"). Ez volt az EGYETLEN
  # nem-vedett hivas a fuggvenyben (a tobbi Test-Path/GetFullPath mar try/catch-
  # csel megy lejjebb), es egyetlen ilyen transcript-cwd MEGALLITOTTA A TELJES
  # felderitest: a worker minden 60 mp-es korben "loop error: Access is
  # denied"-del bukott el, es SOHA nem jutott el a sajat self-update-jeig sem
  # -- meresre kerult a felhasznalo gepen 2026-09-13-an, sor: 444. Egy elerhe-
  # tetlen workspace itt is csak annyit jelent, mint barhol mashol a fuggveny-
  # ben: nem cimezheto, nem tobb.
  try {
    if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return $false }
  } catch {
    return $false
  }

  # A WSL DISZTRIBUCIO GYOKERE NEM PROJEKT -- ugyanaz a szabaly, mint lejjebb a
  # windows-os home/WINDIR/meghajto-gyokerre. Kartya c795a495: a WSL-felderites
  # bekapcsolasa utan `\\wsl.localhost\Ubuntu\` bekerult a projektek koze
  # `ubuntu` neven (merve a tulaj feluleten 2026-09-13-an). Egy `claude` barhol
  # elindulhatott a disztro gyokereben; ettol meg az nem munkamappa.
  if ($Path -match '^\\\\wsl(?:\.localhost|\$)\\[^\\]+\\?$') { return $false }

  $full = ''
  try { $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\') } catch { return $false }

  # Exact-match roots: a project may live UNDER the home dir, but the home dir
  # itself is not a project.
  foreach ($root in @($env:USERPROFILE, $env:WINDIR, $env:SystemDrive)) {
    if ($root) {
      $r = ''
      try { $r = [System.IO.Path]::GetFullPath($root).TrimEnd('\') } catch { continue }
      if ($r -and ($full -ieq $r)) { return $false }
    }
  }

  # Skip the temp/Windows trees AND their own roots. The root check is not
  # theoretical: a headless `claude -p` started from %TEMP% itself lands its
  # cwd exactly ON the temp root, and a subtree-only test ("starts with
  # <temp>\") answers False for it -- which is how a bogus `temp` project
  # reached /projects on 2026-08-23. Measured, not guessed.
  $subtrees = @($env:WINDIR, $env:TEMP, $env:TMP, [System.IO.Path]::GetTempPath())
  foreach ($t in $subtrees) {
    if (-not $t) { continue }
    $tf = ''
    try { $tf = [System.IO.Path]::GetFullPath($t).TrimEnd('\') } catch { continue }
    if (-not $tf) { continue }
    if ($full -ieq $tf) { return $false }
    if ($full.StartsWith(($tf + '\'), [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
  }
  return $true
}

# One VS Code window can hold several Claude Code chat tabs, and each tab is a
# SEPARATE transcript in the same project folder. Reporting only the newest one
# (what this did until 2026-08-23) meant the owner could not even SEE the other
# conversations, let alone address one -- and "I see one tab" silently looked
# identical to "there is one tab".
#
# So: the newest usable transcript is still the PRIMARY one (it alone is
# registered as the project's session, so nothing about existing dispatch
# changes), and the rest ride along as addressable tabs.
$script:MaxTabsPerWorkspace = 10
$script:TabMaxAgeDays = 21

function Get-LocalSessions {
  $sources = @(Get-ProjectsSources)
  if ($sources.Count -eq 0) { return @() }
  # EGYETLEN nyitottsag-meres marad: fut-e a folyamat. Amit a felhasznalo a
  # panelen lat, azt kivulrol nem lehet megmerni -- lasd a `state.vscdb`
  # sirkovet fentebb. `$null` = nem tudtuk megnezni (nincs sessions mappa).
  $open = Get-OpenSessionIds
  $out = New-Object System.Collections.ArrayList
  $cutoff = (Get-Date).ToUniversalTime().AddDays(-$script:TabMaxAgeDays)
  foreach ($source in $sources) {
  $projectsDir = $source.Path
  $distro = $source.Distro
  foreach ($dir in (Get-ChildItem -Path $projectsDir -Directory -ErrorAction SilentlyContinue)) {
    Test-WorkWaiting
    # A transcript under ~2 KB is an aborted/empty session -- registering it as
    # "the project's session" would throw away the real conversation history.
    $files = @(Get-ChildItem -Path $dir.FullName -Filter '*.jsonl' -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Length -ge 2KB } |
      Sort-Object LastWriteTimeUtc -Descending)
    if ($files.Count -eq 0) { continue }

    # A projekt ELSODLEGES sessionje az legyen, amelyik tenyleg dolgozik: egy
    # tegnap befejezett beszelgetes lehet a legfrissebb FAJL, de a feladat nem
    # oda valo. Ket csoport, ebben a sorrendben:
    #   1. FUT a folyamata -- ide mehet feladat azonnal;
    #   2. minden mas.
    #
    # A csoportokon BELUL a fajl mtime-ja rendez. Ez szandekosan csak
    # eloszures: a mtime tomegesen atirodhat (lasd `Read-TranscriptUsage`),
    # ezert a MEGJELENITES sorrendjet nem ez adja, hanem a szerver a
    # `lastActivity` alapjan. Itt a mtime csak azt donti el, melyik 10 fajlt
    # nezzuk meg egyaltalan -- egy nagyvonalu meritest, nem a vegso sorrendet.
    if ($null -ne $open) {
      $g1 = @($files | Where-Object { $open.ContainsKey([System.IO.Path]::GetFileNameWithoutExtension($_.Name)) })
      $g2 = @($files | Where-Object { -not $open.ContainsKey([System.IO.Path]::GetFileNameWithoutExtension($_.Name)) })
      if ($g1.Count -gt 0) { $files = @($g1) + @($g2) }
    }

    $isPrimary = $true
    $kept = 0
    foreach ($f in $files) {
      # Fajlonkent is, nem csak mappankent: egy mappa akar 10+ transcriptje egy
      # hosszu menetben fut le, es kozben az eletjel nem avulhat el (2026-10-06).
      Test-WorkWaiting
      # Age cap applies to the EXTRA tabs only: the primary session stays
      # reportable however old it is, or a project untouched for a month would
      # drop out of /projects and every task addressed to it would fail.
      # A DARAB- ES KORHATAR A FUTO BESZELGETESEKRE NEM VONATKOZIK.
      #
      # Enelkul egy honapja elindult, de MA IS FUTO beszelgetes kiesne a jelentesbol, es
      # a kartyan pont az hianyozna, amit a felhasznalo eppen nez -- ugyanaz a
      # hiba masik okbol. A korlatok celja a lemezen felgyult REGI naplok
      # levagasa volt, nem az elo munkae.
      $sidName = [System.IO.Path]::GetFileNameWithoutExtension($f.Name)
      $isRunning = ($null -ne $open) -and $open.ContainsKey($sidName)
      if (-not $isPrimary -and -not $isRunning) {
        if ($kept -ge $script:MaxTabsPerWorkspace) { break }
        if ($f.LastWriteTimeUtc -lt $cutoff) { break }
      }
      $info = Get-CachedFileValue $f 'info' { Read-TranscriptInfo -Path $f.FullName }
      if (-not $info.cwd) { continue }
      # A WSL-ben futo Claude Code a SAJAT (POSIX) cwd-jet irja a transcriptbe
      # -- ezt kell UNC-alakra hoznunk, MIELOTT barmit ellenoriznenk vagy
      # jelentenenk rola, mert a Test-DispatchableWorkspace / dashboard mind a
      # windows-oldali (UNC vagy meghajtobetus) alakot varja.
      $reportedWorkspace = $info.cwd
      if ($distro) { $reportedWorkspace = ConvertTo-WslUncPath -Distro $distro -Posix $info.cwd }
      if (-not (Test-DispatchableWorkspace -Path $reportedWorkspace)) { continue }
      $sid = [System.IO.Path]::GetFileNameWithoutExtension($f.Name)
      # $null = nem tudtuk megnezni (nincs sessions mappa). A `$false` ezzel
      # szemben MERES: a beszelgetes folyamata NEM fut.
      $live = $null
      $sidPid = $null
      $sidDistro = $null
      if ($null -ne $open) {
        $live = [bool]$open.ContainsKey($sid)
        if ($live) {
          $sidPid = [int]$open[$sid].Pid
          # MELYIK DISZTROBAN fut. A leallitas ezen mulik: egy WSL-PID szamban
          # egybeeshet egy windowsos folyamateval, es a `Stop-Process` akkor egy
          # VELETLEN idegen folyamatot olne meg -- lasd Close-RequestedSessions.
          $sidDistro = $open[$sid].Distro
        }
      }
      $usage = Get-CachedFileValue $f 'usage' { Read-TranscriptUsage -Path $f.FullName }
      [void]$out.Add(@{
        workspacePath = $reportedWorkspace
        sessionId     = $sid
        live          = $live
        # A naplo SAJAT utolso idobelyege. `$null` = nem talaltunk ilyet (vagy
        # regi worker jelent) -- ilyenkor a szerver a mtime-ra esik vissza, es
        # NEM tesz ugy, mintha tudna a valodi idot.
        lastActivity  = $usage.lastActivity
        mtime         = [int64]([DateTimeOffset]$f.LastWriteTimeUtc).ToUnixTimeMilliseconds()
        title         = $info.title
        primary       = $isPrimary
        contextTokens = $usage.tokens
        model         = $usage.model
        pid           = $sidPid
        # Melyik WSL-disztroban fut ez a beszelgetes (`$null` = windowsos).
        # A bezaras-keres ezen mulik, es a szerver is ebbol tudja, hogy a PID
        # NEM windowsos PID.
        wslDistro     = $sidDistro
        # A NAPLO TELJES UTJA. Enelkul a vezerlopult nem tudna megmutatni a
        # beszelgetes TARTALMAT: Marveen a WSL-ben fut, a `.jsonl` a Windowson
        # van, es a projekt-mappa neve egy slug, amit kitalalni tippeles volna
        # (Boss, 2026-08-28: "miert csk mondja hogy megvan de nem mutatja
        # meg?"). Amit a gep MAR TUD, azt ne kelljen kikovetkeztetni.
        transcriptPath = $f.FullName
      })
      $kept++
      $isPrimary = $false
    }
  }
  }
  return $out.ToArray()
}

function Publish-Sessions {
  $sessions = @(Get-LocalSessions)
  $projectJson = if ($script:Project) { ',"project":' + ($script:Project | ConvertTo-Json -Compress) } else { '' }
  if (-not $sessions -or $sessions.Count -eq 0) {
    # Report the EMPTY list instead of staying silent. A worker that runs but
    # finds nothing is a completely different diagnosis from a worker that is
    # gone -- and returning here left the server's presence row holding the
    # session count of the last successful pass (COALESCE keeps it), so the
    # page would still claim "3 projects" while the executor found none.
    Write-Log 'no local Claude Code sessions found -- reporting empty list' 'WARN'
    $emptyBody = '{"host":' + ($script:HostId | ConvertTo-Json -Compress) + ',"workerVersion":' + ($script:WorkerVersion | ConvertTo-Json -Compress) + $projectJson + ',"sessions":[]}'
    try {
      Invoke-Bridge -Path '/api/code/sessions' -Method 'POST' -RawBody $emptyBody | Out-Null
    } catch {
      Write-Log ('empty session report failed: ' + $_.Exception.Message) 'WARN'
    }
    return
  }
  # ConvertTo-Json in PS 5.1 FLATTENS a one-element array into a bare object, so
  # a machine with exactly one project used to post `"sessions": {...}` and the
  # API answered 400. Building that one line by hand keeps it an array whatever
  # the count is. (The server tolerates both now, but the client should not be
  # the one relying on that.)
  $sessionsJson = '[' + (($sessions | ForEach-Object { $_ | ConvertTo-Json -Depth 6 -Compress }) -join ',') + ']'
  $body = '{"host":' + ($script:HostId | ConvertTo-Json -Compress) + ',"workerVersion":' + ($script:WorkerVersion | ConvertTo-Json -Compress) + $projectJson + ',"sessions":' + $sessionsJson + '}'
  $resp = Invoke-Bridge -Path '/api/code/sessions' -Method 'POST' -RawBody $body
  Write-Log ('sessions reported: ' + ($resp.registered -join ', '))
  Close-RequestedSessions -Requested $resp.closeSessions -Sessions $sessions
  Invoke-BrowseRequests -Requested $resp.browseRequests
}

# EGY BESZELGETES BEZARASA a vezerlopultrol.
#
# Boss, 2026-08-23: "a vscode ban nem tudom bezarni. mert nem latok ott semmit.
# tehat bezarni sem tudok semmit mar. valamiert az a rendszerben maradt."
#
# A szerver nem tud minket hivni (nincs nyitott portunk), ezert a kerest a
# jelentes VALASZA hozza. Amit leallitunk, azt a PID alapjan azonositjuk, es
# elotte MEGGYOZODUNK rola, hogy tenyleg az a beszelgetes fut alatta -- a PID
# ujrahasznosul, es egy tevedesbol kilott idegen folyamat sokkal rosszabb, mint
# egy vegre nem hajtott kattintas.
# MAPPA-TALLOZAS A VEZERLOPULT SZAMARA.
#
# Boss, 2026-09-12: "a gyokermappat kivalasztani kitallozva lehessen."
#
# A Marveen a WSL-ben fut, es ezen a gepen a `/mnt/c` bejarasa EIO-val all le --
# a szerver tehat NEM tudja maga felsorolni a Windows-mappakat. Mi itt futunk,
# ahol a mappak vannak, ezert a felsorolas a mi dolgunk. A kerest a jelentes
# valasza hozza (nincs nyitott portunk), az eredmenyt kulon POST viszi vissza.
#
# CSAK MAPPAKAT adunk vissza: munkamappat valasztunk, nem fajlt.
#
# A HIBAT SZO SZERINT kuldjuk el. Egy "nincs jogosultsag" es egy "nincs ilyen
# mappa" ket kulonbozo teendo; kitalalt ok rosszabb a semminel.
function Invoke-BrowseRequests {
  param($Requested)
  if (-not $Requested) { return }
  foreach ($r in @($Requested)) {
    if (-not $r -or -not $r.id) { continue }
    $reqPath = ''
    if ($r.path) { $reqPath = [string]$r.path }
    $entries = New-Object System.Collections.ArrayList
    $ok = $false
    $errText = $null
    $parent = $null
    try {
      if ([string]::IsNullOrWhiteSpace($reqPath)) {
        # KIINDULOPONT: a gep meghajtoi. Ezt sem gepelheti be senki, es a
        # `Get-PSDrive` csak a valoban letezoket adja vissza.
        foreach ($d in (Get-PSDrive -PSProvider FileSystem -ErrorAction Stop)) {
          $root = [string]$d.Root
          if ([string]::IsNullOrWhiteSpace($root)) { continue }
          [void]$entries.Add(@{ name = $root; path = $root; isRepo = $false })
        }
        $ok = $true
      } else {
        if (-not (Test-Path -LiteralPath $reqPath -PathType Container)) {
          throw ('Nincs ilyen mappa a vegrehajto gepen / No such folder on the executor machine: ' + $reqPath)
        }
        # -Force: the list below shows hidden folders (ProgramData, AppData), and
        # without it Get-Item answers "Could not find item" for them (#996).
        $parentItem = (Get-Item -LiteralPath $reqPath -Force -ErrorAction Stop).Parent
        if ($parentItem) { $parent = [string]$parentItem.FullName }
        foreach ($d in (Get-ChildItem -LiteralPath $reqPath -Directory -Force -ErrorAction Stop)) {
          # A rejtett/rendszer-mappak csak zajt adnanak a valasztashoz -- a
          # `.git` maga nem munkamappa. A `.`-tal kezdodoeket ezert kihagyjuk,
          # de a `.git` LETET jelezzuk: ebbol latszik, melyik a projekt gyokere.
          if ($d.Name.StartsWith('.')) { continue }
          $isRepo = $false
          try { $isRepo = Test-Path -LiteralPath (Join-Path $d.FullName '.git') } catch { $isRepo = $false }
          [void]$entries.Add(@{ name = $d.Name; path = $d.FullName; isRepo = $isRepo })
        }
        $ok = $true
      }
    } catch {
      $ok = $false
      $errText = $_.Exception.Message
    }
    # A PS 5.1 EGY elemu tombot csupasz objektumma lapit -- a szerver ilyenkor
    # nem listat kapna. Ezert a tombot kezzel epitjuk fel, barhany elemmel.
    $entriesJson = '[' + ((@($entries) | ForEach-Object { $_ | ConvertTo-Json -Depth 4 -Compress }) -join ',') + ']'
    $body = '{"ok":' + $(if ($ok) { 'true' } else { 'false' }) +
      ',"entries":' + $entriesJson +
      ',"parent":' + $(if ($parent) { ($parent | ConvertTo-Json -Compress) } else { 'null' }) +
      ',"error":' + $(if ($errText) { ($errText | ConvertTo-Json -Compress) } else { 'null' }) + '}'
    try {
      Invoke-Bridge -Path ('/api/code/browse-result/' + $r.id) -Method 'POST' -RawBody $body | Out-Null
      Write-Log ('browse answered: ' + $reqPath + ' (ok=' + $ok + ', n=' + $entries.Count + ')')
    } catch {
      Write-Log ('browse result POST failed: ' + $_.Exception.Message) 'WARN'
    }
  }
}

function Close-RequestedSessions {
  param($Requested, $Sessions)
  if (-not $Requested) { return }
  foreach ($sid in @($Requested)) {
    $sid = [string]$sid
    if (-not $sid) { continue }
    $row = @($Sessions | Where-Object { $_.sessionId -eq $sid }) | Select-Object -First 1
    if (-not $row -or -not $row.pid) {
      Write-Log ('close requested for ' + $sid + ' but no live pid is known') 'WARN'
      continue
    }
    # WSL-BELI BESZELGETES: A PID NEM WINDOWSOS PID.
    #
    # A ket rendszer PID-nevtere KULON: a linux 1234 es a windowsos 1234 ket
    # teljesen mas folyamat. Ha itt `Stop-Process`-t hivnank egy WSL-PID-re, egy
    # VELETLEN idegen windowsos folyamatot olnenk meg -- es a nev-ellenorzes sem
    # vedene meg, mert eppen lehet egy windowsos `node.exe` is azon a szamon.
    # Ezert a WSL-oldali leallitas a disztron BELUL tortenik.
    if ($row.wslDistro) {
      try {
        # A `kill -TERM` ugyanaz a szandek, mint a Stop-Process: kerd meg a
        # folyamatot, hogy alljon le. A `comm` ellenorzes a `Get-OpenSessionIds`
        # oldalan mar megtortent, amikor ezt a sort elo allapotunak jeloltuk.
        & wsl.exe -d ([string]$row.wslDistro) -- kill -TERM ([int]$row.pid) 2>$null | Out-Null
        Write-Log ('closed WSL session ' + $sid + ' (' + $row.wslDistro + ' pid ' + $row.pid + ')')
      } catch {
        Write-Log ('closing WSL ' + $sid + ' failed: ' + $_.Exception.Message) 'WARN'
      }
      continue
    }
    $p = Get-Process -Id ([int]$row.pid) -ErrorAction SilentlyContinue
    if (-not $p) {
      Write-Log ('close requested for ' + $sid + ': process ' + $row.pid + ' already gone')
      continue
    }
    if ($p.ProcessName -notmatch '^(node|claude)$') {
      Write-Log ('close requested for ' + $sid + ' but pid ' + $row.pid + ' is ' + $p.ProcessName + ' -- refusing') 'WARN'
      continue
    }
    try {
      Stop-Process -Id $p.Id -ErrorAction Stop
      Write-Log ('closed session ' + $sid + ' (pid ' + $p.Id + ')')
    } catch {
      Write-Log ('closing ' + $sid + ' failed: ' + $_.Exception.Message) 'WARN'
    }
  }
}

# ---- executing one task --------------------------------------------------

function Resolve-ClaudeExe {
  $cmd = Get-Command claude.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidate = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
  if (Test-Path $candidate) { return $candidate }
  throw 'claude.exe not found (not on PATH, not in %USERPROFILE%\.local\bin)'
}

# The permission mode arrives from the other side of the machine boundary and
# goes straight onto a command line. CODE_PERMISSION_MODE is validated when it
# is set from the dashboard, but a hand-edited .env is not checked anywhere --
# and 'acceptEdits --dangerously-skip-permissions' would be two arguments, not
# one. The executor validates what it is about to execute.
$script:ALLOWED_MODES = @('acceptEdits', 'bypassPermissions', 'default', 'plan')

function Invoke-CodeTask {
  param([Parameter(Mandatory = $true)]$Task, [string]$PermissionMode = 'acceptEdits', [string]$Model = '')

  if ($script:ALLOWED_MODES -notcontains $PermissionMode) {
    Write-Log ("unknown permission mode '{0}' -- falling back to acceptEdits" -f $PermissionMode) 'WARN'
    $PermissionMode = 'acceptEdits'
  }

  # MELYIK MODELLEL fusson ez a feladat (a hid `model` mezoje mondja meg).
  # URES = NEM adunk `--model` kapcsolot: olyankor a Claude Code sajat
  # valasztasa marad ervenyben, es nem irunk felul olyat, amirol nem kerdeztek
  # meg. A nev EGYENES a parancssorra kerul, ezert megszurjuk: csak az a
  # karakterkeszlet mehet at, amibol a modellnevek allnak (betu, szam, pont,
  # kotojel). Ami nem ilyen, azt eldobjuk es naplozzuk -- nem talalgatunk.
  $modelArg = ''
  $wantModel = ([string]$Model).Trim()
  if ($wantModel) {
    if ($wantModel -match '^[A-Za-z0-9._-]{1,64}$') {
      $modelArg = ' --model ' + $wantModel
    } else {
      Write-Log ("refusing suspicious model name '{0}' -- running with the default" -f $wantModel) 'WARN'
    }
  }

  $workspace = [string]$Task.workspacePath
  $sessionId = [string]$Task.sessionId
  if (-not (Test-Path $workspace)) { throw "workspace not found: $workspace" }

  # Every argument here is ASCII by construction (a uuid and two keywords).
  # Kartya 032aa826: startFresh = true azt jelenti, hogy a claim NEM talalt
  # bizonyitottan Marvin-sajat (korabban maga altal nyitott) beszelgetest a
  # projekthez, tehat NEM resume-elunk a felderites altal latott -- akar a
  # tulaj altal eppen kezzel hasznalt -- fulbe, hanem uj, ures beszelgetest
  # indit a CLI (`-p` --resume nelkul), pont ugy, mint a bizonyitottan mukodo
  # "/clear" ut a #48-as (Torles) gombnal.
  # Kartya 15e9476a (#276): a friss beszelgetes azonositojat MI adjuk ki
  # (`--session-id`), es a heartbeat visszakuldi a hidnak -- igy a dashboard
  # futas KOZBEN is azt a fult jeloli zolden, amiben a munka tenyleg folyik,
  # nem a claim-kori regit. Folytatasnal a futas helye maga a `$sessionId`.
  $runSessionId = if ($Task.startFresh) { [guid]::NewGuid().ToString() } else { $sessionId }
  $claudeArgs = if ($Task.startFresh) {
    '-p --session-id ' + $runSessionId + ' --output-format json --permission-mode ' + $PermissionMode + $modelArg
  } else {
    '-p --resume ' + $sessionId + ' --output-format json --permission-mode ' + $PermissionMode + $modelArg
  }

  # Kartya c795a495: ha a workspace egy WSL UNC-ut, a beszelgetes NEM windowsos
  # claude.exe alatt fut, hanem a WSL disztribucion belul -- a `wsl.exe` inditja
  # a linuxos `claude`-ot ott. A `--cd` a dokumentalt mod a linux-oldali
  # munkakonyvtar megadasara; a WorkingDirectory UNC-re allitasa csak tartalek,
  # arra az esetre, ha a `--cd` valamiert nem hatna egy regebbi wsl.exe-n.
  #
  # Kartya 88a84798 (merve 2026-09-13, VS Code kikapcsolva, eles teszt): a
  # `wsl.exe ... -- claude` belul egy `/bin/bash -c`-n fut, CSUPASZ, NEM-login
  # PATH-tal. A `claude` a legtobb telepitesen a `~/.local/bin`-ben ul (symlink),
  # amit a `~/.profile` ad a PATH-hoz -- azt viszont csak LOGIN shell forrasolja.
  # Enelkul a futtatas nemasan elhasal: `/bin/bash: line 1: claude: command not
  # found`, holott a felderites/claim mar sikerult. A `--shell-type login`
  # (dokumentalt wsl.exe kapcsolo) login shellben inditja a parancsot, igy a
  # felhasznalo SAJAT profile-ja allitja a PATH-t -- semmi beegetett ut. Merve:
  # a login shell stdout-ja ures marad, tehat nem rontja a `--output-format json`
  # kimenetet. NE vedd ki: nelkule a WSL-oldali sessionokbe NEM lehet feladatot
  # futtatni (a windowsos claude.exe agon nem kell, ott a PATH rendben van).
  $wsl = ConvertFrom-WslUncPath -Path $workspace
  $claudeArgs += Get-AutocompactArg $wsl $Task.autocompactTokens

  # The child is started DIRECTLY -- no cmd.exe, no .bat in between.
  # A batch file is read in the OEM codepage, so a user folder with an accented
  # letter (Laszlo with the accents) arrives mangled and the `cd` silently fails.
  # Measured: the run then hung forever with no output at all. Going straight to
  # the process API also keeps the prompt off the command line entirely -- it is
  # written to the child's stdin as UTF-8 bytes, so there is no quoting to get
  # wrong, no shell metacharacter to escape, and no command-line length limit.
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  if ($wsl) {
    $psi.FileName = 'wsl.exe'
    $psi.Arguments = '-d ' + $wsl.Distro + ' --cd "' + $wsl.Posix + '" --shell-type login -- claude ' + $claudeArgs
  } else {
    $psi.FileName = Resolve-ClaudeExe
    $psi.Arguments = $claudeArgs
  }
  $psi.WorkingDirectory = $workspace
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

  Write-Log ("running task {0} project={1} session={2}" -f $Task.id, $Task.project, $sessionId)
  $started = Get-Date
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()

  # Drain both pipes ASYNCHRONOUSLY. A synchronous ReadToEnd on one pipe while
  # the other fills up deadlocks the child, and a long Claude Code run produces
  # plenty on both.
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()

  $promptBytes = [System.Text.Encoding]::UTF8.GetBytes([string]$Task.prompt)
  $proc.StandardInput.BaseStream.Write($promptBytes, 0, $promptBytes.Length)
  $proc.StandardInput.BaseStream.Flush()
  $proc.StandardInput.Close()

  # Azonnali elso heartbeat: a hid ebbol tudja meg rogton, melyik fulben fut a
  # munka, nem csak 60 masodperc mulva.
  try {
    Invoke-Bridge -Path ('/api/code/tasks/' + $Task.id + '/heartbeat') -Method 'POST' -Body @{ host = $script:HostId; runSessionId = $runSessionId } | Out-Null
  } catch {
    Write-Log ('heartbeat failed: ' + $_.Exception.Message) 'WARN'
  }
  $lastBeat = Get-Date
  # A SESSION-JELENTES A FUTAS ALATT IS MEGY (Boss, 2026-09-19: "nem tudok
  # belenezni a chat ablakba, hogy mit dolgozik"). A fo ciklus EBBEN a
  # fuggvenyben all, amig a feladat fut, tehat eddig egy friss beszelgetes
  # (`--session-id`) csak a feladat VEGEN kerult be a fulek koze -- a
  # "dolgozik" gomb addig "nem latok oda"-t mutatott. Az elso jelentes ~10 mp
  # mulva megy (addigra a napló atlepi a 2 KB-os also hatart), utana
  # ugyanolyan surun, mint a fo ciklusban.
  $lastPublish = (Get-Date).AddSeconds(10 - $DiscoverSeconds)
  $timedOut = $false
  $timeoutReason = ''
  # Idle watch: the run's own transcript (`<runSessionId>.jsonl`) is appended
  # on every turn and tool result, so its LastWriteTime is the measured "last
  # sign of work". Located once (Windows + every WSL distro's projects dirs);
  # until it is found only the hard ceiling applies -- a transcript we cannot
  # see is "not looked at", never "idle".
  $projectSources = @()
  try { $projectSources = @(Get-ProjectsSources) } catch { }
  $transcript = $null
  $lastProbe = [datetime]::MinValue
  $lastActivity = $started
  $partialOffset = [long]0
  $partialHeld = ''
  $lastPartial = Get-Date
  $script:InTaskId = $Task.id
  $script:StopTaskRequested = $false
  if ($script:Life) { $script:Life.StopTask = $false; $script:Life.RunSession = $runSessionId; $script:Life.TaskId = $Task.id }
  $script:InTaskRunSessionId = $runSessionId
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds 2
    Update-Alive
    if (((Get-Date) - $lastBeat).TotalSeconds -ge 15) {
      $lastBeat = Get-Date
      try {
        $hb = Invoke-Bridge -Path ('/api/code/tasks/' + $Task.id + '/heartbeat') -Method 'POST' -Body @{ host = $script:HostId; runSessionId = $runSessionId }
        if ($hb -and $hb.stop) { $script:StopTaskRequested = $true }
        Start-ExtraChatLane -Reply $hb
      } catch {
        Write-Log ('heartbeat failed: ' + $_.Exception.Message) 'WARN'
      }
    }
    if (((Get-Date) - $lastPublish).TotalSeconds -ge $DiscoverSeconds) {
      $lastPublish = Get-Date
      try { Publish-Sessions } catch { Write-Log ('session report during task failed: ' + $_.Exception.Message) 'WARN' }
    }
    if ($transcript -and ((Get-Date) - $lastPartial).TotalSeconds -ge 15) {
      $lastPartial = Get-Date
      try {
        $np = Read-NewAssistantText -Path $transcript -Offset $partialOffset -Since $started -Held $partialHeld
        $partialOffset = [long]$np.offset
        $partialHeld = [string]$np.held
        if ($np.text) {
          Invoke-Bridge -Path ('/api/code/tasks/' + $Task.id + '/partial') -Method 'POST' -Body @{ text = [string]$np.text } | Out-Null
        }
      } catch {
        Write-Log ('partial report failed: ' + $_.Exception.Message) 'WARN'
      }
    }
    if (((Get-Date) - $lastProbe).TotalSeconds -ge 30) {
      $lastProbe = Get-Date
      if (-not $transcript) {
        foreach ($src in $projectSources) {
          try {
            $hit = Get-ChildItem -Path (Join-Path $src.Path ('*\' + $runSessionId + '.jsonl')) -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($hit) { $transcript = $hit.FullName; break }
          } catch { }
        }
      }
      if ($transcript) {
        try {
          $w = (Get-Item -LiteralPath $transcript -ErrorAction Stop).LastWriteTime
          if ($w -gt $lastActivity) { $lastActivity = $w }
        } catch { }
      }
    }
    if ($script:StopTaskRequested -or ($script:Life -and $script:Life.StopTask)) {
      # #774: the owner took the review back on the Approvals page; free the executor now.
      $timedOut = $true
      $timeoutReason = 'stopped by the owner (taken back on the dashboard)'
    } elseif ($transcript -and ((Get-Date) - $lastActivity).TotalSeconds -gt $TaskIdleSeconds) {
      $timedOut = $true
      $timeoutReason = "no progress for $TaskIdleSeconds s (transcript silent) -- stopped"
    } elseif (((Get-Date) - $started).TotalSeconds -gt $TaskTimeoutSeconds) {
      $timedOut = $true
      $timeoutReason = "timed out after $TaskTimeoutSeconds s (hard limit)"
    }
    if ($timedOut) {
      Write-Log ("task {0}: {1} -- killing" -f $Task.id, $timeoutReason) 'ERROR'
      try { $proc.Kill() } catch { }
      break
    }
  }
  $script:InTaskId = $null
  $script:StopTaskRequested = $false
  if ($script:Life) { $script:Life.TaskId = $null; $script:Life.StopTask = $false }
  $script:InTaskRunSessionId = $null
  try { $proc.WaitForExit(15000) | Out-Null } catch { }

  $durationMs = [int]((Get-Date) - $started).TotalMilliseconds
  $stdout = ''
  $stderr = ''
  try { $stdout = $stdoutTask.Result } catch { }
  try { $stderr = $stderrTask.Result } catch { }
  $exitCode = -1
  try { $exitCode = $proc.ExitCode } catch { }
  $proc.Dispose()

  $payload = @{ ok = $true; durationMs = $durationMs }
  $parsed = $null
  if ($stdout -and $stdout.Trim()) {
    try { $parsed = $stdout | ConvertFrom-Json } catch { $parsed = $null }
  }

  if ($parsed -and ($parsed.PSObject.Properties.Name -contains 'result')) {
    $payload.result = [string]$parsed.result
    if (($parsed.PSObject.Properties.Name -contains 'is_error') -and $parsed.is_error) {
      $payload.ok = $false
      # The CLI's own sentence is the real reason ("You've hit your session
      # limit, resets 3:10am"); the bare generic line hid it on every list.
      $why = ([string]$parsed.result).Trim()
      if ($why.Length -gt 300) { $why = $why.Substring(0, 300) }
      $payload.error = if ($why) { 'Claude Code reported an error: ' + $why } else { 'Claude Code reported an error' }
    }
    if ($parsed.PSObject.Properties.Name -contains 'total_cost_usd') { $payload.costUsd = [double]$parsed.total_cost_usd }
    if ($parsed.PSObject.Properties.Name -contains 'num_turns') { $payload.numTurns = [int]$parsed.num_turns }
    # MELYIK BESZELGETESBEN VEGZODOTT A FUTAS.
    #
    # Merve 2026-08-26-an, ket futassal ugyanabban a mappaban:
    #   `-p --resume <id> "Mondd: korte"` -> session_id UGYANAZ (folytatas)
    #   `-p --resume <id> "/clear"`       -> session_id UJ      (uj, ures beszelgetes)
    # A kimenet session_id-je pontosan akkor valtozik, amikor a beszelgetes
    # tenylegesen atvaltott -- ez nem kovetkeztetes, hanem a CLI sajat jelentese.
    #
    # Enelkul a Torles gomb SEMMIT nem ert el: uj, ures beszelgetest nyitott,
    # de arrol csak a mappa-bejarasbol lehetett tudni, azt viszont a 2 KB-os also
    # hatar (lasd fentebb) kiszurte -- egy frissen kiuritett beszelgetes ~1,8 KB.
    # Igy a projekt a REGI beszelgetesen maradt, a kovetkezo feladat is oda ment,
    # a felulet kozben sikert jelentett.
    if ($parsed.PSObject.Properties.Name -contains 'session_id') { $payload.resultSessionId = [string]$parsed.session_id }
  } else {
    # No parsable JSON: report the raw tail so the failure is diagnosable from
    # Telegram instead of silently coming back empty.
    $payload.ok = $false
    $tail = $stderr
    if (-not $tail) { $tail = $stdout }
    if (-not $tail) {
      if ($timedOut) { $tail = $timeoutReason }
      else { $tail = "claude.exe produced no output (exit $exitCode)" }
    }
    if ($tail.Length -gt 1500) { $tail = $tail.Substring($tail.Length - 1500) }
    $payload.error = $tail
  }
  return $payload
}

# ---- folyamatos valasz (#498) --------------------------------------------
#
# Boss (2026-10-07): a Telegramrol inditott feladat kozben is lassa a valaszt,
# ne csak a vegen. A futo beszelgetes naploja (`<runSessionId>.jsonl`) minden
# asszisztens-szoveget soronkent kiir; ezt olvassuk be `$Offset` bajttol, es
# CSAK a futas inditasa utani (`$Since`, UTC) asszisztens-szovegeket adjuk
# vissza. A felig kiirt utolso sort nem dolgozzuk fel: az offset a legutolso
# teljes sor vegere mutat. A `--output-format json` kimenet NEM valtozik, igy a
# vegeredmeny utja ugyanaz marad.
#
# A LEGUTOLSO szoveget visszatartjuk (`held`), amig egy ujabb asszisztens-sor
# nem jon utana: a futas vegso valasza a naplo utolso asszisztens-szovege, es
# azt a befejezo uzenet amugy is teljes egeszeben elviszi. Merve 2026-10-08
# (Windows PowerShell 5.1, szintetikus naplo): visszatartas nelkul a vegso
# valasz reszlegeskent is kiment, ha a 15 mp-es kor a kiiras es a kilepes koze
# esett (a ciklus a 2 mp-es alvas UTAN olvas, a Stop hookok is ott futnak), es
# Telegramon ketszer jott meg. A sub-agens (`isSidechain`) szovege nem a
# tulajdonosnak szol, az sem megy ki.
#
# A naplo egy sora lehet hosszabb a 4 MB-os olvasasnal (beolvasott kep):
# merve, az ilyen sornal az offset orokre 0-n ragadt, es a feladat hatralevo
# reszeben egy reszleges valasz sem ment ki. Az ilyen sort atlepjuk -- kep,
# nem asszisztens-szoveg. Egy folytatott (resume) beszelgetes naploja tobb
# tiz MB korabbi elozmeny is lehet: ezt egy hivasban, 4 MB-onkent olvassuk
# vegig, nem 15 mp-enkent 4 MB-ot.
function Read-NewAssistantText {
  param([string]$Path, [long]$Offset, [datetime]$Since, [string]$Held = '')
  $out = @{ text = ''; offset = $Offset; held = $Held }
  $fs = $null
  try {
    $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    $sinceUtc = $Since.ToUniversalTime()
    $parts = New-Object System.Collections.Generic.List[string]
    $pending = $Held
    $buf = New-Object byte[] (4MB)
    $pos = $Offset
    $rounds = 0
    while ($pos -lt $fs.Length -and $rounds -lt 16) {
      $rounds++
      [void]$fs.Seek($pos, [System.IO.SeekOrigin]::Begin)
      $n = $fs.Read($buf, 0, $buf.Length)
      if ($n -le 0) { break }
      $lastNl = [Array]::LastIndexOf($buf, [byte]10, $n - 1)
      if ($lastNl -lt 0) {
        if ($n -eq $buf.Length) { $pos += $n; continue }
        break
      }
      $pos += $lastNl + 1
      $chunk = [System.Text.Encoding]::UTF8.GetString($buf, 0, $lastNl + 1)
      foreach ($line in ($chunk -split "`n")) {
        if ($line -notmatch '"type"\s*:\s*"assistant"') { continue }
        try {
          $o = $line | ConvertFrom-Json
          if ($o.type -ne 'assistant' -or $o.isSidechain) { continue }
          if ($o.timestamp) {
            $ts = ([datetime]$o.timestamp).ToUniversalTime()
            if ($ts -lt $sinceUtc) { continue }
          }
          # A newer assistant line proves the held text was not the last word.
          if ($pending) { $parts.Add($pending); $pending = '' }
          $texts = New-Object System.Collections.Generic.List[string]
          $hasTool = $false
          foreach ($b in @($o.message.content)) {
            if ($b.type -eq 'text' -and $b.text -and ([string]$b.text).Trim()) { $texts.Add(([string]$b.text).Trim()) }
            elseif ($b.type -eq 'tool_use') { $hasTool = $true }
          }
          if ($texts.Count -gt 0) {
            $t = ($texts -join "`n`n")
            if ($hasTool) { $parts.Add($t) } else { $pending = $t }
          }
        } catch { }
      }
    }
    $out.offset = $pos
    $out.text = ($parts -join "`n`n")
    $out.held = $pending
  } catch {
    # A transcript we cannot read is "not looked at", never an error for the task.
  } finally {
    if ($fs) { $fs.Dispose() }
  }
  return $out
}

# ---- onfrissites ---------------------------------------------------------
#
# Boss, 2026-08-26: "miert kell ezt a usernek eljatszania? miert nem lehet ezt
# automatan megcsinalni?"
#
# A PowerShell az INDULASKOR beolvasott kodot futtatja: a fajl felulirasa egy
# mar futo peldanyra nincs semmilyen hatassal. Ezert volt eddig ket kezi lepes
# egy frissites (letoltes + ujrainditas), es amig a masodik el nem hangzott, a
# regi peldany nemaan regi adatot kuldott -- 2026-08-23-an pontosan ez adta a
# rossz beszelgetes-cimeket. A rendszer TUDTA a hibat es ki is irta, csak a
# javitas egyetlen szereploje a tulajdonos volt.
#
# Amit ez a fuggveny NEM tesz meg, szandekosan:
#  - nem cserel futo feladat kozben: a hivo csak akkor hivja, ha nem kapott
#    taskot, tehat a csere soha nem szakit felbe egy futo Claude-hivast;
#  - nem hisz el barmit: a szkriptet a sajat Marveenjetol tolti (loopback +
#    token), es CSAK akkor cserel, ha a letoltott szovegben allo verziojeloles
#    pontosan az, amit a szerver vart. Egy csonka vagy felresiklott letoltes
#    igy nem tudja lecserelni a mukodo peldanyt.
#
# A visszateres $true = "lecsereltem a fajlt, ki kell lepni". Maga a kilepes es
# az ujrainditas NEM itt tortenik: a mutexet eloszor el kell engedni, kulonben
# az uj peldany azonnal masodiknak latszik es kilep. Ezert csak jelzunk.
function Invoke-SelfUpdate {
  param([string]$Expected)

  # Ures/hianyzo vart verzio = "nem latok oda" (ebben a telepitesben nincs meg
  # a szkript, amibol a szerver olvasna). Ez NEM ugyanaz, mint "elavult", es
  # nem szabad frissitesnek olvasni: abbol vegtelen kor lenne.
  if ([string]::IsNullOrWhiteSpace($Expected)) { return $false }
  if ($Expected -eq $script:WorkerVersion) { return $false }

  $self = $PSCommandPath
  if ([string]::IsNullOrWhiteSpace($self)) {
    Write-Log 'self-update: nem tudom, melyik fajlbol futok, ezert nem cserelek' 'ERROR'
    return $false
  }

  Write-Log ("self-update: a futo peldany {0}, a hid {1}-t var -- frissitek" -f $script:WorkerVersion, $Expected) 'WARN'

  try {
    $fresh = [string](Invoke-Bridge -Path '/api/code/worker-script?file=ps1')
  } catch {
    # A halo: ha a letoltes nem megy, MARADUNK a regin. Egy elavult, de futo
    # worker tobbet er egy nem letezonel -- es a dashboard sora tovabbra is
    # szol rola.
    Write-Log ('self-update: a letoltes nem sikerult, maradok a regin: ' + $_.Exception.Message) 'ERROR'
    return $false
  }

  # Ket fuggetlen ellenorzes, mert a ketto mas hibat fog meg: a hossz a csonka
  # valaszt (proxy, megszakadt kapcsolat), a verziojeloles pedig azt, hogy
  # tenyleg AZT kaptuk, amit a szerver igert.
  if ($fresh.Length -lt 5000) {
    Write-Log ('self-update: a letoltott szkript gyanusan rovid ({0} karakter), nem cserelek' -f $fresh.Length) 'ERROR'
    return $false
  }
  $pattern = 'WorkerVersion\s*=\s*''([^'']{1,40})'''
  $m = [regex]::Match($fresh, $pattern)
  if (-not $m.Success -or $m.Groups[1].Value -ne $Expected) {
    $got = if ($m.Success) { $m.Groups[1].Value } else { '(nincs benne verziojeloles)' }
    Write-Log ("self-update: a letoltott szkript {0}, de {1}-t vartam -- nem cserelek" -f $got, $Expected) 'ERROR'
    return $false
  }

  try {
    # A regi peldany megmarad egy masolatban. Nem a visszaallashoz kell (azt az
    # ujratoltes elvegzi), hanem ahhoz, hogy egy elrontott frissites utan
    # legyen mit MEGNEZNI -- mi ment el.
    Copy-Item -Force -LiteralPath $self -Destination ($self + '.bak-selfupdate')
    # Eloszor melle irunk, aztan egy lepesben a helyere mozgatunk: ha az iras
    # kozben all meg a gep, a MUKODO fajl marad a helyen, nem egy fel szkript.
    # Per process: the shared and the project workers update the same file.
    $tmp = '{0}.{1}.new' -f $self, $PID
    [System.IO.File]::WriteAllText($tmp, $fresh, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -Force -LiteralPath $tmp -Destination $self
  } catch {
    Write-Log ('self-update: a fajlcsere nem sikerult, maradok a regin: ' + $_.Exception.Message) 'ERROR'
    return $false
  }

  Write-Log ("self-update: {0} kiirva, kilepek es ujraindulok" -f $Expected) 'WARN'
  return $true
}

# ---- main loop -----------------------------------------------------------

function Start-WorkerLoop {
  $lastDiscover = [DateTime]::MinValue
  $lastWork = Get-Date
  while ($true) {
    Update-Alive
    try {
      # #425: work FIRST. A task parked by discovery runs now; otherwise ask.
      # Discovery only runs when there is nothing to do, and it keeps asking
      # for work itself (Test-WorkWaiting), so a task never waits behind it.
      $claim = $null
      if ($null -ne $script:PendingTask) {
        $claim = $script:PendingTask
        $script:PendingTask = $null
      } else {
        $claimBody = Add-WorkerProject @{ host = $script:HostId; workerVersion = $script:WorkerVersion; account = (Get-ClaudeLogin) }
        if ($script:IsChatLane) { $claimBody['lane'] = 'chat' }
        $claim = Invoke-Bridge -Path '/api/code/tasks/claim' -Method 'POST' -Body $claimBody
      }
      # The chat lane never runs discovery or self-update: its only tasks are
      # chat tasks. When the bridge expects a newer script it exits once idle;
      # the main worker (already updated) starts the fresh copy within a minute.
      if ($script:IsChatLane -and $claim -and -not $claim.task) {
        $exp = [string]$claim.expectedWorkerVersion
        if (-not [string]::IsNullOrWhiteSpace($exp) -and $exp -ne $script:WorkerVersion) {
          Write-Log ('chat lane: elavult ({0} != {1}), kilepek, a fo worker ujrainditja' -f $script:WorkerVersion, $exp) 'WARN'
          return
        }
      }
      # A csere pillanata: van kapcsolat a hiddal, es epp NINCS futo feladat.
      # Ha most cserelunk, semmi nem szakad felbe. Ha van task, a frissites var
      # a kovetkezo ures korre -- harom masodperc mulva ujra itt vagyunk.
      #
      # A FELDERITES ELOTT, nem utana. Ketszer mert eset (2026-09-13 es
      # 2026-10-04..06): egy beragado felderites miatt a worker SOHA nem jutott
      # el a sajat frissiteseig, tehat a hibat javito uj szkriptet sem tudta
      # letolteni.
      if ($claim -and -not $claim.task) {
        if (Invoke-SelfUpdate -Expected ([string]$claim.expectedWorkerVersion)) {
          $script:RestartAfterExit = $true
          return
        }
      }
      if ((-not $script:IsChatLane) -and (-not $claim -or -not $claim.task) -and ((Get-Date) - $lastDiscover).TotalSeconds -ge $DiscoverSeconds) {
        $lastDiscover = Get-Date
        $script:LastDiscoveryClaim = Get-Date
        try {
          Publish-Sessions
        } catch {
          if ([string]$_.Exception.Message -ne $script:DiscoveryInterrupted) { throw }
          Write-Log 'discovery paused: a task arrived, running it first'
          continue
        }
      }
      # A TALLOZAS A GYORS CSATORNAN.
      #
      # Eddig a keres csak a percenkenti session-jelentes valaszan fert fel,
      # tehat egy mappara kattintas utan a felulet akar 60 masodpercig pergett
      # (eles meres 2026-09-12, `worker.log`). Ez a ciklus 3 masodpercenkent
      # fut, tehat a valasz is ennyi. A ketszeres kiszolgalas artalmatlan: a
      # szerver az elso valasz utan `answeredAt`-et allit.
      #
      # A jelentes agan SZANDEKOSAN benne marad ugyanez: ha a claim-hivas
      # barmiert elakad, a tallozas akkor sem hal meg -- csak lassabb lesz.
      # BOTH lanes (#996): while the main lane runs a task it reports only about
      # once a minute, so a request expired before pickup; the idle chat lane
      # asks every few seconds. A request answered twice is harmless.
      if ($claim -and $claim.browseRequests) {
        Invoke-BrowseRequests -Requested $claim.browseRequests
      }
      if ($claim -and $claim.task) {
        $mode = 'acceptEdits'
        if ($claim.permissionMode) { $mode = [string]$claim.permissionMode }
        # Ures = a hid nem ir elo modellt; a CLI sajat valasztasa marad.
        $model = ''
        if ($claim.model) { $model = [string]$claim.model }
        $result = $null
        try {
          $result = Invoke-CodeTask -Task $claim.task -PermissionMode $mode -Model $model
        } catch {
          $result = @{ ok = $false; error = ('worker error: ' + $_.Exception.Message) }
          Write-Log ('task failed: ' + $_.Exception.Message) 'ERROR'
        }
        # Name ourselves in the result too. It is what lets the server stamp
        # worker presence on a completed job, and what lets it refuse a result
        # from a worker whose lease was already handed to someone else.
        $result['host'] = $script:HostId
        try {
          Invoke-Bridge -Path ('/api/code/tasks/' + $claim.task.id + '/result') -Method 'POST' -Body $result | Out-Null
          Write-Log ("task {0} reported back (ok={1})" -f $claim.task.id, $result.ok)
        } catch {
          # The lease reaper re-queues it; losing the result is better than
          # losing the task.
          Write-Log ('result POST failed: ' + $_.Exception.Message) 'ERROR'
        }
        if ($Once) { return }
        $lastWork = Get-Date
        continue
      }
      if ($Once) { Write-Log 'no queued task'; return }
      Start-ExtraChatLane -Reply $claim
      if ($script:IsChatLane -and $Slot -gt 1 -and ((Get-Date) - $lastWork).TotalSeconds -ge $script:ExtraLaneIdleSec) {
        Write-Log ('chat lane {0}: tetlen, kilep' -f $Slot)
        return
      }
    } catch {
      Write-Log ('loop error: ' + $_.Exception.Message) 'WARN'
      Start-Sleep -Seconds 5
    }
    Start-Sleep -Seconds $PollSeconds
  }
}

# ---- entry ---------------------------------------------------------------

$script:BridgeToken = Get-BridgeToken
Write-Log ("worker starting host={0} base={1} lane={2}" -f $script:HostId, $BaseUrl, $(if ($script:IsChatLane) { 'chat' } else { 'main' }))

if ($DiscoverOnly) {
  Publish-Sessions
  return
}

# One worker per machine and project (#1005): two would both claim tasks and run two CLIs against
# the same session at once.
#
# A MASODIK PELDANY KILEPESE NEM HIBA -- ES 2026-08-26 OTA NEM IS RITKASAG.
# Az utemezett feladat mostantol otpercenkent ujraindit (`/sc minute /mo 5`),
# hogy egy elhalt worker magatol visszajojjon; a mutex teszi artalmatlanna.
# Vagyis a TIPIKUS nap ugy nez ki, hogy 287 inditas azonnal kilep itt, es egy
# fut. WARN-kent naplozva ez naponta 287 riasztonak latszo sor lenne, ami
# pontosan azt fedne el, amiert a naplo van. Ezert ez az ag NEMA.
#
# Amit ezzel nem vesztunk el: hogy fut-e worker, nem ebbol tudjuk, hanem a
# szivverésbol -- a dashboard `code_bridge_dead` jelzese a WORKER_STALE_MS
# alapjan meri. A csend itt tehat "minden rendben", nem "nem latok oda".
$mutexName = 'Global\MarvinCodeWorker' + $(if ($script:Project) { '.p.' + $script:ProjectKey } else { '' }) + $(if ($script:IsChatLane) { '.chat' + $(if ($Slot -gt 1) { '.' + $Slot } else { '' }) } else { '' })
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$script:HaveMutex = $false
try { $script:HaveMutex = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $script:HaveMutex = $true }
if (-not $script:HaveMutex) {
  # #425: a running worker that wrote no sign of life for $StallTakeoverSec is
  # stuck, not busy (a busy one writes every 10 s, also during a task). Take
  # over instead of leaving the machine without a working executor until
  # someone notices. Only OUR worker is stopped: the PID must be alive and its
  # command line must name this script.
  try {
    $parts = ([System.IO.File]::ReadAllText($script:AliveFile)).Trim().Split(' ')
    $oldPid = [int]$parts[0]
    $age = ((Get-Date).ToUniversalTime() - [DateTime]::new([int64]$parts[1], [DateTimeKind]::Utc)).TotalSeconds
    if ($age -gt $script:StallTakeoverSec -and $oldPid -ne $PID) {
      $cim = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f $oldPid) -ErrorAction SilentlyContinue
      if ($cim -and [string]$cim.CommandLine -match 'marvin-code-worker') {
        Write-Log ("worker {0} wrote no sign of life for {1:n0}s -- stopping it and taking over" -f $oldPid, $age) 'WARN'
        Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
        try { $script:HaveMutex = $mutex.WaitOne(15000) } catch [System.Threading.AbandonedMutexException] { $script:HaveMutex = $true }
      }
    }
  } catch { }
  if (-not $script:HaveMutex) { return }
}
$script:RestartAfterExit = $false
Start-LifeThread
try {
  Start-WorkerLoop
} finally {
  $mutex.ReleaseMutex()
  $mutex.Dispose()
}

# Az uj peldany indulasa CSAK a mutex elengedese utan johet: elotte azonnal
# masodiknak latszana, es szo nelkul kilepne -- pont az a nema ag, ami fentebb
# artalmatlan, itt viszont ott hagyna a gepet worker nelkul.
#
# Ha az inditas barmiert nem sikerul, nem maradunk worker nelkul: a
# `MarvinCodeWorker` utemezett feladat otpercenkent ujraindit (merve
# 2026-08-26: LastRun 16:38:38 -> NextRun 16:43:43), es akkor mar a FRISS
# fajlt inditja el. Az azonnali inditas tehat csak azert van, hogy ne kelljen
# ot percet varni ra.
if ($script:RestartAfterExit) {
  try {
    Start-Process -FilePath 'powershell.exe' -WindowStyle Minimized -ArgumentList (Get-SelfArguments)
    Write-Log 'self-update: az uj peldany elindult' 'WARN'
  } catch {
    Write-Log ('self-update: az azonnali ujrainditas nem sikerult, az utemezett feladat ot percen belul visszahoz: ' + $_.Exception.Message) 'ERROR'
  }
}
