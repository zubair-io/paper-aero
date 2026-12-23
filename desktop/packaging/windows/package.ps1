# Makes the portable .zip and the installer from a release build. Needs Inno Setup 6.3 or later.
#
#   cargo build --release; packaging/windows/package.ps1 [-Output <folder>]
param([string]$Output)
$ErrorActionPreference = 'Stop'

$desktop = (Resolve-Path "$PSScriptRoot/../..").Path
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { "$desktop/target" }
$exe = (Resolve-Path "$target/release/paper-aero-desktop.exe").Path
if (-not $Output) { $Output = "$target/packages" }
$Output = (New-Item -ItemType Directory -Force $Output).FullName

$version = (Get-Item $exe).VersionInfo.ProductVersion
if (-not $version) { throw "$exe has no version details" }

$contents = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($exe))
if ($contents -match 'VCRUNTIME140') {
    throw 'The app needs the Visual C++ runtime. Build it from desktop/, so .cargo/config.toml applies.'
}

$folder = Join-Path ([IO.Path]::GetTempPath()) "paper-aero-$([guid]::NewGuid())/Paper Aero"
New-Item -ItemType Directory "$folder/licenses" | Out-Null
Copy-Item $exe $folder
Copy-Item "$desktop/assets/fonts/*-OFL.txt" "$folder/licenses"
Compress-Archive -Force -Path $folder -DestinationPath "$Output/Paper-Aero-$version-windows-x64.zip"
Remove-Item -Recurse (Split-Path $folder)

$iscc = (Get-Command ISCC.exe -ErrorAction SilentlyContinue).Source
if (-not $iscc) { $iscc = "${env:ProgramFiles(x86)}\Inno Setup 6\ISCC.exe" }
if (-not (Test-Path $iscc)) { throw 'Inno Setup 6 is not installed (choco install innosetup)' }
& $iscc /Qp "/DVersion=$version" "/DExe=$exe" "/DOutput=$Output" "$PSScriptRoot\paper-aero.iss"
if ($LASTEXITCODE -ne 0) { throw "Inno Setup failed ($LASTEXITCODE)" }
Get-ChildItem $Output
