<#
.SYNOPSIS
  Installs clang (LLVM) if missing and ensures it is on PATH (persisted).

.DESCRIPTION
  - If clang is already on PATH, does nothing.
  - Otherwise installs LLVM via winget (falls back to choco/scoop if present).
  - Adds the LLVM bin dir to the User PATH (persists for new terminals) and
    to the current session, so clang works immediately.

.PARAMETER Machine
  Add to the Machine (system) PATH instead of User. Requires admin.

.EXAMPLE
  pwsh -File scripts/setup-clang.ps1
#>
[CmdletBinding()]
param(
  [switch]$Machine
)

$ErrorActionPreference = 'Stop'

function Test-Clang { [bool](Get-Command clang -ErrorAction SilentlyContinue) }

if (Test-Clang) {
  Write-Host "clang already on PATH: $((Get-Command clang).Source)" -ForegroundColor Green
  clang --version
  return
}

# --- Locate an existing install, otherwise install one ---
$candidates = @(
  "$env:ProgramFiles\LLVM\bin",
  "${env:ProgramFiles(x86)}\LLVM\bin",
  "$env:LOCALAPPDATA\Programs\LLVM\bin"
)
$llvmBin = $candidates | Where-Object { Test-Path (Join-Path $_ 'clang.exe') } | Select-Object -First 1

if (-not $llvmBin) {
  Write-Host "clang not found - installing LLVM..." -ForegroundColor Cyan
  if (Get-Command winget -ErrorAction SilentlyContinue) {
    winget install --id LLVM.LLVM --silent --accept-package-agreements --accept-source-agreements
  } elseif (Get-Command choco -ErrorAction SilentlyContinue) {
    choco install llvm -y          # choco adds to PATH automatically
  } elseif (Get-Command scoop -ErrorAction SilentlyContinue) {
    scoop install llvm             # scoop shims onto PATH automatically
  } else {
    throw "No package manager found (winget/choco/scoop). Install one or get LLVM from https://releases.llvm.org/"
  }

  $llvmBin = $candidates | Where-Object { Test-Path (Join-Path $_ 'clang.exe') } | Select-Object -First 1
  # choco/scoop may have already PATHed it; re-check command availability.
  if (-not $llvmBin -and (Test-Clang)) {
    Write-Host "clang installed and already on PATH." -ForegroundColor Green
    clang --version
    return
  }
  if (-not $llvmBin) { throw "Install finished but clang.exe was not found in expected locations." }
}

# --- Persist to PATH ---
$scope = if ($Machine) { 'Machine' } else { 'User' }
$current = [Environment]::GetEnvironmentVariable('Path', $scope)
if (($current -split ';') -notcontains $llvmBin) {
  $new = if ([string]::IsNullOrEmpty($current)) { $llvmBin } else { $current.TrimEnd(';') + ';' + $llvmBin }
  [Environment]::SetEnvironmentVariable('Path', $new, $scope)
  Write-Host "Added '$llvmBin' to $scope PATH." -ForegroundColor Green
} else {
  Write-Host "'$llvmBin' already in $scope PATH." -ForegroundColor Yellow
}

# --- Make it work in this session too ---
if (($env:Path -split ';') -notcontains $llvmBin) {
  $env:Path = $env:Path.TrimEnd(';') + ';' + $llvmBin
}

Write-Host "Done. New terminals will pick this up automatically." -ForegroundColor Green
clang --version
