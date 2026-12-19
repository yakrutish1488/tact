@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

where cloudflared >nul 2>&1
if errorlevel 1 (
  echo [tact] Установка Cloudflare Tunnel (cloudflared)...
  winget install --id Cloudflare.cloudflared --source winget -e --accept-source-agreements --accept-package-agreements
)

echo [tact] Запуск защищённой HTTPS-ссылки для телефонов и друзей (работает через 4G/5G без одного Wi-Fi).
echo [tact] Скопируйте ссылку вида https://xxxx.trycloudflare.com из вывода ниже и откройте её на телефоне!
echo [tact] Убедитесь, что tact.exe запущен на ПК.
echo.
cloudflared tunnel --url http://127.0.0.1:4321
endlocal
