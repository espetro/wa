#Requires -Version 5.1
<#
.SYNOPSIS
Installs wa for Windows natively.

.DESCRIPTION
Downloads the native Windows release archive, verifies its SHA-256 with
Get-FileHash, extracts wa.exe into %LOCALAPPDATA%\Programs\wa, and offers to
put that directory on your PATH.

wa keeps its state in %LOCALAPPDATA%\wa (the device database, the token files
and the hub log). Nothing outside that directory is written.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\install.ps1

.EXAMPLE
.\install.ps1 -InstallDir C:\Tools\wa

.EXAMPLE
irm https://raw.githubusercontent.com/espetro/wa/main/install.ps1 | iex
#>
[CmdletBinding()]
param(
  [string]$Version = $(if ($env:WA_VERSION) { $env:WA_VERSION } else { "0.1.0" }),
  [string]$InstallDir = $(if ($env:WA_INSTALL_DIR) { $env:WA_INSTALL_DIR } else { "" }),
  [string]$BaseUrl = $(if ($env:WA_BASE_URL) { $env:WA_BASE_URL } else { "" }),
  [string]$LatestApiUrl = $(if ($env:WA_LATEST_API_URL) { $env:WA_LATEST_API_URL } else { "" }),
  [string]$Asset = "",
  [string]$OutDir = "",
  [switch]$DownloadOnly,
  [switch]$AddPath,
  [switch]$NoPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = "espetro/wa"
$Version = $Version.TrimStart("v")

function Write-Step([string]$Message) {
  Write-Host $Message
}

function Save-File([string]$Url, [string]$Dest) {
  Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
}

if ($Version -eq "latest") {
  # The asset name holds the version, so "latest" has to be resolved to a
  # concrete version before the archive can be named. This happens before
  # the base URL is decided, so a mirror serves the version the API named.
  $api = if ($LatestApiUrl) { $LatestApiUrl } else { "https://api.github.com/repos/$Repo/releases/latest" }
  try {
    $release = Invoke-RestMethod -Uri $api -Headers @{ "User-Agent" = "wa-installer" }
  } catch {
    throw "Could not resolve the latest release from $api; pin a version with -Version <version>."
  }
  $tag = ""
  if ($release -and ($release.PSObject.Properties.Name -contains "tag_name")) {
    $tag = [string]$release.tag_name
  }
  if (-not $tag) {
    throw "The latest release at $api has no tag_name; pin a version with -Version <version>."
  }
  $Version = $tag.TrimStart("v")
  if (-not $Version) {
    throw "The latest release at $api has an unusable tag: $tag; pin a version with -Version <version>."
  }
  Write-Step "Resolved latest to $Version"
}
if (-not $BaseUrl) {
  $BaseUrl = "https://github.com/$Repo/releases/download/v$Version"
}
$BaseUrl = $BaseUrl.TrimEnd("/")

if (-not $InstallDir) {
  if (-not $env:LOCALAPPDATA) {
    throw "LOCALAPPDATA is not set; pass -InstallDir to choose where wa is installed."
  }
  $InstallDir = Join-Path $env:LOCALAPPDATA "Programs\wa"
}
if (-not $Asset) {
  $Asset = "wa-$Version-windows-x64.zip"
}

function Get-ExpectedHash([string]$AssetName, [string]$TempDir) {
  # The release ships one SHA256SUMS manifest for all the archives, so the
  # checksum of the asset we downloaded has to be in it.
  $sumsFile = Join-Path $TempDir "SHA256SUMS"
  try {
    Save-File "$BaseUrl/SHA256SUMS" $sumsFile
  } catch {
    throw "Could not fetch SHA256SUMS from $BaseUrl"
  }
  foreach ($line in Get-Content $sumsFile) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(\S+)\s*$' -and $Matches[2] -eq $AssetName) {
      return $Matches[1].ToLowerInvariant()
    }
  }
  throw "SHA256SUMS has no entry for $AssetName"
}

function Test-OnPath([string]$Dir) {
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $user) { return $false }
  foreach ($entry in $user -split ";") {
    if ($entry.Trim().TrimEnd("\") -ieq $Dir.TrimEnd("\")) { return $true }
  }
  return $false
}

function Add-ToUserPath([string]$Dir) {
  $user = [Environment]::GetEnvironmentVariable("Path", "User")
  $new = if ($user) { "$user;$Dir" } else { $Dir }
  [Environment]::SetEnvironmentVariable("Path", $new, "User")
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("wa-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir | Out-Null
try {
  $zipPath = Join-Path $TempDir $Asset
  Write-Step "Downloading $Asset from $BaseUrl"
  Save-File "$BaseUrl/$Asset" $zipPath
  $expected = Get-ExpectedHash $Asset $TempDir
  $actual = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    throw "Checksum mismatch for $Asset (expected $expected, got $actual)"
  }
  Write-Step "Verified SHA-256: $actual"

  if ($DownloadOnly) {
    if (-not $OutDir) { $OutDir = (Get-Location).Path }
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    $dest = Join-Path $OutDir $Asset
    Copy-Item -Path $zipPath -Destination $dest -Force
    Write-Step "Verified archive saved to $dest"
    return
  }

  # The archive holds exactly one file: wa.exe. Anything else is not the
  # archive we ship, so it is refused rather than installed.
  $extractDir = Join-Path $TempDir "extract"
  New-Item -ItemType Directory -Path $extractDir | Out-Null
  Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
  $files = @(Get-ChildItem -Path $extractDir -Recurse -File)
  if ($files.Count -ne 1) {
    $names = ($files | ForEach-Object { $_.FullName }) -join ", "
    throw "The archive holds $($files.Count) files, expected exactly wa.exe (found: $names)"
  }
  $exe = $files[0]
  if ($exe.Name -ne "wa.exe") {
    throw "The archive holds $($exe.Name), expected wa.exe"
  }
  $root = (Resolve-Path $extractDir).Path
  if (-not $exe.FullName.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
    throw "The archive holds $($exe.FullName), which is outside the archive root"
  }

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $target = Join-Path $InstallDir "wa.exe"
  Copy-Item -Path $exe.FullName -Destination $target -Force
  Write-Step ""
  Write-Step "Installed wa $Version at $target"

  if ($env:LOCALAPPDATA) {
    Write-Step "wa keeps its state in $(Join-Path $env:LOCALAPPDATA 'wa')"
  }

  if (-not (Test-OnPath $InstallDir)) {
    if ($NoPath) {
      Write-Step ""
      Write-Step "$InstallDir is not on your PATH. Add it with:"
      Write-Step "  [Environment]::SetEnvironmentVariable('Path', `$([Environment]::GetEnvironmentVariable('Path','User')) + ';$InstallDir', 'User')"
    } elseif ($AddPath) {
      Add-ToUserPath $InstallDir
      Write-Step ""
      Write-Step "Added $InstallDir to your PATH. Open a new terminal to use wa."
    } else {
      Write-Step ""
      $answer = Read-Host "Add $InstallDir to your PATH? [Y/n]"
      if ($answer -eq "" -or $answer -match "^[Yy]") {
        Add-ToUserPath $InstallDir
        Write-Step "Added $InstallDir to your PATH. Open a new terminal to use wa."
      }
    }
  }

  Write-Step ""
  Write-Step "Next steps:"
  Write-Step "  wa pair --phone +15550000001   # link with an 8-character pair code (or: wa pair --qr)"
  Write-Step "  wa tui                         # open the terminal interface"
} finally {
  if (Test-Path $TempDir) {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
