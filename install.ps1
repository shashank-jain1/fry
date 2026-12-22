# Install Fry on Windows 10 or 11 with one command. No administrator, and nothing needed
# beforehand: without a recent Node.js it brings its own, kept in Fry's folder for Fry alone.
#
#   irm https://raw.githubusercontent.com/shashank-jain1/fry/main/install.ps1 | iex
#
# To remove it again (settings and sessions stay):
#
#   $env:FRY_UNINSTALL=1; irm https://raw.githubusercontent.com/shashank-jain1/fry/main/install.ps1 | iex
#
# Environment:
#   FRY_VERSION          a version such as 0.2.0 (default: the latest release)
#   FRY_PREFIX           where to install (default: %LOCALAPPDATA%\fry)
#   FRY_NO_MODIFY_PATH   set to 1 to leave your PATH alone
#   FRY_NODE             "own" to use Fry's own Node.js even when a recent one is installed
#   FRY_TARBALL          a local fry-windows*.tar.gz to install instead of downloading
#   FRY_REPO             the GitHub repository (default: shashank-jain1/fry)
#   FRY_NODE_MIRROR      where Node.js comes from (default: https://nodejs.org/dist)

# In a block of its own, so nothing is left behind in the window it is pasted into, and a
# download cut short does nothing.
& {
  $ErrorActionPreference = 'Stop'
  # The progress bar makes downloads many times slower in Windows PowerShell.
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $nodeMajor = 24
  $nodeMinor = 11

  function Fetch($url, $file) { Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file }

  function Check($file, $sums, $name) {
    $line = Get-Content $sums | Where-Object { ($_ -split '\s+')[1] -eq $name } | Select-Object -First 1
    if (-not $line) { throw "$name is not listed in the published checksums." }
    $want = ($line -split '\s+')[0]
    $got = (Get-FileHash -Algorithm SHA256 $file).Hash
    if ($got -ne $want) { throw "Checksum mismatch for ${name}: expected $want, got $got. Nothing was installed." }
  }

  # Is this Node.js new enough? Fry needs node:sqlite.
  function Recent($node) {
    try { $v = (& $node -p process.versions.node) -split '\.' } catch { return $false }
    return ([int]$v[0] -gt $nodeMajor) -or ([int]$v[0] -eq $nodeMajor -and [int]$v[1] -ge $nodeMinor)
  }

  # Windows' own tar: another one on the PATH reads "C:\..." as the name of a computer.
  function Unpack($file, $to) {
    New-Item -ItemType Directory -Force $to | Out-Null
    & "$env:SystemRoot\System32\tar.exe" -xf $file -C $to
    if ($LASTEXITCODE -ne 0) { throw "Could not unpack $file." }
  }

  # A link to a folder that needs no administrator. Only the link is removed, never what it names.
  function Point($link, $target) {
    if (Test-Path -LiteralPath $link) { [IO.Directory]::Delete($link) }
    New-Item -ItemType Junction -Path $link -Target $target | Out-Null
  }

  # As it is stored: reading it the plain way would write %USERPROFILE% out in full.
  function Edit-UserPath([scriptblock]$change) {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    try {
      $old = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')
      $new = [string](& $change $old)
      if ($new -eq $old) { return $false }
      $key.SetValue('Path', $new, 'ExpandString')
    } finally { $key.Close() }
    # Setting any variable tells open programs that the settings changed.
    [Environment]::SetEnvironmentVariable('FRY_INSTALLED', '1', 'User')
    [Environment]::SetEnvironmentVariable('FRY_INSTALLED', $null, 'User')
    return $true
  }

  $repo = if ($env:FRY_REPO) { $env:FRY_REPO } else { 'shashank-jain1/fry' }
  $prefix = if ($env:FRY_PREFIX) { $env:FRY_PREFIX } else { Join-Path $env:LOCALAPPDATA 'fry' }
  $app = Join-Path $prefix 'app'
  $bin = Join-Path $prefix 'bin'
  $command = Join-Path $bin 'fry.cmd'

  if ($env:FRY_UNINSTALL) {
    if (-not (Test-Path $command)) { Write-Host "Fry is not installed in $prefix."; return }
    # The shortcuts first: they start what is about to go.
    try { & $command shortcuts remove } catch { }
    if (Test-Path "$app\current") { [IO.Directory]::Delete("$app\current") }
    if (Test-Path "$app\node\current") { [IO.Directory]::Delete("$app\node\current") }
    # Windows keeps the files of a program for a moment after it has ended.
    for ($try = 1; Test-Path -LiteralPath $app; $try++) {
      try { Remove-Item -Recurse -Force -LiteralPath $app -ErrorAction Stop }
      catch {
        if ($try -ge 20) { throw "Some files in $app are in use. Stop Fry (fry hey stop) and run this again." }
        Start-Sleep -Milliseconds 500
      }
    }
    Remove-Item -Force -LiteralPath $command
    if (-not (Get-ChildItem $bin)) { Remove-Item -LiteralPath $bin }
    # Taken out the way it was put in, so the rest is exactly as it was.
    Edit-UserPath { param($old) if ($old.EndsWith(";$bin")) { $old.Substring(0, $old.Length - $bin.Length - 1) } else { $old.Replace("$bin;", '') } } | Out-Null
    Write-Host "Fry is removed. Your settings ($HOME\.config\fry) and sessions ($HOME\.local\share\fry) are still there."
    return
  }

  # The real processor: a 32-bit or emulated PowerShell says something else about itself.
  $machine = [string](Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE
  $arch = switch ($machine) { 'AMD64' { 'x64' } 'ARM64' { 'arm64' } default { throw "Fry has no build for this processor ($machine)." } }
  if (-not (Test-Path "$env:SystemRoot\System32\tar.exe")) { throw 'Fry needs Windows 10 version 1803 or newer.' }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("fry-install-" + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory $tmp | Out-Null
  try {
    if ($env:FRY_TARBALL) {
      Copy-Item $env:FRY_TARBALL "$tmp\fry.tar.gz"
      $sums = Join-Path (Split-Path $env:FRY_TARBALL) 'SHA256SUMS'
      if (Test-Path $sums) { Check "$tmp\fry.tar.gz" $sums (Split-Path $env:FRY_TARBALL -Leaf) }
      else { Write-Host "No SHA256SUMS next to $env:FRY_TARBALL: installing it without a checksum." }
    } else {
      if ($env:FRY_VERSION) { $v = $env:FRY_VERSION.TrimStart('v'); $base = "https://github.com/$repo/releases/download/v$v"; $file = "fry-windows-$v.tar.gz" }
      else { $base = "https://github.com/$repo/releases/latest/download"; $file = 'fry-windows.tar.gz' }
      Write-Host "Downloading Fry from $base/$file (about 25 MB; this shows no progress and can take some minutes)"
      Fetch "$base/$file" "$tmp\fry.tar.gz"
      Fetch "$base/SHA256SUMS" "$tmp\SHA256SUMS"
      Check "$tmp\fry.tar.gz" "$tmp\SHA256SUMS" $file
    }
    Unpack "$tmp\fry.tar.gz" "$tmp\x"
    $dir = Get-ChildItem "$tmp\x" -Directory -Filter 'fry-*' | Select-Object -First 1
    if (-not $dir -or -not (Test-Path "$($dir.FullName)\RELEASE.json")) { throw 'The download does not look like a Fry release.' }
    $version = (Get-Content -Raw "$($dir.FullName)\RELEASE.json" | ConvertFrom-Json).version

    New-Item -ItemType Directory -Force $app, $bin | Out-Null
    $node = $null
    $found = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($env:FRY_NODE -ne 'own' -and $found -and (Recent $found.Source)) { $node = (& $found.Source -p process.execPath) }
    else {
      $mirror = "$(if ($env:FRY_NODE_MIRROR) { $env:FRY_NODE_MIRROR } else { 'https://nodejs.org/dist' })/latest-v$nodeMajor.x"
      Fetch "$mirror/SHASUMS256.txt" "$tmp\node.sums"
      $zip = Get-Content "$tmp\node.sums" | ForEach-Object { ($_ -split '\s+')[1] } | Where-Object { $_ -like "node-*-win-$arch.zip" } | Select-Object -First 1
      if (-not $zip) { throw "Node.js has no build for Windows on $arch." }
      $name = $zip.Substring(0, $zip.Length - 4)
      if (-not (Test-Path "$app\node\$name\node.exe")) {
        Write-Host "Downloading Node.js ($name), for Fry's own use (about 35 MB)"
        Fetch "$mirror/$zip" "$tmp\$zip"
        Check "$tmp\$zip" "$tmp\node.sums" $zip
        Unpack "$tmp\$zip" "$tmp\node"
        if (-not (Recent "$tmp\node\$name\node.exe")) { throw 'The downloaded Node.js does not run here.' }
        New-Item -ItemType Directory -Force "$app\node\$name" | Out-Null
        # The program and its licence: Fry needs nothing else of it.
        Move-Item "$tmp\node\$name\node.exe", "$tmp\node\$name\LICENSE" "$app\node\$name"
      }
      Point "$app\node\current" "$app\node\$name"
      $node = "$app\node\current\node.exe"
    }

    $previous = $null
    if (Test-Path "$app\current") { $previous = Split-Path ([string]@((Get-Item "$app\current").Target)[0]) -Leaf }
    $manifest = @{ version = $version; prefix = $prefix; repo = $repo; installedAt = (Get-Date).ToUniversalTime().ToString('o') }
    if ($previous -and $previous -ne $version) { $manifest.previous = $previous }
    [IO.File]::WriteAllText("$($dir.FullName)\.fry-install.json", ($manifest | ConvertTo-Json -Compress))
    if (Test-Path "$app\$version") {
      try { Remove-Item -Recurse -Force -LiteralPath "$app\$version" } catch { throw "Fry $version is running. Stop it (fry hey stop) and run this again." }
    }
    Move-Item $dir.FullName "$app\$version"
    Point "$app\current" "$app\$version"
    # In the console's own encoding: a user's folder can have any letters in its name.
    $own = '%~dp0..\app\node\current\node.exe'
    $first = if ($node -eq "$app\node\current\node.exe") { $own } else { $node }
    $launcher = @('@echo off', "rem Fry's launcher, written by install.ps1.", 'setlocal', "set `"FRY_LAUNCH=$first`"", "if not exist `"%FRY_LAUNCH%`" set `"FRY_LAUNCH=$own`"", '"%FRY_LAUNCH%" "%~dp0..\app\current\dist\main.js" %*', '') -join "`r`n"
    [IO.File]::WriteAllText($command, $launcher, [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage))
    & $command --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Fry was installed in $app\$version but did not start. Run $command --version to see why." }
    Write-Host "Installed Fry $version in $app\$version."

    if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) { Write-Host 'Fry runs commands in the shell that comes with Git for Windows, which is not here yet. To add it: winget install Git.Git' }
    if ($env:FRY_NO_MODIFY_PATH -eq '1') { Write-Host "$bin is not added to your PATH. Run Fry with: $command" }
    else {
      if (Edit-UserPath { param($old) if (($old -split ';') -contains $bin) { $old } elseif ($old -eq '') { $bin } elseif ($old.EndsWith(';')) { "$old$bin;" } else { "$old;$bin" } }) { Write-Host "Added $bin to your PATH." }
      if (($env:Path -split ';') -notcontains $bin) { $env:Path = "$env:Path;$bin" }
      Write-Host 'Run: fry'
    }
  } finally { Remove-Item -Recurse -Force -LiteralPath $tmp -ErrorAction SilentlyContinue }
}
