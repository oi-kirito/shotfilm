param(
  [string]$DownloadBaseUrl = ''
)

$ErrorActionPreference = 'Stop'

$desktopDir = Split-Path -Parent $PSScriptRoot
$releaseDir = Join-Path $desktopDir 'release'
$stableDir = Join-Path $releaseDir 'stable'
$installer = Join-Path $releaseDir 'ShotFilm-Setup.exe'
$blockmap = Join-Path $releaseDir 'ShotFilm-Setup.exe.blockmap'

foreach ($required in @($installer)) {
  if (-not (Test-Path -LiteralPath $required)) {
    throw "Missing release file: $required"
  }
}

New-Item -ItemType Directory -Path $stableDir -Force | Out-Null
Copy-Item -LiteralPath $installer -Destination (Join-Path $stableDir 'ShotFilm-Setup.exe') -Force
if (Test-Path -LiteralPath $blockmap) {
  Copy-Item -LiteralPath $blockmap -Destination (Join-Path $stableDir 'ShotFilm-Setup.exe.blockmap') -Force
}

$package = Get-Content -LiteralPath (Join-Path $desktopDir 'package.json') -Raw | ConvertFrom-Json
$size = (Get-Item -LiteralPath $installer).Length
$sha512Stream = [System.IO.File]::OpenRead($installer)
try {
  $sha512Bytes = [System.Security.Cryptography.SHA512]::Create().ComputeHash($sha512Stream)
} finally {
  $sha512Stream.Dispose()
}
$sha512 = [Convert]::ToBase64String($sha512Bytes)
$releaseDate = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
$yaml = @"
version: $($package.version)
files:
  - url: ShotFilm-Setup.exe
    sha512: $sha512
    size: $size
path: ShotFilm-Setup.exe
sha512: $sha512
releaseDate: '$releaseDate'
"@
$stableManifest = Join-Path $stableDir 'latest.yml'
[System.IO.File]::WriteAllText($stableManifest, $yaml, [System.Text.UTF8Encoding]::new($false))

if ($DownloadBaseUrl.Trim()) {
  $base = $DownloadBaseUrl.Trim().TrimEnd('/')
  if (-not $base.StartsWith('https://')) {
    throw 'DownloadBaseUrl must use HTTPS.'
  }
  $yaml = Get-Content -LiteralPath $stableManifest -Raw
  $yaml = [regex]::Replace($yaml, '(?m)^url:\s*.*$', "url: $base/ShotFilm-Setup.exe")
  [System.IO.File]::WriteAllText($stableManifest, $yaml, [System.Text.UTF8Encoding]::new($false))
}

$hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "Update files: $stableDir"
Write-Host "Installer bytes: $size"
Write-Host "SHA256: $hash"
