# NEMR OnTime bridge

Sends OnTime's attendance from the HR PC to the ERP (HR › Biometric).

Secureye devices → OnTime (SQL Server on the HR PC) → this bridge, every 5 minutes → `https://erp-qhwk.onrender.com/api/biometric`

It only **reads** OnTime. It never changes OnTime's database.

## Files

| File | What it does |
|---|---|
| `New-Token.ps1` | Makes a new 64-character sync token |
| `Check-Live.ps1` | Shows which SQL instance (SQL2008 or SQLEXPRESS) has the latest punches |
| `Find-OnTime.ps1` | Finds OnTime's SQL database and writes its table names to `ontime-schema.txt` (no employee data) |
| `Configure-Agent.ps1` | Saves the server address, token and SQL details in `config.json` (only Administrators and SYSTEM can read it) |
| `Sync-OnTime.ps1` | Does the sync. Use `-Mode Test` to check it, or `-Mode Run` for a full sync |
| `Install-Tasks.ps1` | Creates the scheduled task "NEMR OnTime Bridge" (every 5 minutes, as SYSTEM) |
| `queries\*.sql` | The three OnTime queries. These get filled in from `ontime-schema.txt` |

## Install (PowerShell as Administrator)

```powershell
Expand-Archive -Path "$env:USERPROFILE\Downloads\NEMR_OnTime_Bridge.zip" -DestinationPath "C:\NEMR\Biometric" -Force
cd C:\NEMR\Biometric
Get-ChildItem -Recurse | Unblock-File
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force

.\Check-Live.ps1             # which instance is live (queries are already filled for ONtime_Att)
.\Configure-Agent.ps1 -Token PASTE_TOKEN_HERE   # add -SqlServer .\SQLEXPRESS if that one is live
.\Sync-OnTime.ps1 -Mode Test
.\Sync-OnTime.ps1 -Mode Run  # the first run sends all punch history; give it a few minutes
.\Install-Tasks.ps1
```

## Every day

- The log is in `C:\NEMR\Biometric\logs\sync-YYYYMMDD.log`, and logs are kept for 30 days:
  `Get-Content C:\NEMR\Biometric\logs\sync-*.log -Tail 30`
- To check the task: `schtasks /Query /TN "NEMR OnTime Bridge" /V /FO LIST`
- To run it now: `schtasks /Run /TN "NEMR OnTime Bridge"`
- If HR › Biometric shows "No sync for over 30 minutes", the HR PC is probably off or the task has stopped. Read the log.

## Changing things

- **New token:** run `.\New-Token.ps1`, put the new token on Render, then run `.\Configure-Agent.ps1` again.
- **Send all punch history again:** `.\Sync-OnTime.ps1 -Mode ResetPunches`, then `-Mode Punches`. Sending a punch twice is safe.
- **Past months (once):** `.\Sync-OnTime.ps1 -Mode History -From 2025-01-01` sends every processed day since that date. The ERP keeps them; the hourly run then only refreshes last month and this one (`DailyMonthsBack` in `config.json`).
- **Remove the task:** `.\Install-Tasks.ps1 -Remove`
