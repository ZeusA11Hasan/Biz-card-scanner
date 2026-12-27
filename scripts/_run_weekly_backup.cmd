@echo off
cd /d "E:\business card scanner\Biz-card-scanner"
"C:\\Users\\althaf hasan\\AppData\\Local\\Programs\\Python\\Python313\\python.exe" "E:\business card scanner\Biz-card-scanner\scripts\backup_postgres.py"
powershell -ExecutionPolicy Bypass -File "E:\business card scanner\Biz-card-scanner\scripts\copy_backup_to_onedrive.ps1"
