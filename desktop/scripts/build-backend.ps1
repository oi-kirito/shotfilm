$ErrorActionPreference = 'Stop'

$desktopDir = Split-Path -Parent $PSScriptRoot
$repoDir = Split-Path -Parent $desktopDir
$backendDir = Join-Path $repoDir 'backend'
$python = Join-Path $backendDir '.venv\Scripts\python.exe'

if (-not (Test-Path -LiteralPath $python)) {
  throw "Backend virtualenv not found: $python"
}

Push-Location $backendDir
try {
  & $python -m pip install --disable-pip-version-check --no-deps -r requirements-build.txt
  if ($LASTEXITCODE -ne 0) {
    throw 'Failed to install backend build dependencies.'
  }

  & $python -m PyInstaller `
    --noconfirm `
    --clean `
    --name ShotFilmBackend `
    --onedir `
    --console `
    --distpath dist `
    --workpath build `
    --specpath build `
    --paths . `
    --add-data "$backendDir\app\data;app\data" `
    --collect-all uvicorn `
    --collect-all edge_tts `
    --hidden-import aiosqlite `
    --hidden-import app.mcp_server `
    --hidden-import sqlalchemy.dialects.sqlite.aiosqlite `
    desktop_entry.py
  if ($LASTEXITCODE -ne 0) {
    throw 'Failed to build the desktop backend.'
  }
} finally {
  Pop-Location
}

$binDir = Join-Path $desktopDir 'resources\bin'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null

function Copy-Tool([string]$Name) {
  $item = Get-Item -LiteralPath (Get-Command $Name -ErrorAction Stop).Source
  $source = $item.FullName
  if ($item.LinkTarget) {
    $source = if ([System.IO.Path]::IsPathRooted($item.LinkTarget)) {
      $item.LinkTarget
    } else {
      Join-Path $item.DirectoryName $item.LinkTarget
    }
  }
  Copy-Item -LiteralPath $source -Destination (Join-Path $binDir "$Name.exe") -Force
}

Copy-Tool 'ffmpeg'
Copy-Tool 'ffprobe'
Write-Host "Desktop backend ready: $(Join-Path $backendDir 'dist\ShotFilmBackend')"
