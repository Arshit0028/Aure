<#
  NEMR OnTime bridge: reads OnTime (SQL Server) and sends it to the ERP's /api/biometric.

  .\Sync-OnTime.ps1 -Mode Test        check SQL + the ERP, send only a heartbeat (no attendance data)
  .\Sync-OnTime.ps1 -Mode Run         what the scheduled task runs: heartbeat, employees (hourly),
                                       new punches, daily snapshot (hourly)
  .\Sync-OnTime.ps1 -Mode Employees   send the employee list now
  .\Sync-OnTime.ps1 -Mode Punches     send every punch not sent yet (the first run sends all history)
  .\Sync-OnTime.ps1 -Mode Daily       send OnTime's processed days now (last month and this one)
  .\Sync-OnTime.ps1 -Mode History     send every processed day since -From (default 2020-01-01), once
  .\Sync-OnTime.ps1 -Mode Heartbeat   tell the ERP the bridge is alive
  .\Sync-OnTime.ps1 -Mode ResetPunches  forget the last punch sent, so the next run sends all history again
#>
param(
  [ValidateSet('Test', 'Run', 'Employees', 'Punches', 'Daily', 'History', 'Heartbeat', 'ResetPunches')]
  [string]$Mode = 'Run',
  [string]$From = '2020-01-01'
)

. (Join-Path $PSScriptRoot 'Common.ps1')

function Sync-Heartbeat($Cfg) {
  [void](Send-Api $Cfg '/heartbeat' @{})
  Write-Log 'Heartbeat sent.'
}

function Sync-Employees($Cfg, $State) {
  $rows = Invoke-OnTimeQuery $Cfg (Get-QueryText 'employees')
  if ($rows.Count -eq 0) { Write-Log 'Employees: OnTime returned none.' 'WARN'; return }
  $n = Send-Rows $Cfg '/employees' $rows
  $State.lastEmployeesAt = (Get-Date).ToUniversalTime().ToString('o')
  Save-State $State
  Write-Log "Employees: $n sent."
}

function Sync-Punches($Cfg, $State) {
  $sql = Get-QueryText 'punches'
  $total = 0
  while ($true) {
    $rows = Invoke-OnTimeQuery $Cfg $sql @{ afterId = [long]$State.lastPunchId }
    if ($rows.Count -eq 0) { break }
    $res = Send-Api $Cfg '/punches' @{ rows = @($rows) }
    $last = [long]$rows[$rows.Count - 1]['sourceRecordId']
    if ($last -le $State.lastPunchId) { throw 'punches.sql must return rows ordered by sourceRecordId, after @afterId.' }
    $State.lastPunchId = $last
    Save-State $State
    $total += [int]$res.accepted
    if ($total % 5000 -lt 500) { Write-Log "Punches: $total sent so far (up to record $last)." }
  }
  Write-Log "Punches: $total new sent (last record $($State.lastPunchId))."
}

function Sync-Daily($Cfg, $State, $From = $null) {
  # One snapshot, read from OnTime a month at a time so a long history never sits in memory at once.
  # The ERP keeps days before the snapshot's first day from earlier snapshots, so the whole history
  # is sent once (-Mode History) and the hourly run sends only the recent months.
  $today = (Get-Date).Date
  if ($From) { $startDay = ([DateTime]$From).Date } else { $startDay = (New-Object DateTime $today.Year, $today.Month, 1).AddMonths(-[int]$Cfg.DailyMonthsBack) }
  $sql = Get-QueryText 'daily'
  $snapshotId = [guid]::NewGuid().ToString('N')
  $batch = 0; $total = 0
  $monthStart = New-Object DateTime $startDay.Year, $startDay.Month, 1
  while ($monthStart -le $today) {
    $a = $monthStart; if ($a -lt $startDay) { $a = $startDay }
    $b = $monthStart.AddMonths(1); if ($b -gt $today.AddDays(1)) { $b = $today.AddDays(1) }
    $rows = Invoke-OnTimeQuery $Cfg $sql @{ fromDate = $a; toDate = $b }
    for ($i = 0; $i -lt $rows.Count; $i += 500) {
      $end = [Math]::Min($i + 500, $rows.Count) - 1
      [void](Send-Api $Cfg '/daily/batch' @{ snapshotId = $snapshotId; batch = $batch; rows = @($rows[$i..$end]) })
      $batch++
    }
    $total += $rows.Count
    if ($null -ne $From) { Write-Log ("Daily: {0} sent ({1} rows so far)." -f $monthStart.ToString('yyyy-MM', $Inv), $total) }
    $rows = $null
    $monthStart = $monthStart.AddMonths(1)
  }
  if ($total -eq 0) { Write-Log "Daily: OnTime has no processed days since $($startDay.ToString('yyyy-MM-dd'))." 'WARN'; return }
  $res = Send-Api $Cfg '/daily/complete' @{ snapshotId = $snapshotId; batchCount = $batch; rowCount = $total }
  $State.lastDailyAt = (Get-Date).ToUniversalTime().ToString('o')
  Save-State $State
  Write-Log "Daily: $($res.rowCount) day rows from $($startDay.ToString('yyyy-MM-dd')) published in $batch parts."
}

