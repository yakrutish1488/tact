@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo [tact] Проверка зависимостей для Windows...

where winget >nul 2>&1
if errorlevel 1 (
  echo [tact] winget не найден. Установите App Installer из Microsoft Store, затем повторите запуск.
  pause
  exit /b 1
)

where node >nul 2>&1
if errorlevel 1 (
  echo [tact] Установка Node.js LTS...
  winget install --id OpenJS.NodeJS.LTS --source winget -e --accept-source-agreements --accept-package-agreements
)

where yt-dlp >nul 2>&1
if errorlevel 1 (
  echo [tact] Установка yt-dlp (SoundCloud, YouTube, субтитры)...
  winget install --id yt-dlp.yt-dlp --source winget -e --accept-source-agreements --accept-package-agreements
)

where ffmpeg >nul 2>&1
if errorlevel 1 (
  echo [tact] Установка FFmpeg...
  winget install --id Gyan.FFmpeg --source winget -e --accept-source-agreements --accept-package-agreements
)

if not exist "desktop\tact.exe" (
  where gcc >nul 2>&1
  if not errorlevel 1 (
    echo [tact] Сборка desktop\tact.exe...
    windres desktop\tact.rc -O coff -o desktop\tact.res
    gcc -O2 -Wall -Wextra -Werror -mwindows desktop\tact.c desktop\tact.res -o desktop\tact.exe -lole32 -luuid -lshell32 -luser32 -lgdi32 -ldwmapi -lws2_32
  )
)

echo [tact] Создание ярлыка на рабочем столе...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut([Environment]::GetFolderPath('Desktop') + '\tact.lnk'); $sc.TargetPath = '%~dp0desktop\tact.exe'; $sc.WorkingDirectory = '%~dp0'; $sc.IconLocation = '%~dp0desktop\tact.ico'; $sc.Save()"

echo [tact] Готово! Запускаю tact...
if exist "desktop\tact.exe" (
  start "" "%~dp0desktop\tact.exe"
) else (
  start "" npm start
)
endlocal
