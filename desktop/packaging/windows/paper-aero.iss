; The Windows installer. packaging/windows/package.ps1 runs it and passes Version, Exe and Output.
; It installs for the current user only, so it asks for no administrator rights.

[Setup]
; Never change AppId: an update finds the installed app by it.
AppId={{350892C7-F0ED-49F1-BFDA-CE3F79308D65}
AppName=Paper Aero
AppVersion={#Version}
AppVerName=Paper Aero {#Version}
AppPublisher=Paper Aero
AppPublisherURL=https://github.com/zubair-io/paper-aero
VersionInfoVersion={#Version}
DefaultDirName={autopf}\Paper Aero
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
; GPUI uses the system's icuuc.dll, which came with this version of Windows 10.
MinVersion=10.0.15063
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#Output}
OutputBaseFilename=Paper-Aero-{#Version}-windows-x64-setup
SetupIconFile=..\..\assets\icon\paper-aero.ico
UninstallDisplayIcon={app}\paper-aero-desktop.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; Flags: unchecked

[Files]
Source: "{#Exe}"; DestDir: "{app}"; DestName: "paper-aero-desktop.exe"; Flags: ignoreversion
Source: "..\..\assets\fonts\*-OFL.txt"; DestDir: "{app}\licenses"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Paper Aero"; Filename: "{app}\paper-aero-desktop.exe"
Name: "{autodesktop}\Paper Aero"; Filename: "{app}\paper-aero-desktop.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\paper-aero-desktop.exe"; Description: "{cm:LaunchProgram,Paper Aero}"; Flags: nowait postinstall skipifsilent
