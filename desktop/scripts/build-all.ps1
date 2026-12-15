$ErrorActionPreference = 'Stop'

$desktopDir = Split-Path -Parent $PSScriptRoot
$repoDir = Split-Path -Parent $desktopDir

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

  $updateConfig = Join-Path $desktopDir 'release\win-unpacked\resources\app-update.yml'
  if (-not (Test-Path -LiteralPath $updateConfig)) {
    throw 'Packaging did not include resources\app-update.yml.'
  }
  $updateConfigText = Get-Content -LiteralPath $updateConfig -Raw
  if ($updateConfigText -notmatch 'provider:\s*generic' -or
      $updateConfigText -notmatch 'shotfilm/stable/') {
    throw 'Packaged app-update.yml has an unexpected update source.'
  }
} finally {
  Pop-Location
}
