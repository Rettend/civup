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
!define Draft "$BackupDir\in-progress.tmp"
!define Staged "$PLUGINSDIR\payload"
!define Record "$BackupDir\in-progress.ini"
!define MUI_CUSTOMFUNCTION_ABORT CancelReplacement
Var Replacing
Var BackupDir
Var InstallId
Var OldVersion
Var NewVersion
Var InstalledVersion
Var Complete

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

!macro RecoveryFailed
  StrCpy $UpdatePid ""
  StrCpy $Replacing 0
  MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not finish installing. Run the installer again."
  SetErrorLevel 1
  Quit
!macroend

; Only a missing path is safe to treat as absent.
!macro CheckPath Path Kind
  System::Call 'kernel32::GetFileAttributesW(w "${Path}") i .r0 ?e'
  Pop $1
  ${If} $0 == -1
    ${If} $1 != 2
    ${AndIf} $1 != 3
      Goto failed
    ${EndIf}
  ${Else}
    IntOp $0 $0 & 0x410
    IntCmp $0 ${Kind} 0 failed failed
  ${EndIf}
!macroend

!macro CheckVersion Value
  ${WordFind} "${Value}" "." "+1" $0
  ${WordFind} "${Value}" "." "+2" $1
  ${WordFind} "${Value}" "." "+3" $2
  IntFmt $0 "%u" $0
  IntFmt $1 "%u" $1
  IntFmt $2 "%u" $2
  StrCmp "${Value}" "$0.$1.$2" 0 failed
  IntCmpU $0 65535 0 0 failed
  IntCmpU $1 65535 0 0 failed
  IntCmpU $2 65535 0 0 failed
!macroend

!macro Measure Path
  ClearErrors
  FileOpen $0 "${Path}" r
  IfErrors failed
  FileSeek $0 0 END $1
  FileClose $0
  IfErrors failed
!macroend

!macro PlanFile Name
  !insertmacro Measure "${Staged}\${Name}"
  StrCmp $1 0 failed
  WriteINIStr "${Draft}" "Sizes" "${Name}" "$1"
  IfErrors failed
  !insertmacro CheckPath "$INSTDIR\${Name}" 0
  ${If} $0 == -1
    WriteINIStr "${Draft}" "$InstallId" "${Name}" "absent"
  ${Else}
    WriteINIStr "${Draft}" "$InstallId" "${Name}" "present"
  ${EndIf}
  IfErrors failed
!macroend

!macro SaveFile Name
  ReadINIStr $0 "${Draft}" "$InstallId" "${Name}"
  IfErrors failed
  ${If} $0 == "present"
    Rename "$INSTDIR\${Name}" "${Pending}\${Name}"
    IfErrors failed
  ${EndIf}
!macroend

!macro InstallFile Name
  System::Call 'kernel32::CopyFileW(w "${Staged}\${Name}", w "$INSTDIR\${Name}", i 1) i .r0'
  StrCmp $0 0 failed
!macroend

!macro KnownFile Name
  StrCmp $4 "${Name}" next_file
!macroend

!macro CheckPaths Name
  !insertmacro CheckPath "$BackupDir\${Name}" 0
  !insertmacro CheckPath "$INSTDIR\${Name}" 0
!macroend

; Before the record is published, a move can only have left an empty destination.
!macro UndoMove Name
  ${If} ${FileExists} "${Pending}\${Name}"
  ${AndIfNot} ${FileExists} "$INSTDIR\${Name}"
    Rename "${Pending}\${Name}" "$INSTDIR\${Name}"
    IfErrors failed
  ${EndIf}
!macroend

!macro CheckFile Name
  ReadINIStr $2 "${Record}" "$InstallId" "${Name}"
  ${If} $2 == "absent"
    IfFileExists "$BackupDir\${Name}" failed
  ${ElseIf} $2 == "present"
    IfFileExists "$BackupDir\${Name}" 0 failed
  ${Else}
    Goto failed
  ${EndIf}
  ReadINIStr $2 "${Record}" "Sizes" "${Name}"
  IfErrors failed
  ${If} ${FileExists} "$INSTDIR\${Name}"
    !insertmacro Measure "$INSTDIR\${Name}"
    StrCmp $1 $2 +2
    StrCpy $Complete 0
  ${Else}
    StrCpy $Complete 0
  ${EndIf}
