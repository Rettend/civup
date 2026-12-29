Var UpdatePid
Var Refusal

!macro CheckProcesses Prefix
Function ${Prefix}CheckProcesses
  StrCpy $Refusal "Windows could not check which apps are running. Try again."
  System::Call 'kernel32::CreateToolhelp32Snapshot(i 2, i 0) p .r0'
  StrCmp $0 -1 done
  ; NSIS runs as x86. PROCESSENTRY32W has a 36-byte header and a WCHAR[260] name.
  System::Alloc 556
  Pop $1
  StrCmp $1 0 close
  System::Call '*$1(i 556)'
  IntOp $4 $1 + 36
  System::Call 'kernel32::Process32FirstW(p r0, p r1) i .r2'
  StrCmp $2 0 free
  StrCpy $Refusal ""
  next:
    System::Call '*$4(&w260 .r3)'
    StrCpy $5 $3 14
    ${If} $5 == "CivilizationVI"
      StrCpy $Refusal "Close Civilization VI before continuing."
      Goto free
    ${EndIf}
    ${If} $3 == "${MAINBINARYNAME}.exe"
      StrCpy $Refusal "Quit ${PRODUCTNAME} from the system tray before continuing."
    ${EndIf}
    System::Call 'kernel32::Process32NextW(p r0, p r1) i .r2 ?e'
    Pop $3
    StrCmp $2 0 0 next
    ${If} $3 != 18
      StrCpy $Refusal "Windows could not check which apps are running. Try again."
    ${EndIf}
  free:
    System::Free $1
  close:
    System::Call 'kernel32::CloseHandle(p r0)'
  done:
FunctionEnd
!macroend

!insertmacro CheckProcesses ""
!insertmacro CheckProcesses "un."

Function ReportStartFailure
  MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not start. Open it from the Start menu."
  SetErrorLevel 1
FunctionEnd

Function ResumeUpdate
  ${If} $UpdatePid != ""
    StrCpy $1 "--wait-for-update=$UpdatePid"
    StrCpy $UpdatePid ""
    ClearErrors
    ${GetOptions} $CMDLINE "/BACKGROUND" $0
    ${IfNot} ${Errors}
      StrCpy $1 "$1 --background"
    ${EndIf}
    ClearErrors
    Exec '"$INSTDIR\${MAINBINARYNAME}.exe" $1'
    ${If} ${Errors}
      Call ReportStartFailure
    ${EndIf}
  ${EndIf}
FunctionEnd

!define Pending "$INSTDIR\.${BUNDLEID}.rollback"
!define Committed "$INSTDIR\.${BUNDLEID}.committed"
!define MUI_CUSTOMFUNCTION_ABORT CancelReplacement
Var Replacing

