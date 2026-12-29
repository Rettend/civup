import { expect, test } from 'bun:test'
import { customizeInstaller } from '../apps/desktop/scripts/release'
import { probeIdentity, probeTemplate } from '../apps/desktop/scripts/update-smoke'

test('interactive and silent installers share refusal checks and never close processes', async () => {
  const source = [
    '; 4. Custom page',
    'Page custom PageReinstall PageLeaveReinstall',
    '; 5. Choose install',
    'Function .onInit',
    '  ; Abort downgrades',
    'FunctionEnd',
    'Section Install',
    '  !insertmacro CheckIfAppIsRunning exe',
    '  ; Copy main executable',
    '  File "${MAINBINARYSRCPATH}"',
    '  ; Create file associations',
    '  ; Create uninstaller',
    '  WriteUninstaller "$INSTDIR\\uninstall.exe"',
    '  ; Save $INSTDIR in registry',
    '  ; Create start menu shortcut',
    'Function .onInstSuccess',
    'Section Uninstall',
    '  !insertmacro CheckIfAppIsRunning exe',
    '  ; Removes the Autostart entry',
    '  DeleteRegValue HKCU "Run" "app"',
    '  ; Delete app data if',
    '; Clear the install location',
  ].join('\n')
  const template = await customizeInstaller(source)
  expect(template).not.toMatch(
    /CheckIfAppIsRunning|RmForceShutdown|Page custom PageReinstall|DeleteRegValue HKCU|TerminateProcess/i,
  )
  expect(template.match(/DeleteRegValue .+/g)).toEqual(['DeleteRegValue SHCTX "${UNINSTKEY}" "DisplayVersion"'])
  expect(template).toContain('CivilizationVI')
  expect(template).toContain('WaitForSingleObject(p r0, i 60000)')
  expect(template).toContain('--wait-for-update=$UpdatePid')
  expect(template).toContain('StrCpy $1 "$1 --background"')
  expect(template).toMatch(
    /WaitForSingleObject\(p r0, i 60000\) i \.r2'[\s\S]*?\$\{If\} \$2 != 0\n          Goto failed/,
  )
  expect(template).toContain('${OrIf} $2 != 87\n          Goto failed')
  expect(template).toContain('failed:\n    Call ReportStartFailure\n    Quit')
  expect(template).toMatch(/Exec [^\n]+\n    \$\{If\} \$\{Errors\}\n      Call ReportStartFailure/)
  expect(template).toContain(
    'Function ReportStartFailure\n  MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not start. Open it from the Start menu."',
  )
  expect(template).toContain('IfSilent +2')
  expect(template).toContain('SetErrorLevel 1')
  expect(template).toContain('SemverCompare')
  expect(template).toContain('Call WaitForUpdater\n  Call CheckInstall\nFunctionEnd')
  expect(template.match(/Call CheckInstall/g)).toHaveLength(2)
  expect(template).toContain('Call un.CheckProcesses')
  expect(template).toContain('${If} $UpdateMode <> 1\n    ExecWait')
  expect(template).toContain('--uninstall-integrations')
  expect(template).toContain('!define MUI_CUSTOMFUNCTION_ABORT CancelReplacement')
  expect(template).toContain('Function .onInstFailed\n  Call CancelReplacement')
  expect(template).toMatch(/Function CancelReplacement[\s\S]*?Call RecoverFiles[\s\S]*?Call ResumeUpdate/)
  expect(template).toContain('Call un.LockFiles\n  Call un.RecoverFiles')
  expect(template).toContain('Function BeginReplacement\n  Call LockFiles\n  Call RecoverFiles')
  expect(template).toContain('!insertmacro ${Action} "${MAINBINARYNAME}.exe"')
  expect(template).toContain('!insertmacro ${Action} "uninstall.exe"')
  expect(template).toContain('!insertmacro ${Action} "{{this.[1]}}"')
  expect(template).toContain('!insertmacro ${Action} "{{this}}"')
  expect(template).toContain('Rename "$INSTDIR\\${Name}" "${Pending}\\${Name}"')
  expect(template).not.toContain('.absent')
  expect(template).toContain('CreateDirectoryW(w "$BackupDir", p 0) i .r0')
  expect(template).toContain('StrCmp $2 -1 0 failed')
  expect(template).toContain('WriteINIStr "${Draft}" "${BUNDLEID}" "InstallId" "$InstallId"')
  expect(template).toContain('WriteINIStr "${Draft}" "$InstallId" "OldVersion" "$OldVersion"')
  expect(template).toContain('WriteINIStr "${Draft}" "$InstallId" "NewVersion" "${VERSION}"')
  expect(template).toContain('WriteINIStr "${Draft}" "$InstallId" "${Name}" "absent"')
  expect(template).toContain('!insertmacro Payload PlanFile\n  StrCpy $Replacing 1\n  !insertmacro Payload SaveFile')
  expect(template).toContain('Rename "${Pending}" "${Committed}"')
  expect(template).toContain(
    '!insertmacro Payload DiscardFile\n    Delete "${Draft}"\n    IfErrors failed\n    Delete "${Record}"',
  )
  expect(template).toContain('!insertmacro Measure "${Staged}\\${Name}"')
  expect(template).toContain('WriteINIStr "${Draft}" "Sizes" "${Name}" "$1"')
  expect(template).toContain('ReadINIStr $2 "${Record}" "Sizes" "${Name}"')
  expect(template).toContain('!insertmacro Measure "$INSTDIR\\${Name}"\n    StrCmp $1 $2 +2\n    StrCpy $Complete 0')
  expect(template).toContain('${IfNot} ${FileExists} "${Record}"\n    !insertmacro Payload UndoMove\n    Goto discard')
  expect(template).toContain(
    '${AndIfNot} ${FileExists} "$INSTDIR\\${Name}"\n    Rename "${Pending}\\${Name}" "$INSTDIR\\${Name}"',
  )
  expect(template).toContain(
    '!insertmacro Payload SaveFile\n  Rename "${Draft}" "${Record}"\n  IfErrors failed\n  !insertmacro Payload InstallFile',
  )
  expect(template).not.toContain('WriteINIStr "${Record}"')
  expect(template).toContain('WriteRegStr SHCTX "${UNINSTKEY}" "DisplayVersion" "$OldVersion"')
  expect(template).toContain('WriteUninstaller "${Staged}\\uninstall.exe"')
  expect(template).toContain('Call BeginReplacement\n  ClearErrors\n  InitPluginsDir')
  expect(template).toContain('SetOutPath $INSTDIR\n  IfErrors 0 +2\n  Abort\n  Call ReplaceFiles')
  const recovery = template.slice(
    template.indexOf('Function ${Prefix}RecoverFiles'),
    template.indexOf('!insertmacro RecoverFiles ""'),
  )
  const restore = recovery.indexOf('!insertmacro Payload RestoreFile')
  expect(restore).toBeGreaterThan(0)
  for (const guard of [
    'ReadINIStr $InstallId "${Record}" "${BUNDLEID}" "InstallId"',
    'StrCmp $3 $InstallId 0 failed',
    'StrCmp $0 "$INSTDIR" 0 failed',
    '!insertmacro CheckVersion "$NewVersion"',
    '!insertmacro CheckVersion "$OldVersion"',
    '!insertmacro Payload KnownFile',
    '!insertmacro Payload CheckFile',
    '${If} $Complete = 1',
    '${GetFileVersion} "$INSTDIR\\${MAINBINARYNAME}.exe" $0',
    'StrCmp $0 "$OldVersion.0" 0 failed',
    '${AndIf} $0 == "$NewVersion.0"',
    '${AndIf} $InstalledVersion == $NewVersion',
    '${VersionCompare} "$InstalledVersion" "$NewVersion" $1\n    StrCmp $1 1 discard failed',
  ])
    expect(recovery.slice(0, restore)).toContain(guard)
  expect(recovery.slice(0, restore)).not.toMatch(/^\s*(Delete|Rename|RMDir) /m)
  expect(template).toContain(
    'CopyFileW(w "${Pending}\\${Name}", w "$INSTDIR\\${Name}", i 0) i .r0\'\n    StrCmp $0 0 failed',
  )
  expect(template).toContain('StrCmp $0 "absent" 0 failed\n    Delete "$INSTDIR\\${Name}"')
  expect(template).toContain('Call un.RecoverFiles\n  ${If} ${Errors}\n    !insertmacro RecoveryFailed')
  expect(template).toContain(
    'Call RecoverFiles\n    ${If} ${Errors}\n      !insertmacro RecoveryFailed\n    ${EndIf}\n    StrCpy $Replacing 0\n  ${EndIf}\n  Call ResumeUpdate',
  )
  expect(template).toContain(
    '!macro RecoveryFailed\n  StrCpy $UpdatePid ""\n  StrCpy $Replacing 0\n  MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not finish installing. Run the installer again."\n  SetErrorLevel 1\n  Quit',
  )
  expect(template).toMatch(
    /SetOverwrite try[\s\S]*?File "\$\{MAINBINARYSRCPATH\}"[\s\S]*?IfErrors 0 \+2\n  Abort[\s\S]*?WriteUninstaller[\s\S]*?IfErrors 0 \+2\n  Abort[\s\S]*?Function \.onInstSuccess\n  Call CommitReplacement/,
  )
  expect(template).toContain('Function .onInstSuccess\n  Call CommitReplacement\n  Call ResumeUpdate')
})

