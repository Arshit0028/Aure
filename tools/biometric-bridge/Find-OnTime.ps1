<#
  Finds OnTime's SQL Server database on this PC and writes its table and column names to
  ontime-schema.txt (names, types and row counts only; no employee data).

  .\Find-OnTime.ps1
  .\Find-OnTime.ps1 -SqlServer '.\SQLEXPRESS' -SqlUser sa     (if Windows login is refused)
#>
param(
  [string]$SqlServer,
  [string]$SqlUser
)

. (Join-Path $PSScriptRoot 'Common.ps1')

$out = New-Object System.Collections.Generic.List[string]
function Say([string]$Line, [string]$Color = 'Gray') { $out.Add($Line); Write-Host $Line -ForegroundColor $Color }

$SqlPassword = ''
if ($SqlUser) {
  $s = Read-Host "Password for SQL login $SqlUser" -AsSecureString
  $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { $SqlPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
}

Say "Find-OnTime on $env:COMPUTERNAME, $((Get-Date).ToString('yyyy-MM-dd HH:mm', $Inv))"

# 1. SQL Server instances on this PC.
$instances = @()
if ($SqlServer) { $instances = @($SqlServer) } else {
  foreach ($key in @('HKLM:\SOFTWARE\Microsoft\Microsoft SQL Server\Instance Names\SQL', 'HKLM:\SOFTWARE\Wow6432Node\Microsoft\Microsoft SQL Server\Instance Names\SQL')) {
    if (Test-Path $key) {
      (Get-Item $key).GetValueNames() | ForEach-Object {
        $n = [string]$_
        if ($n -eq 'MSSQLSERVER') { $instances += '.' } else { $instances += ('.\' + $n) }
      }
    }
  }
  $instances = @($instances | Select-Object -Unique)
}
Say ''
Say 'SQL Server services:'
Get-Service -Name 'MSSQL*' -ErrorAction SilentlyContinue | ForEach-Object { Say ("  {0}  {1}" -f $_.Name, $_.Status) }
if (-not $instances.Count) { Say 'No SQL Server instance found in the registry. Run again with -SqlServer <name>.' 'Red' }

$pattern = 'emp|punch|log|attend|device|machine|company|comp|depart|dept|shift|final|raw|trans|desig|branch|categ|leave|holiday'
$found = @()
foreach ($inst in $instances) {
  Say ''
  Say "=== Instance $inst ===" 'Cyan'
  $cfg = [pscustomobject]@{ SqlServer = [string]$inst; Database = 'master'; SqlUser = $SqlUser; SqlPassword = $SqlPassword; UtcOffset = '+05:30' }
  try {
    $v = Invoke-OnTimeQuery $cfg "SELECT CAST(SERVERPROPERTY('ProductVersion') AS varchar(40)) AS v, SUSER_SNAME() AS login"
    Say ("Connected: SQL Server {0} as {1}" -f $v[0].v, $v[0].login) 'Green'
  } catch {
    Say "Cannot connect: $($_.Exception.Message)" 'Red'
    Say "If OnTime uses a SQL login, run: .\Find-OnTime.ps1 -SqlServer '$inst' -SqlUser sa" 'Yellow'
    continue
  }
  $dbs = Invoke-OnTimeQuery $cfg 'SELECT name FROM sys.databases WHERE database_id > 4 AND state = 0 ORDER BY name'
  Say ('Databases: ' + (($dbs | ForEach-Object { $_.name }) -join ', '))

  foreach ($db in $dbs) {
    $tables = @()
    try {
      $tables = Invoke-OnTimeQuery $cfg @'
SELECT s.name AS sch, t.name AS tbl, SUM(p.rows) AS row_count
FROM sys.tables t
JOIN sys.schemas s ON s.schema_id = t.schema_id
JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
GROUP BY s.name, t.name ORDER BY t.name
'@ @{} ([string]$db.name)
    } catch { Say "  $($db.name): cannot read ($($_.Exception.Message))" 'Yellow'; continue }
    $hits = @($tables | Where-Object { $_.tbl -match $pattern })
    if (-not $hits.Count) { continue }
    $found += $db.name
    Say ''
    Say "--- Database $($db.name) on $inst : $($tables.Count) tables ---" 'Cyan'
    Say ('All tables: ' + (($tables | ForEach-Object { "$($_.tbl)($($_.row_count))" }) -join ', '))
    foreach ($t in $hits) {
      $cols = Invoke-OnTimeQuery $cfg @'
SELECT c.name AS col, ty.name AS type, c.max_length AS len, c.is_nullable AS nullable, c.is_identity AS ident,
       CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
                         WHERE i.is_primary_key = 1 AND ic.object_id = c.object_id AND ic.column_id = c.column_id) THEN 1 ELSE 0 END AS pk
FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
WHERE c.object_id = OBJECT_ID(@name) ORDER BY c.column_id
'@ @{ name = [string]("[" + $t.sch + "].[" + $t.tbl + "]") } ([string]$db.name)
      Say ''
      Say "[$($t.sch)].[$($t.tbl)]  rows: $($t.row_count)"
      foreach ($c in $cols) {
        $flags = @()
        if ($c.pk) { $flags += 'PK' }
        if ($c.ident) { $flags += 'IDENTITY' }
        if (-not $c.nullable) { $flags += 'NOT NULL' }
        Say ("    {0}  {1}({2})  {3}" -f $c.col, $c.type, $c.len, ($flags -join ' '))
      }
    }
  }
}

$file = Join-Path $BridgeDir 'ontime-schema.txt'
$out | Set-Content -Path $file -Encoding UTF8
Write-Host ''
if ($found.Count) {
  Write-Host "Likely OnTime database(s): $(($found | Select-Object -Unique) -join ', ')" -ForegroundColor Green
} else {
  Write-Host 'No database with attendance-like tables was found.' -ForegroundColor Yellow
}
Write-Host "Saved $file"
Write-Host 'Send that file (or paste its contents) back in the chat so the queries can be filled in.'
try { Get-Content -Raw $file | Set-Clipboard; Write-Host '(It is also copied to the clipboard.)' } catch { }
