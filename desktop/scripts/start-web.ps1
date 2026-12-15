[CmdletBinding()]
param(
  [int]$WebPort = 5173,
  [int]$ApiPort = 8100
)

$ErrorActionPreference = 'Stop'

$desktopDir = Split-Path -Parent $PSScriptRoot
$repoDir = Split-Path -Parent $desktopDir
$frontendDir = Join-Path $repoDir 'frontend'
$backendDir = Join-Path $repoDir 'backend'
$python = Join-Path $backendDir '.venv\Scripts\python.exe'
$webUrl = "http://127.0.0.1:$WebPort/"
$healthUrl = "http://127.0.0.1:$ApiPort/api/v1/health"
$backendProcess = $null
$frontendProcess = $null

function Test-LocalPort([int]$Port) {
  $client = [System.Net.Sockets.TcpClient]::new()
  try {
    $task = $client.ConnectAsync('127.0.0.1', $Port)
    if (-not $task.Wait(300)) {
      return $false
    }
    return $client.Connected
  } catch {
    return $false
  } finally {
    $client.Dispose()
  }
}

function Test-Url([string]$Url) {
  try {
    $response = Invoke-WebRequest -UseBasicParsing -Uri $Url -TimeoutSec 2
    return $response.StatusCode -ge 200 -and $response.StatusCode -lt 500
  } catch {
    return $false
  }
}

function Wait-Url([string]$Url, [string]$Name) {
  for ($attempt = 0; $attempt -lt 60; $attempt += 1) {
    if (Test-Url $Url) {
      return
    }
    if ($backendProcess -and $backendProcess.HasExited) {
      throw "Backend exited before $Name was ready."
    }
    if ($frontendProcess -and $frontendProcess.HasExited) {
      throw "Web frontend exited before $Name was ready."
    }
    Start-Sleep -Milliseconds 500
  }
  throw "$Name did not become ready at $Url."
}

try {
  Write-Host ''
  Write-Host 'ShotFilm Web Launcher' -ForegroundColor Cyan
  Write-Host 'Closing this window stops services started here.' -ForegroundColor DarkGray
  Write-Host ''

  if (-not (Test-LocalPort $ApiPort)) {
    if (-not (Test-Path -LiteralPath $python)) {
      throw "Missing backend Python environment: $python"
    }
    Write-Host "Starting backend on port $ApiPort..."
    $backendProcess = Start-Process `
      -FilePath $python `
      -ArgumentList '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', "$ApiPort" `
      -WorkingDirectory $backendDir `
      -NoNewWindow `
      -PassThru
  }

  if (-not (Test-LocalPort $WebPort)) {
    $npm = Get-Command npm.cmd -CommandType Application -ErrorAction Stop | Select-Object -First 1
    if (-not (Test-Path -LiteralPath (Join-Path $frontendDir 'node_modules'))) {
      throw "Missing frontend dependencies: $frontendDir\node_modules"
    }
    Write-Host "Starting web frontend on port $WebPort..."
    $frontendProcess = Start-Process `
      -FilePath $npm.Source `
      -ArgumentList 'run', 'dev', '--', '--host', '127.0.0.1', '--port', "$WebPort" `
      -WorkingDirectory $frontendDir `
      -NoNewWindow `
      -PassThru
  }

  Wait-Url $healthUrl 'Backend'
  Wait-Url $webUrl 'Web frontend'

  Start-Process $webUrl
  Write-Host ''
  Write-Host "ShotFilm is ready: $webUrl" -ForegroundColor Green
  Write-Host 'Keep this window open. Closing it stops the local web service.' -ForegroundColor Yellow
  Write-Host ''

  while ($true) {
    Start-Sleep -Seconds 1
    if ($backendProcess -and $backendProcess.HasExited) {
      throw 'Backend stopped.'
    }
    if ($frontendProcess -and $frontendProcess.HasExited) {
      throw 'Web frontend stopped.'
    }
  }
} catch {
  Write-Host ''
  Write-Host "Launch failed: $($_.Exception.Message)" -ForegroundColor Red
} finally {
  if ($frontendProcess -and -not $frontendProcess.HasExited) {
    & taskkill.exe /PID $frontendProcess.Id /T /F *> $null
  }
  if ($backendProcess -and -not $backendProcess.HasExited) {
    & taskkill.exe /PID $backendProcess.Id /T /F *> $null
  }
  Write-Host ''
  Read-Host 'Press Enter to close' | Out-Null
}
