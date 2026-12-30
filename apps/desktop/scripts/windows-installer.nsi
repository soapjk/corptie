Unicode True
!include "x64.nsh"
!include "LogicLib.nsh"
Name "Corptie"
Icon "${ICON}"
OutFile "${OUTPUT}"
RequestExecutionLevel admin
SetCompressor zlib
ShowInstDetails show
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Corptie"

Function .onInit
  ${IfNot} ${RunningX64}
    Abort "Corptie requires Windows x64."
  ${EndIf}
  SetRegView 64
  SetShellVarContext all
  StrCpy $INSTDIR "$PROGRAMFILES64\Corptie"
FunctionEnd

Section
  IfFileExists "$INSTDIR\resources\desktop-build" ready
  IfFileExists "$INSTDIR\*.*" 0 ready
    SetErrorLevel 1
    Abort "The destination already exists and is not a Corptie installation."
  ready:
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\host"
  File /r "${HOST}\*.*"
  SetOutPath "$PLUGINSDIR\app"
  File /r "${APP}\*.*"
  ${DisableX64FSRedirection}
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\host\scripts\windows-host.ps1" -Action Install -Desktop'
  Pop $0
  ${EnableX64FSRedirection}
  ${If} $0 != 0
    SetErrorLevel 1
    Abort "Corptie backend installation failed. Close all Corptie processes and check the installation log."
  ${EndIf}
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Corptie.lnk" "$INSTDIR\Corptie Desktop.exe"
  CreateShortcut "$DESKTOP\Corptie.lnk" "$INSTDIR\Corptie Desktop.exe"
  WriteRegStr HKLM "${KEY}" "DisplayName" "Corptie"
  WriteRegStr HKLM "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${KEY}" "DisplayIcon" "$INSTDIR\Corptie Desktop.exe"
  WriteRegStr HKLM "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  SetRegView 64
  SetShellVarContext all
  StrCpy $INSTDIR "$PROGRAMFILES64\Corptie"
  ${DisableX64FSRedirection}
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$APPDATA\CorptieSSHHost\scripts\windows-host.ps1" -Action RemoveDesktop -BuildPath "$INSTDIR\resources\desktop-build"'
  Pop $0
  ${EnableX64FSRedirection}
  ${If} $0 != 0
    SetErrorLevel 1
    Abort "Close Corptie and check the installed backend before uninstalling."
  ${EndIf}
  Delete "$SMPROGRAMS\Corptie.lnk"
  Delete "$DESKTOP\Corptie.lnk"
  DeleteRegKey HKLM "${KEY}"
  RMDir /r "$INSTDIR"
SectionEnd
