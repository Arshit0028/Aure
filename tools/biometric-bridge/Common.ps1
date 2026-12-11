# Shared helpers for the NEMR OnTime bridge. Dot-sourced by the other scripts; not run on its own.
# Windows PowerShell 5.1 compatible. Reads OnTime's SQL Server and posts to the ERP's /api/biometric.

$ErrorActionPreference = 'Stop'
$BridgeVersion = '2026-12-11.8'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$BridgeDir  = $PSScriptRoot
$ConfigPath = Join-Path $BridgeDir 'config.json'
$StatePath  = Join-Path $BridgeDir 'state.json'
$QueryDir   = Join-Path $BridgeDir 'queries'
$LogDir     = Join-Path $BridgeDir 'logs'
$Inv        = [Globalization.CultureInfo]::InvariantCulture

# Fields the ERP reads as a plain date (yyyy-MM-dd). Every other date/time column is sent with the
# plant's UTC offset, because OnTime stores local (IST) times without one.
$DateOnlyFields = @('joiningDate', 'leavingDate', 'attendancePeriod')
$IntegerFields  = @('sourceEmployeeId', 'sourceCompanyId', 'locationId', 'departmentId', 'designationId', 'branchId',
                    'categoryId', 'shiftId', 'workingMinutes', 'breakMinutes', 'overtimeMinutes', 'lateMinutes', 'earlyDepartureMinutes')

function Write-Log {
  param([string]$Message, [string]$Level = 'INFO')
  if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir | Out-Null }
  $line = '{0} [{1}] {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss', $Inv), $Level, $Message
  Add-Content -Path (Join-Path $LogDir ('sync-' + (Get-Date).ToString('yyyyMMdd', $Inv) + '.log')) -Value $line -Encoding UTF8
  if ($Level -eq 'ERROR') { Write-Host $line -ForegroundColor Red }
  elseif ($Level -eq 'WARN') { Write-Host $line -ForegroundColor Yellow }
  else { Write-Host $line }
}

function Remove-OldLogs {
  if (Test-Path $LogDir) {
    Get-ChildItem $LogDir -Filter 'sync-*.log' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force
  }
}

function Get-Config {
  if (-not (Test-Path $ConfigPath)) { throw "config.json not found. Run .\Configure-Agent.ps1 first." }
  $cfg = Get-Content -Raw -Path $ConfigPath | ConvertFrom-Json
  foreach ($k in @('ServerUrl', 'Token', 'SourceId', 'SqlServer', 'Database')) {
    if (-not $cfg.$k) { throw "config.json has no $k. Run .\Configure-Agent.ps1 again." }
  }
  if (-not $cfg.UtcOffset) { $cfg | Add-Member -NotePropertyName UtcOffset -NotePropertyValue '+05:30' -Force }
  if (-not $cfg.DailyMonthsBack) { $cfg | Add-Member -NotePropertyName DailyMonthsBack -NotePropertyValue 1 -Force }
  if (-not $cfg.DailyEveryMinutes) { $cfg | Add-Member -NotePropertyName DailyEveryMinutes -NotePropertyValue 60 -Force }
  if (-not $cfg.EmployeesEveryMinutes) { $cfg | Add-Member -NotePropertyName EmployeesEveryMinutes -NotePropertyValue 60 -Force }
  return $cfg
}

function Get-State {
  $s = @{ lastPunchId = 0; lastEmployeesAt = $null; lastDailyAt = $null }
  if (Test-Path $StatePath) {
    $j = Get-Content -Raw -Path $StatePath | ConvertFrom-Json
    if ($j.lastPunchId) { $s.lastPunchId = [long]$j.lastPunchId }
    if ($j.lastEmployeesAt) { $s.lastEmployeesAt = [string]$j.lastEmployeesAt }
    if ($j.lastDailyAt) { $s.lastDailyAt = [string]$j.lastDailyAt }
  }
  return $s
}

function Save-State($State) {
  $tmp = $StatePath + '.tmp'
  ConvertTo-Json -InputObject $State | Set-Content -Path $tmp -Encoding UTF8
  Move-Item -Path $tmp -Destination $StatePath -Force
}

function Get-MinutesSince([string]$IsoTime) {
  if (-not $IsoTime) { return [double]::MaxValue }
  $t = [DateTime]::Parse($IsoTime, $Inv, [Globalization.DateTimeStyles]::RoundtripKind)
  return ((Get-Date) - $t).TotalMinutes
}

function Get-ConnectionString($Cfg, [string]$Database) {
  $b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
  # [string] casts: Windows PowerShell 5.1 can hand over PSObject-wrapped strings, which the builder refuses.
  $b['Data Source'] = [string]$Cfg.SqlServer
  if ($Database) { $b['Initial Catalog'] = [string]$Database } else { $b['Initial Catalog'] = [string]$Cfg.Database }
  if ($Cfg.SqlUser) {
    $b['User ID'] = [string]$Cfg.SqlUser
    $b['Password'] = [string]$Cfg.SqlPassword
  } else {
    $b['Integrated Security'] = $true
  }
  $b['Connect Timeout'] = 30
  $b['Application Name'] = 'NEMR OnTime Bridge'
  return $b.ConnectionString
}