!macroend

; Retain the whole backup until every copy succeeds.
!macro RestoreFile Name
  ${If} ${FileExists} "${Pending}\${Name}"
    System::Call 'kernel32::CopyFileW(w "${Pending}\${Name}", w "$INSTDIR\${Name}", i 0) i .r0'
    StrCmp $0 0 failed
  ${Else}
    ReadINIStr $0 "${Record}" "$InstallId" "${Name}"
    StrCmp $0 "absent" 0 failed
    Delete "$INSTDIR\${Name}"
    IfErrors failed
  ${EndIf}
!macroend

!macro DiscardFile Name
  Delete "${Committed}\${Name}"
  IfErrors failed
!macroend

!macro RecoverFiles Prefix
Function ${Prefix}LockFiles
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "${BUNDLEID}.install") p .r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    Abort
  ${EndIf}
FunctionEnd

Function ${Prefix}RecoverFiles
  !insertmacro CheckPath "${Pending}" 16
  StrCpy $2 $0
  !insertmacro CheckPath "${Committed}" 16
  StrCpy $BackupDir "${Pending}"
  ${If} $0 != -1
    StrCmp $2 -1 0 failed
    StrCpy $BackupDir "${Committed}"
  ${ElseIf} $2 == -1
    StrCmp $Replacing 1 failed
    StrCmp $Replacing 2 failed
    ClearErrors
    Return
  ${EndIf}

  !insertmacro CheckPath "${Draft}" 0
  !insertmacro CheckPath "${Record}" 0
  !insertmacro Payload CheckPaths
  ClearErrors
  FindFirst $3 $4 "$BackupDir\*.*"
  IfErrors failed
  check_file:
    StrCmp $4 "" checked
    StrCmp $4 "." next_file
    StrCmp $4 ".." next_file
    StrCmp $4 "in-progress.tmp" next_file
    StrCmp $4 "in-progress.ini" next_file
    !insertmacro Payload KnownFile
    FindClose $3
    Goto failed
  next_file:
    FindNext $3 $4
    Goto check_file
  checked:
    FindClose $3
    ClearErrors
  StrCmp $BackupDir "${Committed}" discard
  ${IfNot} ${FileExists} "${Record}"
    !insertmacro Payload UndoMove
    Goto discard
  ${EndIf}

  StrCpy $3 $InstallId
  ReadINIStr $InstallId "${Record}" "${BUNDLEID}" "InstallId"
  IfErrors failed
  ${If} $Replacing > 0
    StrCmp $3 $InstallId 0 failed
  ${EndIf}
  System::Call 'ole32::IIDFromString(w "$InstallId", g .r0) i .r1'
  StrCmp $1 0 0 failed
  StrCmp $0 "$InstallId" 0 failed
  ReadINIStr $0 "${Record}" "$InstallId" "Directory"
  StrCmp $0 "$INSTDIR" 0 failed
  ReadINIStr $OldVersion "${Record}" "$InstallId" "OldVersion"
  ReadINIStr $NewVersion "${Record}" "$InstallId" "NewVersion"
  !insertmacro CheckVersion "$NewVersion"
  ${If} $OldVersion != "none"
    !insertmacro CheckVersion "$OldVersion"
    ${VersionCompare} "$OldVersion" "$NewVersion" $0
    StrCmp $0 1 failed
  ${EndIf}

  StrCpy $Complete 1
  !insertmacro Payload CheckFile
  ReadRegStr $InstalledVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${If} $InstalledVersion != ""
    !insertmacro CheckVersion "$InstalledVersion"
    ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" ""
    StrCmp $0 "$INSTDIR" 0 failed
  ${Else}
    StrCpy $InstalledVersion "none"
  ${EndIf}

  ClearErrors
  ${GetFileVersion} "$INSTDIR\${MAINBINARYNAME}.exe" $0
  ${If} ${Errors}
    StrCpy $Complete 0
  ${EndIf}
  ${If} $InstalledVersion != $OldVersion
  ${AndIf} $InstalledVersion != $NewVersion
    ; A later installer already replaced this attempt.
    StrCmp $Complete 1 0 failed
    StrCmp $0 "$InstalledVersion.0" 0 failed
    ${VersionCompare} "$InstalledVersion" "$NewVersion" $1
    StrCmp $1 1 discard failed
  ${EndIf}
  ${If} $Complete = 1
  ${AndIf} $0 == "$NewVersion.0"
  ${AndIf} $InstalledVersion == $NewVersion
    Goto discard
  ${EndIf}

  ${If} ${FileExists} "${Pending}\${MAINBINARYNAME}.exe"
  ${AndIf} $OldVersion != "none"
    ${GetFileVersion} "${Pending}\${MAINBINARYNAME}.exe" $0
    IfErrors failed
    StrCmp $0 "$OldVersion.0" 0 failed
  ${EndIf}
  StrCpy $Complete 0
  ClearErrors
  !insertmacro Payload RestoreFile
  ${If} $InstalledVersion != $OldVersion
    ${If} $OldVersion == "none"
      DeleteRegValue SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${Else}
      WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "$OldVersion"
    ${EndIf}
    IfErrors failed
  ${EndIf}

  discard:
    ClearErrors
    ${If} $BackupDir == "${Pending}"
      Rename "${Pending}" "${Committed}"
      IfErrors failed
      StrCpy $BackupDir "${Committed}"
    ${EndIf}
    !insertmacro Payload DiscardFile
    Delete "${Draft}"
    IfErrors failed
    Delete "${Record}"
    IfErrors failed
    RMDir "${Committed}"
    IfErrors failed
    ${If} $Replacing = 2
    ${AndIf} $Complete != 1
      Goto failed
    ${EndIf}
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
  Return
  failed:
    !insertmacro RecoveryFailed
