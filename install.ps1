& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $repo = 'yakrutish1488/tact'
  $defaultDir = Join-Path $env:LOCALAPPDATA 'tact'
  $installDir = if ($env:TACT_DIR) { $env:TACT_DIR.Trim() } else { '' }
  if (-not $installDir) {
    if (Test-Path 'D:\tact') { $defaultDir = 'D:\tact' }
    $chosen = Read-Host "[tact] Install folder (Enter = $defaultDir, or e.g. D:\tact)"
    if ($chosen -and $chosen.Trim()) {
      $installDir = $chosen.Trim().Trim('"')
    } else {
      $installDir = $defaultDir
    }
  }
  if ($installDir -match '^[A-Za-z]:?\\?$') {
    $drive = $installDir.Substring(0, 1).ToUpper()
    $installDir = "${drive}:\tact"
  }
  $releaseUrl = "https://github.com/$repo/releases/latest/download/tact-windows.zip"
  $sourceUrl = "https://github.com/$repo/archive/refs/heads/main.zip"
  $tmpZip = Join-Path $env:TEMP 'tact-install.zip'
  $tmpExtract = Join-Path $env:TEMP 'tact-install-extract'

  function Find-ToolPath([string]$exeName) {
    $cmd = Get-Command $exeName -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    $flatDirs = @(
      'C:\Program Files\nodejs',
      'C:\Program Files (x86)\nodejs',
      (Join-Path $env:LOCALAPPDATA 'Programs\nodejs'),
      (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'),
      (Join-Path $env:USERPROFILE 'scoop\shims'),
      'C:\ProgramData\chocolatey\bin',
      'C:\ffmpeg\bin'
    )
    if ($env:NVM_SYMLINK) { $flatDirs += $env:NVM_SYMLINK }
    foreach ($d in $flatDirs) {
      if ($d) {
        $p = Join-Path $d $exeName
        if (Test-Path $p) { return $p }
      }
    }
    $pkgs = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    if (Test-Path $pkgs) {
      $hit = Get-ChildItem -Path $pkgs -Filter $exeName -Recurse -Depth 3 -File -ErrorAction SilentlyContinue | Select-Object -First 1
      if ($hit) { return $hit.FullName }
    }
    return $null
  }

  function Test-NodeReady {
    $nodePath = Find-ToolPath 'node.exe'
    if (-not $nodePath) { return $false }
    try {
      $verRaw = (& $nodePath -v 2>$null).Trim().TrimStart('v')
      $parts = $verRaw.Split('.')
      $maj = [int]$parts[0]
      $min = if ($parts.Count -gt 1) { [int]$parts[1] } else { 0 }
      return ($maj -gt 22 -or ($maj -eq 22 -and $min -ge 5))
    } catch {
      return $false
    }
  }

  function Refresh-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $extra = @('C:\Program Files\nodejs', (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'))
    $env:Path = (@($machine, $user) + $extra | Where-Object { $_ }) -join ';'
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

  try {
    Write-Host '[tact] Downloading latest release...'
    Invoke-WebRequest -Uri $releaseUrl -OutFile $tmpZip -UseBasicParsing
  } catch {
    Write-Host '[tact] Release zip not found, downloading source archive from main...'
    Invoke-WebRequest -Uri $sourceUrl -OutFile $tmpZip -UseBasicParsing
  }

  if (-not (Test-Path $tmpZip)) {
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
    if (-not (Test-NodeReady)) {
      Write-Host '[tact] Installing Node.js LTS (>= 22.5)...'
      winget install --id OpenJS.NodeJS.LTS --source winget -e --accept-source-agreements --accept-package-agreements
      Refresh-SessionPath
    }
    if (-not (Find-ToolPath 'yt-dlp.exe')) {
      Write-Host '[tact] Installing yt-dlp...'
      winget install --id yt-dlp.yt-dlp --source winget -e --accept-source-agreements --accept-package-agreements
    }
    if (-not (Find-ToolPath 'ffmpeg.exe')) {
      Write-Host '[tact] Installing FFmpeg...'
      winget install --id Gyan.FFmpeg --source winget -e --accept-source-agreements --accept-package-agreements
    }
  } else {
    Write-Host '[tact] winget not found; install Node.js LTS (>= 22.5), yt-dlp, and FFmpeg manually.' -ForegroundColor Yellow
  }

  Refresh-SessionPath
  if (-not (Test-NodeReady)) {
    Write-Host '[tact] ERROR: Node.js >= 22.5 was not found. Install Node.js LTS from https://nodejs.org/ and run tact again.' -ForegroundColor Red
    return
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
    $nodeBin = Find-ToolPath 'node.exe'
    $sc.TargetPath = 'cmd.exe'
    $sc.Arguments = "/c start http://127.0.0.1:4321 && `"$nodeBin`" `"$installDir\server\server.js`""
  }
  $sc.Save()

  Write-Host "[tact] Installed to $installDir" -ForegroundColor Green
  Write-Host '[tact] Shortcut created on Desktop.' -ForegroundColor Green

  if (Test-Path $exePath) {
    Start-Process -FilePath $exePath -WorkingDirectory $installDir
  } else {
    $nodeBin = Find-ToolPath 'node.exe'
    Start-Process -FilePath $nodeBin -ArgumentList "`"$installDir\server\server.js`"" -WorkingDirectory $installDir
    Start-Sleep -Milliseconds 1200
    Start-Process 'http://127.0.0.1:4321'
  }
}
