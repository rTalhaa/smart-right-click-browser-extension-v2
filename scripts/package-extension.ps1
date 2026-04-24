param(
  [string]$Version = ""
)

$ErrorActionPreference = "Stop"

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$manifestPath = Join-Path $repoRoot "manifest.json"
$distDir = Join-Path $repoRoot "dist"

if (-not (Test-Path $manifestPath)) {
  throw "manifest.json was not found."
}

$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
$packageVersion = if ($Version) { $Version } else { $manifest.version }
$zipName = "smart-right-click-$packageVersion.zip"
$zipPath = Join-Path $distDir $zipName
$stagingDir = Join-Path $distDir "smart-right-click"

if (Test-Path $stagingDir) {
  Remove-Item -LiteralPath $stagingDir -Recurse -Force
}

New-Item -ItemType Directory -Force -Path $stagingDir | Out-Null
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

$includePaths = @(
  "manifest.json",
  "background.js",
  "contentScript.js",
  "overlay.css",
  "config.example.js",
  "options.html",
  "options.css",
  "options.js",
  "popup.html",
  "popup.css",
  "popup.js",
  "icons",
  "NOTICE.md",
  "README.md"
)

foreach ($relativePath in $includePaths) {
  $source = Join-Path $repoRoot $relativePath
  $target = Join-Path $stagingDir $relativePath

  if (-not (Test-Path $source)) {
    throw "Required package path is missing: $relativePath"
  }

  if ((Get-Item $source).PSIsContainer) {
    Copy-Item -LiteralPath $source -Destination $target -Recurse
  } else {
    New-Item -ItemType Directory -Force -Path (Split-Path $target -Parent) | Out-Null
    Copy-Item -LiteralPath $source -Destination $target
  }
}

if (Test-Path $zipPath) {
  Remove-Item -LiteralPath $zipPath -Force
}

Compress-Archive -Path (Join-Path $stagingDir "*") -DestinationPath $zipPath -Force
Write-Host "Packaged extension: $zipPath"
