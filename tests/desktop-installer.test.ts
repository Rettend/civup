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
    /CheckIfAppIsRunning|RmForceShutdown|Page custom PageReinstall|DeleteRegValue|TerminateProcess/i,
  )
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
  expect(template).toContain('Rename "${Pending}\\${Name}" "$INSTDIR\\${Name}"')
  expect(template).toContain('CreateDirectory "${Pending}\\${Name}.absent"')
  expect(template).toContain('Rename "${Pending}" "${Committed}"')
  expect(template).toContain('!insertmacro Payload DiscardFile')
  expect(template).toMatch(
    /Call BeginReplacement\n  SetOverwrite try[\s\S]*?File "\$\{MAINBINARYSRCPATH\}"[\s\S]*?IfErrors 0 \+2\n  Abort[\s\S]*?WriteUninstaller[\s\S]*?IfErrors 0 \+2\n  Abort\n  Call CommitReplacement/,
  )
  expect(template).toContain('Function .onInstSuccess\n  Call ResumeUpdate')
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
    '  SetOverwrite on',
    '  IfErrors 0 +2',
    `Exec '"$INSTDIR\\\${MAINBINARYNAME}.exe" $1'`,
    'MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not start. Open it from the Start menu."',
  ].join('\n')
  const template = probeTemplate(base)
  expect(template).toContain('File "/oname=fail-extract\\blocked.exe"')
  expect(template).toContain('StrCpy $2 "missing.exe"')
  expect(template).toContain('FileOpen $3 "$INSTDIR\\start-warning" w')
  expect(template).toContain('FileWrite $3 "$2"')
  expect(template).not.toContain('MessageBox')
  expect(() => probeTemplate('')).toThrow('hooks')
})
