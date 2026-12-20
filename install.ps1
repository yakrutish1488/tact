& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

  $repo = 'yakrutish1488/tact'
  $defaultDir = Join-Path $env:LOCALAPPDATA 'tact'
  $installDir = if ($env:TACT_DIR) { $env:TACT_DIR.Trim() } else { '' }
  if (-not $installDir) {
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
  $installDir = [System.IO.Path]::GetFullPath($installDir).TrimEnd('\')

  if (Test-Path $installDir) {
    $existingItems = @(Get-ChildItem -Path $installDir -Force -ErrorAction SilentlyContinue)
    $looksLikeTact = (Test-Path (Join-Path $installDir 'server\server.js')) -or (Test-Path (Join-Path $installDir 'desktop\tact.exe'))
    if ($existingItems.Count -gt 0 -and -not $looksLikeTact) {
      $confirm = Read-Host "[tact] Folder '$installDir' is not empty and does not look like tact. Overwrite matching files? [y/N]"
      if ($confirm -notmatch '^(y|yes)$') {
        Write-Host '[tact] Cancelled.' -ForegroundColor Yellow
        return
      }
    }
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
      # node:sqlite is unflagged starting with Node.js 22.13.0
      return ($maj -gt 22 -or ($maj -eq 22 -and $min -ge 13))
    } catch {
      return $false
    }
  }

  function Refresh-SessionPath {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $preferred = @('C:\Program Files\nodejs', (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'))
    $env:Path = ($preferred + @($machine, $user) | Where-Object { $_ }) -join ';'
  }

  function Test-PortOpen([int]$port) {
    $client = New-Object Net.Sockets.TcpClient
    try {
      $ar = $client.BeginConnect('127.0.0.1', $port, $null, $null)
      if ($ar.AsyncWaitHandle.WaitOne(200, $false) -and $client.Connected) {
        $client.EndConnect($ar)
        return $true
      }
      return $false
    } catch {
      return $false
    } finally {
      $client.Close()
    }
  }

  Write-Host '[tact] Installing tact...' -ForegroundColor Cyan

  # Stop running tact.exe (closes to tray on WM_CLOSE, so stop directly; newer builds also kill child node via Job Object)
  $running = Get-Process -Name 'tact' -ErrorAction SilentlyContinue
  if ($running) {
    Write-Host '[tact] Stopping running tact instance...'
    $running | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500
  }

  # Clean up any orphan tact node.exe (handles relative paths, slash styles, or listener on port 4321)
  $normInstall = $installDir.ToLower()
  $portPids = @()
  try {
    $portPids = @(Get-NetTCPConnection -LocalPort 4321 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess)
  } catch {}
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
    $cl = if ($_.CommandLine) { $_.CommandLine.Replace('/', '\').ToLower() } else { '' }
    $isTactServer = $cl.Contains("$normInstall\server\server.js") -or ($cl.Contains('server\server.js') -and ($portPids -contains $_.ProcessId))
    if ($isTactServer -or ($portPids -contains $_.ProcessId -and $cl.Contains('server.js'))) {
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
  }

  try {
    if (Test-Path $tmpZip) { Remove-Item -Force $tmpZip }
    if (Test-Path $tmpExtract) { Remove-Item -Recurse -Force $tmpExtract }

    try {
      Write-Host '[tact] Downloading latest release...'
      Invoke-WebRequest -Uri $releaseUrl -OutFile $tmpZip -UseBasicParsing
    } catch {
      $status = $null
      try { $status = [int]$_.Exception.Response.StatusCode } catch {}
      if ($status -eq 404) {
        $ans = Read-Host '[tact] No prebuilt release archive found (404). Download source from main instead? [y/N]'
        if ($ans -notmatch '^(y|yes)$') {
          Write-Host '[tact] Cancelled.' -ForegroundColor Yellow
          return
        }
        Invoke-WebRequest -Uri $sourceUrl -OutFile $tmpZip -UseBasicParsing
      } else {
        throw "Failed to download latest release ($releaseUrl): $($_.Exception.Message)"
      }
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
  } finally {
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force $tmpExtract -ErrorAction SilentlyContinue
  }

  $hasWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
  if ($hasWinget) {
    if (-not (Test-NodeReady)) {
      if (Find-ToolPath 'node.exe') {
        Write-Host '[tact] Upgrading Node.js LTS to >= 22.13...'
        winget upgrade --id OpenJS.NodeJS.LTS --source winget -e --accept-source-agreements --accept-package-agreements
        if ($LASTEXITCODE -ne 0) {
          winget install --id OpenJS.NodeJS.LTS --source winget -e --accept-source-agreements --accept-package-agreements
        }
      } else {
        Write-Host '[tact] Installing Node.js LTS (>= 22.13)...'
        winget install --id OpenJS.NodeJS.LTS --source winget -e --accept-source-agreements --accept-package-agreements
      }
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
    Write-Host '[tact] winget not found; install Node.js LTS (>= 22.13), yt-dlp, and FFmpeg manually.' -ForegroundColor Yellow
  }

  Refresh-SessionPath
  if (-not (Test-NodeReady)) {
    Write-Host '[tact] ERROR: Node.js >= 22.13 was not found. Install Node.js LTS from https://nodejs.org/ and run tact again.' -ForegroundColor Red
    return
  }

  $exePath = Join-Path $installDir 'desktop\tact.exe'
  if (-not (Test-Path $exePath) -and (Get-Command windres -ErrorAction SilentlyContinue) -and (Get-Command gcc -ErrorAction SilentlyContinue)) {
    Write-Host '[tact] Building desktop\tact.exe...'
    Push-Location $installDir
    try {
      windres desktop/tact.rc -O coff -o desktop/tact.res
      if ($LASTEXITCODE -ne 0) { throw "windres failed with exit code $LASTEXITCODE" }
      gcc -O2 -Wall -Wextra -mwindows desktop/tact.c desktop/tact.res -o desktop/tact.exe -lole32 -luuid -lshell32 -luser32 -lgdi32 -ldwmapi -lws2_32
      if ($LASTEXITCODE -ne 0) { throw "gcc failed with exit code $LASTEXITCODE" }
    } finally {
      Pop-Location
    }
  }

  $fallbackScript = Join-Path $installDir 'start-tact.ps1'
  if (-not (Test-Path $exePath)) {
    $nodeBin = Find-ToolPath 'node.exe'
    $scriptLines = @(
      '$root = Split-Path -Parent $MyInvocation.MyCommand.Path',
      'function Test-Port([int]$p) {',
      '  $c = New-Object Net.Sockets.TcpClient',
      '  try { $ar = $c.BeginConnect("127.0.0.1",$p,$null,$null); if ($ar.AsyncWaitHandle.WaitOne(200,$false) -and $c.Connected) { $c.EndConnect($ar); return $true }; return $false } catch { return $false } finally { $c.Close() }',
      '}',
      'if (Test-Port 4321) { Start-Process "http://127.0.0.1:4321"; exit 0 }',
      "`$nodeBin = '$($nodeBin.Replace("'","''"))'",
      '$proc = Start-Process -FilePath $nodeBin -ArgumentList (''"'' + (Join-Path $root "server\server.js") + ''"'') -WorkingDirectory $root -PassThru',
      'for ($i = 0; $i -lt 50; $i++) {',
      '  if (Test-Port 4321) { Start-Process "http://127.0.0.1:4321"; exit 0 }',
      '  if ($proc.HasExited) { Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.MessageBox]::Show("tact server exited early. Check Node.js >= 22.13.","tact") | Out-Null; exit 1 }',
      '  Start-Sleep -Milliseconds 150',
      '}',
      'Start-Process "http://127.0.0.1:4321"'
    )
    Set-Content -Path $fallbackScript -Value ($scriptLines -join "`r`n") -Encoding UTF8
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
    $sc.TargetPath = 'powershell.exe'
    $sc.Arguments = "-NoProfile -ExecutionPolicy Bypass -File `"$fallbackScript`""
  }
  $sc.Save()

  Write-Host "[tact] Installed to $installDir" -ForegroundColor Green
  Write-Host '[tact] Shortcut created on Desktop.' -ForegroundColor Green

  if (Test-Path $exePath) {
    Start-Process -FilePath $exePath -WorkingDirectory $installDir
  } else {
    Start-Process -FilePath 'powershell.exe' -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$fallbackScript`"" -WorkingDirectory $installDir
  }
}
