param([Parameter(Mandatory)][string]$Executable)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Executable).Path
$directory = Join-Path $env:LOCALAPPDATA 'Programs\HomeNet'
$installed = Join-Path $directory 'HomeNet.exe'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'HomeNet.lnk'
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\HomeNet'
$appPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\HomeNet.exe'
foreach ($path in @($directory, $shortcut, $key, $appPath)) {
    if (Test-Path -LiteralPath $path) { throw "Expected a clean runner, found $path" }
}

function Invoke-HomeNet($file, $arguments) {
    $process = Start-Process -FilePath $file -ArgumentList $arguments -PassThru
    if (!$process.WaitForExit(30000) -or $process.ExitCode -ne 0) {
        throw "HomeNet failed or timed out running $file $arguments"
    }
}

Invoke-HomeNet $source '/S'
if ((Get-FileHash $installed).Hash -ne (Get-FileHash $source).Hash) { throw 'Installed binary differs' }
if ((Get-Item $appPath).GetValue('') -ne $installed) { throw 'App Paths registration failed' }
if ((Get-ItemProperty $key).InstallLocation -ne $directory) { throw 'Wrong install location' }
if ((New-Object -ComObject WScript.Shell).CreateShortcut($shortcut).TargetPath -ne $installed) {
    throw 'Incorrect Start menu shortcut'
}
for ($i = 0; $i -lt 60; $i++) {
    $running = Get-Process HomeNet -ErrorAction SilentlyContinue | Where-Object Path -eq $installed
    if ($running.MainWindowHandle -and ($running.Modules.ModuleName -contains 'EmbeddedBrowserWebView.dll')) { break }
    Start-Sleep -Milliseconds 500
}
if ($i -eq 60) { throw 'The installed app did not start its WebView2 window' }
Invoke-HomeNet $source '/S /R /UPDATE /ARGS'
if ($running.HasExited -or @(Get-Process HomeNet).Count -ne 1) { throw 'Duplicate launch' }

$keep = Join-Path $directory 'keep.txt'
Set-Content -LiteralPath $keep -Value 'keep'
Invoke-HomeNet $installed '--uninstall /S'
for ($i = 0; $i -lt 30 -and @(Get-ChildItem -Force $directory).Count -gt 1; $i++) {
    Start-Sleep -Milliseconds 500
}
foreach ($path in @($installed, $shortcut, $key, $appPath)) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
if (!(Test-Path -LiteralPath $keep) -or @(Get-ChildItem -Force $directory).Count -ne 1) {
    throw 'Uninstall left application files or removed unrelated data'
}
Remove-Item -LiteralPath $keep
[IO.Directory]::Delete($directory)
