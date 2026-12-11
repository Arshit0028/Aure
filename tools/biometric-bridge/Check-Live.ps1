<#
  OnTime is installed on two SQL Server instances on this PC. This shows the latest punch and processed
  day in each, so the bridge reads the one the punch machines are still writing to.
  .\Check-Live.ps1
#>
. (Join-Path $PSScriptRoot 'Common.ps1')
$sql = @'
SELECT (SELECT MAX(Att_PunchRecDate) FROM dbo.Tran_DeviceAttRec) AS lastPunch,
       (SELECT MAX(Att_month) FROM dbo.FinalDay_Attendance)       AS lastDay,
       (SELECT MAX(Dev_LastLogDown) FROM dbo.Device_info)          AS lastDownload,
       (SELECT COUNT(*) FROM dbo.employees)                        AS people
'@
foreach ($s in @('.\SQL2008', '.\SQLEXPRESS')) {
  $c = [pscustomobject]@{ SqlServer = $s; Database = 'ONtime_Att'; SqlUser = ''; SqlPassword = ''; UtcOffset = '' }
  try {
    $r = (Invoke-OnTimeQuery $c $sql)[0]
    Write-Host ("{0,-14} last punch {1}   last processed day {2}   last download {3}   people {4}" -f $s, $r.lastPunch, $r.lastDay, $r.lastDownload, $r.people)
  } catch { Write-Host ("{0,-14} cannot read: {1}" -f $s, $_.Exception.Message) -ForegroundColor Yellow }
}
Write-Host ''
Write-Host 'Use the instance with today''s (or the most recent) last punch in .\Configure-Agent.ps1.'
