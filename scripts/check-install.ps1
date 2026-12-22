# Checks the one-line install on Windows the way a new user meets it: check-install.ps1 <fry-windows.tar.gz>
param([Parameter(Mandatory)][string]$Tarball)
$ErrorActionPreference = 'Stop'
$here = Split-Path $PSScriptRoot
# A name with a space and a letter outside ASCII, as people's folders have.
$work = Join-Path ([IO.Path]::GetTempPath()) "fry chéck $PID"
New-Item -ItemType Directory "$work\project" | Out-Null
$env:FRY_TARBALL = $Tarball
$env:FRY_PREFIX = "$work\fry"
$env:FRY_NODE = 'own'
$before = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')
$t = [Diagnostics.Stopwatch]::StartNew()
Get-Content -Raw "$here\install.ps1" | Invoke-Expression
"installed in $([int]$t.Elapsed.TotalSeconds) s"
# Only what a new terminal has: Fry's folder from the user's PATH, and Windows.
$user = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($user -notlike "*$work\fry\bin*") { throw 'Fry is not on the PATH' }
$env:Path = "$user;$env:SystemRoot\System32;$env:SystemRoot;$env:SystemRoot\System32\WindowsPowerShell\v1.0;C:\Program Files\Git\cmd"
Set-Location "$work\project"
'needle' | Out-File -Encoding ascii hay.txt
function Must($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed ($LASTEXITCODE)" } }
fry --version; Must 'fry --version'
fry -p -m demo hello; Must 'the demo model'
fry doctor
$rg = Get-ChildItem "$work\fry\app\current\node_modules\@vscode" -Recurse -Filter rg.exe | Where-Object FullName -like '*win32-x64*' | Select-Object -First 1
if ((& $rg.FullName -l needle .) -notlike '*hay.txt*') { throw 'ripgrep does not run here' }
fry shortcuts install --login; Must 'fry shortcuts install'
fry shortcuts status
$links = @(Get-ChildItem "$env:APPDATA\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*Fry*.lnk')
$links | ForEach-Object { $s = (New-Object -ComObject WScript.Shell).CreateShortcut($_.FullName); "$($_.Name): $($s.TargetPath) $($s.Arguments) [$($s.Hotkey)] $($s.IconLocation)" }
if ($links.Count -lt 2) { throw 'the shortcuts are not in the Start menu' }
# Installing again over it works, and keeps the rest.
Get-Content -Raw "$here\install.ps1" | Invoke-Expression
fry --version; Must 'fry --version after installing again'
$env:FRY_UNINSTALL = '1'
Get-Content -Raw "$here\install.ps1" | Invoke-Expression
if (Test-Path "$work\fry\bin\fry.cmd") { throw 'the command is still there' }
if (@(Get-ChildItem "$env:APPDATA\Microsoft\Windows\Start Menu\Programs" -Recurse -Filter '*Fry*.lnk').Count) { throw 'the shortcuts are still there' }
$after = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment').GetValue('Path', '', 'DoNotExpandEnvironmentNames')
if ($after -ne $before) { throw "the PATH was not put back: '$before' became '$after'" }
'ok'
