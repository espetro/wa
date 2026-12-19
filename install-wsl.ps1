#Requires -Version 5.1
<#
.SYNOPSIS
Installs wa for Windows inside WSL2 using the static Linux release build.

.DESCRIPTION
This installs the Linux build inside WSL2. It is the WSL2 path only: for the
native Windows binary use install.ps1, which needs no WSL2 at all.

The script downloads the release tarball on Windows, verifies its SHA-256 with
Get-FileHash, and extracts the static musl binary (linux-x64-musl, or
linux-arm64-gnu on ARM64) into your WSL2 distribution.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\install-wsl.ps1

.EXAMPLE
.\install-wsl.ps1 -Distro Ubuntu -InstallDir /usr/local/bin

.EXAMPLE
irm https://raw.githubusercontent.com/espetro/wa/main/install-wsl.ps1 | iex
#>
[CmdletBinding()]
param(
  [string]$Version = $(if ($env:WA_VERSION) { $env:WA_VERSION } else { "0.1.0" }),
  [string]$InstallDir = $(if ($env:WA_INSTALL_DIR) { $env:WA_INSTALL_DIR } else { "" }),
  [string]$Distro = "",
  [string]$BaseUrl = $(if ($env:WA_BASE_URL) { $env:WA_BASE_URL } else { "" }),
  [string]$LatestApiUrl = $(if ($env:WA_LATEST_API_URL) { $env:WA_LATEST_API_URL } else { "" }),
  [string]$Asset = "",
  [string]$OutDir = "",
  [switch]$DownloadOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$Repo = "espetro/wa"
$Version = $Version.TrimStart("v")

function Write-Step([string]$Message) {
  Write-Host $Message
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

function Get-WslArgs {
  if ($Distro) { return @("-d", $Distro) }
  return @()
}

function Assert-Wsl {
  $wsl = Get-Command "wsl.exe" -ErrorAction SilentlyContinue
  if (-not $wsl) {
    Write-Error @"
WSL2 is required to run wa on Windows, and wsl.exe was not found.
Install WSL2 and Ubuntu from an elevated PowerShell window:
  wsl --install -d Ubuntu
Restart Windows if prompted, open Ubuntu once to create your Linux user, then
re-run this script. Or pass -DownloadOnly to fetch and verify the tarball only.
"@
  }
  $wslArgs = Get-WslArgs
  & wsl.exe @wslArgs -- uname -s 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    $target = if ($Distro) { $Distro } else { "Ubuntu" }
    $detail = if ($Distro) { " (distro '$Distro' not found)" } else { "" }
    Write-Error @"
WSL2 is installed, but no Linux distribution is ready$detail.
Install and initialize one from PowerShell:
  wsl --install -d $target
Open $target once to finish creating your user, then re-run this script.
"@
  }
}

function Save-VerifiedFile([string]$Url, [string]$Dest) {
  Invoke-WebRequest -Uri $Url -OutFile $Dest -UseBasicParsing
}

function Get-ExpectedHash([string]$AssetName, [string]$TempDir) {
  # The release ships one SHA256SUMS manifest for all the tarballs, so the
  # checksum of the asset we downloaded has to be in it.
  $sumsFile = Join-Path $TempDir "SHA256SUMS"
  try {
    Save-VerifiedFile "$BaseUrl/SHA256SUMS" $sumsFile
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

$wslArgs = @()
if (-not $DownloadOnly) {
  Assert-Wsl
  $wslArgs = Get-WslArgs
}

if (-not $Asset) {
  if ($DownloadOnly) {
    $Asset = "wa-$Version-linux-x64-musl.tar.gz"
  } else {
    $machine = (& wsl.exe @wslArgs -- uname -m).Trim()
    switch ($machine) {
      "x86_64" { $Asset = "wa-$Version-linux-x64-musl.tar.gz" }
      { $_ -in @("aarch64", "arm64") } { $Asset = "wa-$Version-linux-arm64-gnu.tar.gz" }
      default { throw "Unsupported WSL2 architecture: $machine" }
    }
  }
}

$TempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("wa-install-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TempDir | Out-Null
try {
  $tarPath = Join-Path $TempDir $Asset
  Write-Step "Downloading $Asset from $BaseUrl"
  Save-VerifiedFile "$BaseUrl/$Asset" $tarPath
  $expected = Get-ExpectedHash $Asset $TempDir
  $actual = (Get-FileHash -Path $tarPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    throw "Checksum mismatch for $Asset (expected $expected, got $actual)"
  }
  Write-Step "Verified SHA-256: $actual"

  if ($DownloadOnly) {
    if (-not $OutDir) { $OutDir = (Get-Location).Path }
    New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    $dest = Join-Path $OutDir $Asset
    Copy-Item -Path $tarPath -Destination $dest -Force
    Write-Step "Verified archive saved to $dest"
    return
  }

  $tarWsl = (& wsl.exe @wslArgs -- wslpath -a -u ($tarPath -replace '\\', '/')).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $tarWsl) {
    throw "Could not map $tarPath into WSL2 with wslpath"
  }

  # Resolve WSL home directory once so $targetDir can be built from it.
  $wslHome = (& wsl.exe @wslArgs -- sh -c 'printf %s "$HOME"').Trim()
  if ($LASTEXITCODE -ne 0 -or -not $wslHome) {
    throw "Could not resolve the WSL2 home directory"
  }

  if (-not $InstallDir) {
    $targetDir = "$wslHome/.local/bin"
  } elseif ($InstallDir.StartsWith("~/")) {
    $targetDir = "$wslHome/" + $InstallDir.Substring(2)
  } else {
    $targetDir = $InstallDir
  }

  $installScript = @'
set -eu
dest="$2"
mkdir -p "$dest"
tar -xzf "$1" -C "$dest"
chmod 0755 "$dest/wa"
WA_AUTOSTART=0 "$dest/wa" --help >/dev/null
printf '%s\n' "$dest"
'@
  $resolvedDir = (& wsl.exe @wslArgs -- sh -c $installScript -- $tarWsl $targetDir).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $resolvedDir) {
    throw "Installing wa inside WSL2 failed"
  }

  $distroLabel = if ($Distro) { $Distro } else { (& wsl.exe -l -q | Select-Object -First 1).Trim() }
  $onPath = (& wsl.exe @wslArgs -- sh -lc "case `":`$PATH:`" in *`":${resolvedDir}:`"*) echo yes ;; *) echo no ;; esac").Trim()
  Write-Step ""
  Write-Step "Installed wa $Version inside WSL2 ($distroLabel) at $resolvedDir/wa"
  if ($onPath -ne "yes") {
    Write-Step ""
    Write-Step "$resolvedDir is not on your WSL PATH. Add it inside WSL with:"
    Write-Step "  echo 'export PATH=`"${resolvedDir}:\$PATH`"' >> ~/.bashrc"
    Write-Step "  source ~/.bashrc"
  }
  Write-Step ""
  Write-Step "Next steps (inside WSL2):"
  Write-Step "  wsl -d $distroLabel"
  Write-Step "  wa pair --phone +15550000001   # link with an 8-character pair code (or: wa pair --qr)"
  Write-Step "  wa tui                         # open the terminal interface"
} finally {
  if (Test-Path $TempDir) {
    Remove-Item -Path $TempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