function Convert-SqlValue([string]$Name, $Value, [string]$Offset) {
  if ($Value -is [DBNull] -or $null -eq $Value) { return $null }
  if ($Value -is [DateTime]) {
    if ($DateOnlyFields -contains $Name) { return $Value.ToString('yyyy-MM-dd', $Inv) }
    return $Value.ToString("yyyy-MM-dd'T'HH:mm:ss.fff", $Inv) + $Offset
  }
  if ($Name -eq 'sourceRecordId') { return ([long]$Value).ToString($Inv) }
  if ($IntegerFields -contains $Name -and ($Value -is [decimal] -or $Value -is [double] -or $Value -is [single])) {
    return [long][Math]::Round([double]$Value)
  }
  if ($Value -is [byte] -or $Value -is [int16]) { return [int]$Value }
  if ($Value -is [string]) { return $Value.Trim() }
  return $Value
}

# Runs one query and returns its rows as ordered hashtables (column alias -> JSON-ready value).
function Invoke-OnTimeQuery($Cfg, [string]$Sql, [hashtable]$Params = @{}, [string]$Database) {
  $conn = New-Object System.Data.SqlClient.SqlConnection (Get-ConnectionString $Cfg $Database)
  $conn.Open()
  try {
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = $Sql
    $cmd.CommandTimeout = 600
    foreach ($k in $Params.Keys) {
      $v = $Params[$k]
      if ($v -is [Management.Automation.PSObject]) { $v = $v.PSObject.BaseObject }
      [void]$cmd.Parameters.AddWithValue('@' + $k, $v)
    }
    $reader = $cmd.ExecuteReader()
    $rows = New-Object System.Collections.Generic.List[object]
    while ($reader.Read()) {
      $o = [ordered]@{}
      for ($i = 0; $i -lt $reader.FieldCount; $i++) {
        $n = $reader.GetName($i)
        $o[$n] = Convert-SqlValue $n $reader.GetValue($i) $Cfg.UtcOffset
      }
      $rows.Add($o)
    }
    $reader.Close()
    return , $rows.ToArray()
  } finally {
    $conn.Close()
  }
}

function Get-QueryText([string]$Name) {
  $path = Join-Path $QueryDir ($Name + '.sql')
  if (-not (Test-Path $path)) { throw "queries\$Name.sql is missing." }
  $sql = Get-Content -Raw -Path $path
  if ($sql -match 'FILL_ME') {
    throw "queries\$Name.sql still has FILL_ME placeholders. Run .\Find-OnTime.ps1 and send ontime-schema.txt so the queries can be filled in for your OnTime database."
  }
  return $sql
}

# POST JSON to the ERP with the bearer token. Retries network errors and 5xx (Render may be waking up).
function Send-Api($Cfg, [string]$Path, $Body) {
  $uri = $Cfg.ServerUrl.TrimEnd('/') + $Path
  $json = ConvertTo-Json -InputObject $Body -Depth 6 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $headers = @{ Authorization = 'Bearer ' + $Cfg.Token }
  $delay = 5
  for ($try = 1; $try -le 6; $try++) {
    try {
      return Invoke-RestMethod -Method Post -Uri $uri -Headers $headers -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 180 -UseBasicParsing
    } catch {
      $status = 0
      if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
      $detail = ''
      if ($_.ErrorDetails -and $_.ErrorDetails.Message) { $detail = $_.ErrorDetails.Message } else { $detail = $_.Exception.Message }
      if ($status -eq 401) { throw "POST $Path refused (401): the token in config.json does not match BIOMETRIC_SYNC_TOKEN on Render." }
      if ($status -eq 503) { $detail = "$detail (BIOMETRIC_SYNC_TOKEN / BIOMETRIC_SOURCE_ID not set on Render, or the server is starting)" }
      if (($status -ge 400 -and $status -lt 500 -and $status -ne 429) -or $try -eq 6) {
        throw "POST $Path failed ($status): $detail"
      }
      Write-Log "POST $Path failed ($status), retry $try in $delay s: $detail" 'WARN'
      Start-Sleep -Seconds $delay
      $delay = [Math]::Min($delay * 2, 120)
    }
  }
}

# Posts rows in parts of up to 500 to a rows endpoint. Returns the number accepted.
function Send-Rows($Cfg, [string]$Path, [object[]]$Rows) {
  $sent = 0
  for ($i = 0; $i -lt $Rows.Count; $i += 500) {
    $end = [Math]::Min($i + 500, $Rows.Count) - 1
    $part = @($Rows[$i..$end])
    $res = Send-Api $Cfg $Path @{ rows = $part }
    $sent += [int]$res.accepted
  }
  return $sent
}
