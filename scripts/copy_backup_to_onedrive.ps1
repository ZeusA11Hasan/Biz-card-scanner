# Copies the newest Folio backup folder to OneDrive (or Documents\Folio-Backups).
# Run weekly after: python scripts\backup_postgres.py

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$srcRoot = Join-Path $root 'backups'
$latest = Get-ChildItem $srcRoot -Directory -Filter 'folio-*' |
    Sort-Object Name -Descending |
    Select-Object -First 1

if (-not $latest) {
    Write-Error 'No backups found. Run: python scripts\backup_postgres.py'
}

$oneDrive = $env:OneDrive
if (-not $oneDrive -or -not (Test-Path $oneDrive)) {
    $oneDrive = Join-Path $env:USERPROFILE 'OneDrive'
}
if (-not (Test-Path $oneDrive)) {
    $destRoot = Join-Path $env:USERPROFILE 'Documents\Folio-Backups'
    Write-Host "OneDrive not found — using $destRoot"
} else {
    $destRoot = Join-Path $oneDrive 'Folio-Backups'
}

New-Item -ItemType Directory -Force -Path $destRoot | Out-Null
$dest = Join-Path $destRoot $latest.Name
if (Test-Path $dest) {
    Remove-Item -Recurse -Force $dest
}
Copy-Item -Recurse $latest.FullName $dest
Write-Host "Copied to $dest"
Write-Host 'Keep this folder in OneDrive. Delete copies older than 14 days when convenient.'
