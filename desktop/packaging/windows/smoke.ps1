# Starts the app from the .zip, then installs, starts and removes it with the installer.
#
#   packaging/windows/smoke.ps1 -Packages <folder>
param([Parameter(Mandatory)][string]$Packages)
$ErrorActionPreference = 'Stop'

function Test-App([string]$Exe) {
    $log = New-TemporaryFile
    $app = Start-Process $Exe -PassThru -RedirectStandardError $log
    try {
        $deadline = (Get-Date).AddSeconds(30)
        do {
            Start-Sleep -Milliseconds 500
            $app.Refresh()
            if ($app.HasExited) { throw "$Exe stopped before it opened a window" }
        } until ($app.MainWindowTitle -eq 'Paper Aero' -or (Get-Date) -gt $deadline)
        if ($app.MainWindowTitle -ne 'Paper Aero') { throw "$Exe opened no window named Paper Aero in 30 seconds" }
        Start-Sleep 10
        $app.Refresh()
        if ($app.HasExited) { throw "$Exe stopped within 10 seconds of opening its window" }
        Write-Host "$Exe opened its window and stayed up"
    }
    finally {
        if (-not $app.HasExited) {
            Stop-Process -Id $app.Id -Force
            $app.WaitForExit()
        }
        Get-Content $log
    }
}

function Invoke-Setup([string]$Exe) {
    $setup = Start-Process $Exe -ArgumentList '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART' -PassThru -Wait
    if ($setup.ExitCode -ne 0) { throw "$Exe ended with $($setup.ExitCode)" }
}

$portable = Join-Path ([IO.Path]::GetTempPath()) "paper-aero-smoke-$([guid]::NewGuid())"
Expand-Archive (Get-Item "$Packages/*.zip").FullName $portable
Test-App "$portable/Paper Aero/paper-aero-desktop.exe"

Invoke-Setup (Get-Item "$Packages/*-setup.exe").FullName
$installed = "$env:LOCALAPPDATA\Programs\Paper Aero"
$shortcut = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Paper Aero.lnk"
if (-not (Test-Path $shortcut)) { throw 'The installer made no Start menu entry' }
Test-App "$installed\paper-aero-desktop.exe"

Invoke-Setup "$installed\unins000.exe"
# The uninstaller finishes from a copy of itself, after the first one has ended.
$deadline = (Get-Date).AddSeconds(30)
while ((Test-Path "$installed\paper-aero-desktop.exe") -and (Get-Date) -lt $deadline) { Start-Sleep 1 }
if (Test-Path "$installed\paper-aero-desktop.exe") { throw 'The uninstaller left the app behind' }
