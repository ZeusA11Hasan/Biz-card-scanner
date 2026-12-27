# Registers a weekly Windows Task: Sunday 10:00 — backup + copy to OneDrive.
# Run once in PowerShell (may prompt for elevation if required):
#   powershell -ExecutionPolicy Bypass -File scripts\schedule_weekly_backup.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$python = (Get-Command python -ErrorAction Stop).Source
$backupPy = Join-Path $root 'scripts\backup_postgres.py'
$copyPs1 = Join-Path $root 'scripts\copy_backup_to_onedrive.ps1'
$wrapper = Join-Path $root 'scripts\_run_weekly_backup.cmd'

@"
@echo off
cd /d "$root"
"$python" "$backupPy"
powershell -ExecutionPolicy Bypass -File "$copyPs1"
"@ | Set-Content -Path $wrapper -Encoding ASCII

$taskName = 'FolioWeeklyBackup'
Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue

$action = New-ScheduledTaskAction -Execute $wrapper
$trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Sunday -At 10:00am
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description 'Folio DB backup to OneDrive' | Out-Null

Write-Host "Scheduled task '$taskName' created (Sundays 10:00)."
Write-Host "Test now: schtasks /Run /TN $taskName"
