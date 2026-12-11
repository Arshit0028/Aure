<#
  Writes config.json for the bridge. Run in PowerShell as Administrator, from the bridge folder.
  Anything not given as a parameter is asked for. The token is asked for without showing it.

  .\Configure-Agent.ps1
  .\Configure-Agent.ps1 -SqlServer '.\SQLEXPRESS' -Database 'OnTime' -SqlUser 'sa'
#>
param(
  [string]$ServerUrl,
  [string]$SourceId,
  [string]$SqlServer,
  [string]$Database,
  [string]$SqlUser
)

. (Join-Path $PSScriptRoot 'Common.ps1')

function Ask([string]$Prompt, [string]$Default) {
  $v = Read-Host ("{0} [{1}]" -f $Prompt, $Default)
  if ([string]::IsNullOrWhiteSpace($v)) { return $Default }
  return $v.Trim()
}
function Read-Secret([string]$Prompt) {
  $s = Read-Host $Prompt -AsSecureString
  $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
}

$old = $null
if (Test-Path $ConfigPath) { $old = Get-Content -Raw $ConfigPath | ConvertFrom-Json }
function OldOr([string]$Key, [string]$Default) { if ($old -and $old.$Key) { return [string]$old.$Key } return $Default }

if (-not $ServerUrl) { $ServerUrl = Ask 'ERP biometric address' (OldOr 'ServerUrl' 'https://erp-qhwk.onrender.com/api/biometric') }
if ($ServerUrl -notmatch '^https://[^/]+/api/biometric/?$') { throw 'The address must be https://<server>/api/biometric' }

$token = Read-Secret 'Sync token (64 characters, the same as BIOMETRIC_SYNC_TOKEN on Render; Enter keeps the saved one)'
if (-not $token -and $old) { $token = [string]$old.Token }
if ($token -notmatch '^[a-fA-F0-9]{64}$') { throw 'The token must be exactly 64 hex characters (0-9, a-f).' }

if (-not $SourceId) { $SourceId = Ask 'Source ID (the same as BIOMETRIC_SOURCE_ID on Render)' (OldOr 'SourceId' 'nemr-ontime-01') }
if ($SourceId -notmatch '^[A-Za-z0-9_-]{1,80}$') { throw 'Source ID may use only letters, digits, - and _.' }

if (-not $SqlServer) { $SqlServer = Ask 'OnTime SQL Server instance (from Find-OnTime.ps1)' (OldOr 'SqlServer' '.\SQL2008') }
if (-not $Database) { $Database = Ask 'OnTime database name (from Find-OnTime.ps1)' (OldOr 'Database' 'ONtime_Att') }
if (-not $PSBoundParameters.ContainsKey('SqlUser')) {
  $SqlUser = Ask 'SQL login (leave blank to use Windows login)' (OldOr 'SqlUser' '')
}
$SqlPassword = ''
if ($SqlUser) {
  $SqlPassword = Read-Secret "Password for SQL login $SqlUser (Enter keeps the saved one)"
  if (-not $SqlPassword -and $old) { $SqlPassword = [string]$old.SqlPassword }
}

$cfg = [ordered]@{
  ServerUrl             = $ServerUrl.TrimEnd('/')
  Token                 = $token.ToLower()
  SourceId              = $SourceId
  SqlServer             = $SqlServer
  Database              = $Database
  SqlUser               = $SqlUser
  SqlPassword           = $SqlPassword
  UtcOffset             = (OldOr 'UtcOffset' '+05:30')
  DailyMonthsBack       = [int](OldOr 'DailyMonthsBack' '1')
  DailyEveryMinutes     = [int](OldOr 'DailyEveryMinutes' '60')
  EmployeesEveryMinutes = [int](OldOr 'EmployeesEveryMinutes' '60')
}
ConvertTo-Json -InputObject $cfg | Set-Content -Path $ConfigPath -Encoding UTF8

# Only Administrators and SYSTEM (the scheduled task) can read the file holding the token.
& icacls.exe $ConfigPath /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null

Write-Host ''
Write-Host "Saved $ConfigPath (readable by Administrators and SYSTEM only)." -ForegroundColor Green
Write-Host 'Next: .\Sync-OnTime.ps1 -Mode Test'
