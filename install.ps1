& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $repo = 'yakrutish1488/tact'
  $installDir = Join-Path $env:LOCALAPPDATA 'tact'
  $releaseUrl = "https://github.com/$repo/releases/latest/download/tact-windows.zip"
  $sourceUrl = "https://github.com/$repo/archive/refs/heads/main.zip"
  $tmpZip = Join-Path $env:TEMP 'tact-install.zip'
  $tmpExtract = Join-Path $env:TEMP 'tact-install-extract'

  function Test-ToolInstalled([string]$exeName) {
    if (Get-Command $exeName -ErrorAction SilentlyContinue) { return $true }
    $flatDirs = @(
      (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'),
      (Join-Path $env:USERPROFILE 'scoop\shims'),
      'C:\ProgramData\chocolatey\bin',
      'C:\ffmpeg\bin',
      'C:\Program Files\nodejs'
    )
    foreach ($d in $flatDirs) {
      if ($d -and (Test-Path (Join-Path $d $exeName))) { return $true }
    }
    $pkgs = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    if (Test-Path $pkgs) {
      $hit = Get-ChildItem -Path $pkgs -Filter $exeName -Recurse -Depth 3 -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($hit) { return $true }
    }
    return $false
  }

  function Refresh-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = (@($machine, $user) | Where-Object { $_ }) -join ';'
  }

  Write-Host '[tact] Installing tact...' -ForegroundColor Cyan

  $running = Get-Process -Name 'tact' -ErrorAction SilentlyContinue
  if ($running) {
    Write-Host '[tact] Stopping running tact instance...'
    $running | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 600
  }

  if (Test-Path $tmpZip) { Remove-Item -Force $tmpZip }
  if (Test-Path $tmpExtract) { Remove-Item -Recurse -Force $tmpExtract }

  $downloaded = $false
  try {
    Write-Host '[tact] Downloading latest release...'
    Invoke-WebRequest -Uri $releaseUrl -OutFile $tmpZip -UseBasicParsing
    $downloaded = $true
  } catch {
    Write-Host '[tact] Release zip not found, downloading source archive from main...'
    Invoke-WebRequest -Uri $sourceUrl -OutFile $tmpZip -UseBasicParsing
    $downloaded = $true
  }

  if (-not $downloaded -or -not (Test-Path $tmpZip)) {
    throw 'Failed to download tact archive from GitHub.'
  }

  New-Item -ItemType Directory -Path $tmpExtract | Out-Null
  Expand-Archive -Path $tmpZip -DestinationPath $tmpExtract -Force

  $payloadDir = $tmpExtract
  $topItems = Get-ChildItem -Path $tmpExtract
  if ($topItems.Count -eq 1 -and $topItems[0].PSIsContainer) {
    $payloadDir = $topItems[0].FullName
  }

  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
  Get-ChildItem -Path $payloadDir -Force | ForEach-Object {
    if ($_.Name -eq 'data') { return }
    $dest = Join-Path $installDir $_.Name
    if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }
    Copy-Item -Path $_.FullName -Destination $dest -Recurse -Force
  }

  Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $tmpExtract -ErrorAction SilentlyContinue

  $hasWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
  if ($hasWinget) {
    if (-not (Test-ToolInstalled 'node.exe')) {
      Write-Host '[tact] Installing Node.js LTS...'
      winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
      Refresh-SessionPath
    }
    if (-not (Test-ToolInstalled 'yt-dlp.exe')) {
      Write-Host '[tact] Installing yt-dlp...'
      winget install --id yt-dlp.yt-dlp -e --accept-source-agreements --accept-package-agreements
    }
    if (-not (Test-ToolInstalled 'ffmpeg.exe')) {
      Write-Host '[tact] Installing FFmpeg...'
      winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
    }
  } else {
    Write-Host '[tact] winget not found; install Node.js LTS, yt-dlp, and FFmpeg manually if needed.' -ForegroundColor Yellow
  }

  $exePath = Join-Path $installDir 'desktop\tact.exe'
  if (-not (Test-Path $exePath) -and (Get-Command windres -ErrorAction SilentlyContinue) -and (Get-Command gcc -ErrorAction SilentlyContinue)) {
    Write-Host '[tact] Building desktop\tact.exe...'
    Push-Location $installDir
    try {
      windres desktop/tact.rc -O coff -o desktop/tact.res
      gcc -O2 -Wall -Wextra -Werror -mwindows desktop/tact.c desktop/tact.res -o desktop/tact.exe -lole32 -luuid -lshell32 -luser32 -lgdi32 -ldwmapi -lws2_32
    } finally {
      Pop-Location
    }
  }

  $ws = New-Object -ComObject WScript.Shell
  $shortcutPath = Join-Path ([Environment]::GetFolderPath('Desktop')) 'tact.lnk'
  $sc = $ws.CreateShortcut($shortcutPath)
  $iconPath = Join-Path $installDir 'desktop\tact.ico'
  if (Test-Path $iconPath) { $sc.IconLocation = $iconPath }
  $sc.WorkingDirectory = $installDir
  if (Test-Path $exePath) {
    $sc.TargetPath = $exePath
  } else {
    $sc.TargetPath = 'cmd.exe'
    $sc.Arguments = "/c start http://127.0.0.1:4321 && node `"$installDir\server\server.js`""
  }
  $sc.Save()

  Write-Host "[tact] Installed to $installDir" -ForegroundColor Green
  Write-Host '[tact] Shortcut created on Desktop.' -ForegroundColor Green

  if (Test-Path $exePath) {
    Start-Process -FilePath $exePath -WorkingDirectory $installDir
  } else {
    Start-Process -FilePath 'node' -ArgumentList "`"$installDir\server\server.js`"" -WorkingDirectory $installDir
    Start-Sleep -Milliseconds 1200
    Start-Process 'http://127.0.0.1:4321'
  }
}
