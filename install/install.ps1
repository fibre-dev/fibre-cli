# Install the Fibre CLI on Windows (PowerShell):
#
#   irm https://fibre.dev/install.ps1 | iex
#
# Downloads the standalone fibre.exe from the latest release, checks its SHA-256, puts it in
# %USERPROFILE%\.fibre\bin and adds that folder to your PATH. Choose another folder with $env:FIBRE_INSTALL_DIR,
# a version with $env:FIBRE_VERSION (such as v0.1.0), or another place to download from with $env:FIBRE_DOWNLOAD_BASE.
$ErrorActionPreference = "Stop"

$repo = "fibre-dev/fibre-cli"
$dir = if ($env:FIBRE_INSTALL_DIR) { $env:FIBRE_INSTALL_DIR } else { Join-Path $env:USERPROFILE ".fibre\bin" }
$asset = "fibre-windows-x64.exe"
$base = if ($env:FIBRE_DOWNLOAD_BASE) { $env:FIBRE_DOWNLOAD_BASE } elseif ($env:FIBRE_VERSION) { "https://github.com/$repo/releases/download/$($env:FIBRE_VERSION)" } else { "https://github.com/$repo/releases/latest/download" }

if (-not [Environment]::Is64BitOperatingSystem) { throw "fibre: only 64-bit Windows is supported" }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ([Guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Write-Host "Downloading $asset..."
  Invoke-WebRequest -UseBasicParsing "$base/$asset" -OutFile (Join-Path $tmp "fibre.exe")
  Invoke-WebRequest -UseBasicParsing "$base/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS")

  $expected = (Get-Content (Join-Path $tmp "SHA256SUMS") | Where-Object { $_ -match " $([regex]::Escape($asset))$" }) -replace " .*$", ""
  $actual = (Get-FileHash (Join-Path $tmp "fibre.exe") -Algorithm SHA256).Hash.ToLower()
  if (-not $expected -or $expected -ne $actual) { throw "fibre: the download does not match its checksum; nothing was installed" }

  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Move-Item -Force (Join-Path $tmp "fibre.exe") (Join-Path $dir "fibre.exe")
} finally {
  Remove-Item -Recurse -Force $tmp
}

$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (($userPath -split ";") -notcontains $dir) {
  [Environment]::SetEnvironmentVariable("Path", "$dir;$userPath", "User")
  Write-Host "Added $dir to your PATH (open a new terminal to use it)."
}
Write-Host "Installed $(& (Join-Path $dir 'fibre.exe') --version) in $dir\fibre.exe"
Write-Host ""
Write-Host "Next: fibre login"
