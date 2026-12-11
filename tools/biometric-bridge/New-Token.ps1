<#
  Makes a new 64-character sync token. Put the SAME value in two places:
    - Render -> erp-qhwk -> Environment -> BIOMETRIC_SYNC_TOKEN
    - this bridge, when .\Configure-Agent.ps1 asks for the token
  Never paste a token into a chat or e-mail; if one was shared, make a new one.
#>
$bytes = New-Object byte[] 32
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$token = ($bytes | ForEach-Object { $_.ToString('x2') }) -join ''
Write-Host ''
Write-Host $token -ForegroundColor Green
Write-Host ''
try { $token | Set-Clipboard; Write-Host 'Copied to the clipboard.' } catch { }