FunctionEnd

Function ReplaceFiles
  ReadRegStr $OldVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
  ${If} $OldVersion == ""
    StrCpy $OldVersion "none"
  ${Else}
    !insertmacro CheckVersion "$OldVersion"
  ${EndIf}
  ClearErrors
  StrCpy $BackupDir "${Pending}"
  System::Call 'kernel32::CreateDirectoryW(w "$BackupDir", p 0) i .r0'
  StrCmp $0 0 failed
  System::Call 'ole32::CoCreateGuid(g .r0) i .r1'
  StrCmp $1 0 0 failed
  StrCpy $InstallId $0
  FileOpen $0 "${Draft}" w
  IfErrors failed
  FileWriteWord $0 0xFEFF
  FileClose $0
  WriteINIStr "${Draft}" "${BUNDLEID}" "InstallId" "$InstallId"
  WriteINIStr "${Draft}" "$InstallId" "Directory" "$INSTDIR"
  WriteINIStr "${Draft}" "$InstallId" "OldVersion" "$OldVersion"
  WriteINIStr "${Draft}" "$InstallId" "NewVersion" "${VERSION}"
  IfErrors failed
  !insertmacro Payload PlanFile
  StrCpy $Replacing 1
  !insertmacro Payload SaveFile
  Rename "${Draft}" "${Record}"
  IfErrors failed
  !insertmacro Payload InstallFile
  Return
  failed:
    ${If} $Replacing = 1
      Abort
    ${EndIf}
    !insertmacro RecoveryFailed
FunctionEnd

Function CommitReplacement
  StrCpy $Replacing 2
  Call RecoverFiles
  ${If} ${Errors}
    !insertmacro RecoveryFailed
  ${EndIf}
  StrCpy $Replacing 0
FunctionEnd

Function CancelReplacement
  ${If} $Replacing = 1
    Call RecoverFiles
    ${If} ${Errors}
      !insertmacro RecoveryFailed
    ${EndIf}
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