function Test-Bridge($Cfg) {
  Write-Host ''
  Write-Host "NEMR OnTime bridge version $BridgeVersion"
  Write-Host "1. SQL Server $($Cfg.SqlServer), database $($Cfg.Database)"
  $v = Invoke-OnTimeQuery $Cfg 'SELECT CAST(SERVERPROPERTY(''ProductVersion'') AS varchar(40)) AS version, DB_NAME() AS db, SUSER_SNAME() AS login'
  Write-Host ("   OK: version {0}, database {1}, login {2}" -f $v[0].version, $v[0].db, $v[0].login) -ForegroundColor Green

  $checks = @(
    @{ name = 'employees'; params = @{}; need = @('sourceEmployeeId', 'employeeCode', 'firstName') },
    @{ name = 'punches'; params = @{ afterId = [long]0 }; need = @('sourceRecordId', 'sourceEmployeeId', 'sourceCompanyId', 'punchTime', 'deviceId') },
    @{ name = 'daily'; params = @{ fromDate = (Get-Date).Date.AddDays(-7); toDate = (Get-Date).Date.AddDays(1) }; need = @('attendancePeriod', 'sourceEmployeeId', 'sourceCompanyId', 'deviceId') }
  )
  $n = 2
  foreach ($c in $checks) {
    Write-Host "$n. queries\$($c.name).sql"
    $rows = Invoke-OnTimeQuery $Cfg (Get-QueryText $c.name) $c.params
    if ($rows.Count -eq 0) {
      Write-Host '   Ran, but returned no rows.' -ForegroundColor Yellow
    } else {
      $cols = @($rows[0].Keys)
      $missing = @($c.need | Where-Object { $cols -notcontains $_ })
      $nulls = @($c.need | Where-Object { $null -eq $rows[0][$_] })
      if ($missing.Count) { Write-Host "   Missing columns: $($missing -join ', ')" -ForegroundColor Red }
      elseif ($nulls.Count) { Write-Host "   $($rows.Count) rows, but first row has empty $($nulls -join ', ')" -ForegroundColor Yellow }
      else { Write-Host "   OK: $($rows.Count) rows, columns look right." -ForegroundColor Green }
    }
    $n++
  }

  Write-Host "$n. ERP at $($Cfg.ServerUrl)"
  [void](Send-Api $Cfg '/heartbeat' @{})
  Write-Host '   OK: heartbeat accepted.' -ForegroundColor Green
  Write-Host ''
  Write-Host 'Test finished. Nothing but a heartbeat was sent.'
}

$mutex = New-Object Threading.Mutex($false, 'Global\NEMR-OnTime-Bridge')
if (-not $mutex.WaitOne(0)) { Write-Log 'Another sync is still running; skipping this one.' 'WARN'; exit 0 }
$failed = $false
try {
  Remove-OldLogs
  $cfg = Get-Config
  $state = Get-State
  switch ($Mode) {
    'Test'      { Test-Bridge $cfg }
    'Heartbeat' { Sync-Heartbeat $cfg }
    'Employees' { Sync-Employees $cfg $state }
    'Punches'   { Sync-Punches $cfg $state }
    'Daily'     { Sync-Daily $cfg $state }
    'History'   { Sync-Daily $cfg $state ([DateTime]::ParseExact($From, 'yyyy-MM-dd', $Inv)) }
    'ResetPunches' { $state.lastPunchId = 0; Save-State $state; Write-Log 'Punch position reset; the next run sends all history.' }
    'Run' {
      $steps = @(
        @{ name = 'heartbeat'; due = $true; run = { Sync-Heartbeat $cfg } },
        @{ name = 'employees'; due = ((Get-MinutesSince $state.lastEmployeesAt) -ge $cfg.EmployeesEveryMinutes); run = { Sync-Employees $cfg $state } },
        @{ name = 'daily'; due = ((Get-MinutesSince $state.lastDailyAt) -ge $cfg.DailyEveryMinutes); run = { Sync-Daily $cfg $state } },
        @{ name = 'punches'; due = $true; run = { Sync-Punches $cfg $state } },
        @{ name = 'heartbeat'; due = $true; run = { Sync-Heartbeat $cfg } }
      )
      foreach ($s in $steps) {
        if (-not $s.due) { continue }
        try { & $s.run } catch { $failed = $true; Write-Log "$($s.name) failed: $($_.Exception.Message)" 'ERROR' }
      }
    }
  }
} catch {
  $failed = $true
  Write-Log $_.Exception.Message 'ERROR'
} finally {
  $mutex.ReleaseMutex()
}
if ($failed) { exit 1 }