test('the Windows probe always uses a separate product, binary and registry key', () => {
  const id = '12345678abcdef00'
  const probe = probeIdentity(id)
  expect(probe.product).toBe(`UpdateProbe${id}`)
  expect(probe.identifier).toBe(`test.local.probe${id}`)
  expect(probe.binary).toBe(`probe${id}`)
  expect(probe.registry).toBe(`HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${probe.product}`)
  for (const name of ['', '..', 'invalid/product', 'name with spaces']) expect(() => probeIdentity(name)).toThrow()
})

test('the isolated installer forces a write error and records the failed start without showing a window', () => {
  const base = [
    'Function BeginReplacement',
    '  Call LockFiles',
    '  Call RecoverFiles',
    '  IfErrors failed',
    'Function CancelReplacement',
    'MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not finish installing. Run the installer again."',
    '!macro InstallFile Name',
    `Exec '"$INSTDIR\\\${MAINBINARYNAME}.exe" $1'`,
    'MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not start. Open it from the Start menu."',
  ].join('\n')
  const template = probeTemplate(base)
  expect(template).toContain('IfFileExists "$INSTDIR\\fail-extract" failed')
  expect(template).toContain('StrCpy $2 "missing.exe"')
  expect(template).toContain('FileOpen $3 "$INSTDIR\\start-warning" w')
  expect(template).toContain('FileWrite $3 "$2"')
  expect(template).toContain('FileOpen $8 "$INSTDIR\\probe.txt" r')
  expect(template).toContain('FileOpen $3 "$INSTDIR\\recovery-warning" w')
  expect(template).toContain('"/ONLYRECOVER"')
  expect(template).not.toContain('MessageBox')
  expect(() => probeTemplate('')).toThrow('hooks')
})
