<#
  Creates the Windows scheduled task that runs the bridge every 5 minutes as SYSTEM, starts it once,
  and shows the log. Run in PowerShell as Administrator, from the bridge folder.

  .\Install-Tasks.ps1              install (or replace) the task
  .\Install-Tasks.ps1 -AsMe        no admin rights: runs as you, only while you are logged in to this PC
  .\Install-Tasks.ps1 -Remove      remove it
#>
param([switch]$Remove, [switch]$AsMe, [int]$EveryMinutes = 5)

. (Join-Path $PSScriptRoot 'Common.ps1')
$TaskName = 'NEMR OnTime Bridge'

if ($Remove) {
  & schtasks.exe /Delete /TN $TaskName /F
  return
}

[void](Get-Config)   # stops here if Configure-Agent.ps1 has not been run
$script = Join-Path $BridgeDir 'Sync-OnTime.ps1'
$tr = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`" -Mode Run"
if ($AsMe) {
  & schtasks.exe /Create /TN $TaskName /SC MINUTE /MO $EveryMinutes /TR $tr /IT /F
  if ($LASTEXITCODE -ne 0) { throw 'Could not create the scheduled task.' }
  Write-Host "Task '$TaskName' created: every $EveryMinutes minutes, as $env:USERNAME, while you are logged in." -ForegroundColor Green
  Write-Host 'Keep this PC on and logged in (it may be locked). For syncing without anyone logged in, run .\Install-Tasks.ps1 in an admin PowerShell later.'
} else {
  & schtasks.exe /Create /TN $TaskName /SC MINUTE /MO $EveryMinutes /RU SYSTEM /RL HIGHEST /TR $tr /F
  if ($LASTEXITCODE -ne 0) { throw 'Could not create the scheduled task. Run PowerShell as Administrator, or use .\Install-Tasks.ps1 -AsMe' }
  Write-Host "Task '$TaskName' created: every $EveryMinutes minutes, as SYSTEM, also while nobody is logged in." -ForegroundColor Green
}
& schtasks.exe /Run /TN $TaskName | Out-Null
Write-Host 'Started it once now. Waiting 60 seconds, then showing the log...'
Start-Sleep -Seconds 60
$log = Get-ChildItem (Join-Path $BridgeDir 'logs') -Filter 'sync-*.log' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1
if ($log) { Get-Content $log.FullName -Tail 15 } else { Write-Host 'No log yet; check again in a minute: Get-Content .\logs\sync-*.log -Tail 20' }
