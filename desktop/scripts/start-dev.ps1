[CmdletBinding()]
param(
  [string]$DataDir = '',
  [int]$WebPort = 5173
)

$ErrorActionPreference = 'Stop'
$desktopDir = Split-Path -Parent $PSScriptRoot
$repoDir = Split-Path -Parent $desktopDir
if (-not $DataDir) {
  $DataDir = Join-Path $repoDir '.tmp\visible-dev-20261101-0931'
}
$DataDir = [System.IO.Path]::GetFullPath($DataDir)
if (-not (Test-Path -LiteralPath (Join-Path $DataDir 'shotfilm.db'))) {
  throw "Missing isolated test database: $DataDir"
}

$env:SHOTFILM_USER_DATA_DIR = $DataDir
$env:SHOTFILM_DEV_BACKEND = 'python'
$env:SHOTFILM_DEV_URL = "http://localhost:$WebPort"
$env:SHOTFILM_TEST_MODE = 'true'
$frontendDir = Join-Path $repoDir 'frontend'
$listener = Get-NetTCPConnection -LocalPort $WebPort -State Listen -ErrorAction SilentlyContinue
if ($listener) {
  $response = Invoke-WebRequest "http://localhost:$WebPort/@vite/client" -UseBasicParsing
  if ($response.StatusCode -ne 200) {
    throw "Port $WebPort is occupied by another service."
  }
} else {
  Start-Process -FilePath (Get-Command node.exe).Source `
    -ArgumentList 'node_modules/vite/bin/vite.js', '--host', 'localhost', '--port', "$WebPort" `
    -WorkingDirectory $frontendDir -WindowStyle Hidden `
    -RedirectStandardOutput (Join-Path $DataDir 'vite.stdout.log') `
    -RedirectStandardError (Join-Path $DataDir 'vite.stderr.log') | Out-Null
}
for ($attempt = 0; $attempt -lt 40; $attempt++) {
  try {
    $response = Invoke-WebRequest "$env:SHOTFILM_DEV_URL/@vite/client" -UseBasicParsing
    if ($response.StatusCode -eq 200) { break }
  } catch {}
  Start-Sleep -Milliseconds 250
}
if ($attempt -eq 40) { throw 'Test frontend failed to start.' }

Start-Process -FilePath (Join-Path $desktopDir 'node_modules\electron\dist\electron.exe') `
  -ArgumentList "`"$desktopDir`"" -WorkingDirectory $desktopDir -WindowStyle Normal `
  -RedirectStandardOutput (Join-Path $DataDir 'electron.stdout.log') `
  -RedirectStandardError (Join-Path $DataDir 'electron.stderr.log') | Out-Null
Write-Host "ShotFilm test profile: $DataDir"
