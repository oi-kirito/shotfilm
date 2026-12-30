$ErrorActionPreference = 'Stop'

$desktopDir = Split-Path -Parent $PSScriptRoot
$repoDir = Split-Path -Parent $desktopDir

if (-not (Test-Path -LiteralPath "$desktopDir\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe")) {
  throw 'Missing bundled Codex CLI. Run npm ci in desktop on Windows x64 before packaging.'
}

Push-Location (Join-Path $repoDir 'frontend')
try {
  npm run build
  if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed.' }
} finally {
  Pop-Location
}

& (Join-Path $PSScriptRoot 'build-backend.ps1')

Push-Location $desktopDir
try {
  $logDir = Join-Path $desktopDir 'release\logs'
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  $packagingLog = Join-Path $logDir ('packaging-{0}.log' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  $previousErrorAction = $ErrorActionPreference
  try {
    # Windows PowerShell treats native stderr as ErrorRecord; preserve it without stopping before exit-code checks.
    $ErrorActionPreference = 'Continue'
    npx electron-builder --win nsis --publish never 2>&1 | Tee-Object -FilePath $packagingLog
    $packagingExitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $previousErrorAction
  }
  if ($packagingExitCode -ne 0) {
    throw "Electron packaging failed (exit $packagingExitCode). Details: $packagingLog"
  }

  $installer = Join-Path $desktopDir 'release\ShotFilm-Setup.exe'
  if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) {
    throw 'Packaging did not produce ShotFilm-Setup.exe.'
  }
} finally {
  Pop-Location
}