!macro Payload Action
  !insertmacro ${Action} "${MAINBINARYNAME}.exe"
  {{#each resources}}
    !insertmacro ${Action} "{{this.[1]}}"
  {{/each}}
  {{#each binaries}}
    !insertmacro ${Action} "{{this}}"
  {{/each}}
  !insertmacro ${Action} "uninstall.exe"
!macroend

!macro SaveFile Name
  ${If} ${FileExists} "$INSTDIR\${Name}"
    Rename "$INSTDIR\${Name}" "${Pending}\${Name}"
  ${Else}
    CreateDirectory "${Pending}\${Name}.absent"
  ${EndIf}
  IfErrors failed
!macroend

!macro RestoreFile Name
  ${If} ${FileExists} "${Pending}\${Name}"
    Delete "$INSTDIR\${Name}"
    Rename "${Pending}\${Name}" "$INSTDIR\${Name}"
  ${ElseIf} ${FileExists} "${Pending}\${Name}.absent\*.*"
    Delete "$INSTDIR\${Name}"
    ${IfNot} ${FileExists} "$INSTDIR\${Name}"
      RMDir "${Pending}\${Name}.absent"
    ${EndIf}
  ${EndIf}
!macroend

!macro DiscardFile Name
  Delete "${Committed}\${Name}"
  RMDir "${Committed}\${Name}.absent"
!macroend

!macro CheckBackup Path
  System::Call 'kernel32::GetFileAttributesW(w "${Path}") i .r0'
  ${If} $0 != -1
    IntOp $0 $0 & 0x410
    IntCmp $0 16 0 failed failed
  ${EndIf}
!macroend

!macro RecoverFiles Prefix
; Keep another installer from treating an active extraction as an interrupted one.
Function ${Prefix}LockFiles
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "${BUNDLEID}.install") p .r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    Abort
  ${EndIf}
FunctionEnd

Function ${Prefix}RecoverFiles
  !insertmacro CheckBackup "${Pending}"
  !insertmacro CheckBackup "${Committed}"
  ${If} ${FileExists} "${Committed}\*.*"
    !insertmacro Payload DiscardFile
    RMDir "${Committed}"
  ${EndIf}
  ${If} ${FileExists} "${Pending}\*.*"
    !insertmacro Payload RestoreFile
    RMDir "${Pending}"
  ${EndIf}
  ClearErrors
  IfFileExists "${Pending}\*.*" failed
  IfFileExists "${Committed}\*.*" failed
  Return
  failed:
    SetErrors
FunctionEnd
!macroend

!insertmacro RecoverFiles ""
!insertmacro RecoverFiles "un."

Function BeginReplacement
  Call LockFiles
  Call RecoverFiles
  IfErrors failed
  CreateDirectory "${Pending}"
  IfErrors failed
  StrCpy $Replacing 1
  !insertmacro Payload SaveFile
  Return
  failed:
    Abort
FunctionEnd

Function CommitReplacement
  ; A restart during cleanup must never restore only part of the old version.
  Rename "${Pending}" "${Committed}"
  IfErrors 0 +2
  Abort
  StrCpy $Replacing 0
  Call RecoverFiles
FunctionEnd

Function CancelReplacement
  ${If} $Replacing = 1
    Call RecoverFiles
    StrCpy $Replacing 0
  ${EndIf}
  Call ResumeUpdate
FunctionEnd

Function .onInstFailed
  Call CancelReplacement
FunctionEnd

Function CheckInstall
  Call CheckProcesses
  ${If} $Refusal == ""
    ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${If} $0 != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $0
      Pop $1
      ${If} $1 == -1
        StrCpy $Refusal "A newer version of ${PRODUCTNAME} is already installed."
      ${EndIf}
    ${EndIf}
  ${EndIf}
  ${If} $Refusal != ""
    IfSilent +2
    MessageBox MB_ICONSTOP|MB_OK "$Refusal"
    Call ResumeUpdate
    SetErrorLevel 1
    Quit
  ${EndIf}
FunctionEnd

Function WaitForUpdater
  ${If} $UpdateMode = 1
    ClearErrors
    ${GetOptions} $CMDLINE "/WAITPID=" $UpdatePid
    ${IfNot} ${Errors}
      StrCpy $1 $UpdatePid
      System::Call 'kernel32::OpenProcess(i 0x100000, i 0, i r1) p .r0 ?e'
      Pop $2
      ${If} $0 == 0
        ; ERROR_INVALID_PARAMETER means a nonzero PID has already exited.
        ${If} $1 == 0
        ${OrIf} $2 != 87
          Goto failed
        ${EndIf}
      ${Else}
        System::Call 'kernel32::WaitForSingleObject(p r0, i 60000) i .r2'
        System::Call 'kernel32::CloseHandle(p r0)'
        ${If} $2 != 0
          Goto failed
        ${EndIf}
      ${EndIf}
    ${Else}
      StrCpy $UpdatePid ""
    ${EndIf}
  ${EndIf}
  Return
  failed:
    Call ReportStartFailure
    Quit
FunctionEnd
