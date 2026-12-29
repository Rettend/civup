import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rename, rm, rmdir, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { cargoJobs, installerTemplate, preflight } from './release'
import { sha256 } from './release-files'
import { ProbeFolders, buildFiles, onlyFiles, updaterFiles } from './update-smoke-folders'

export function probeIdentity(id: string) {
  if (!/^[a-f0-9]{16}$/.test(id)) throw new Error('Invalid test identity.')
  const product = `UpdateProbe${id}`
  return {
    product,
    registry: `HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${product}`,
    identifier: `test.local.probe${id}`,
    binary: `probe${id}`,
  }
}

// Only the disposable installer has fault injection. Record the warning instead of opening a dialog.
export function probeTemplate(template: string) {
  const start = `Exec '"$INSTDIR\\\${MAINBINARYNAME}.exe" $1'`
  const warning = 'MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not start. Open it from the Start menu."'
  const retry = 'MessageBox MB_ICONSTOP|MB_OK "${PRODUCTNAME} could not finish installing. Run the installer again."'
  const recover = 'Function BeginReplacement\n  Call LockFiles\n  Call RecoverFiles\n  IfErrors failed'
  const cancel = 'Function CancelReplacement'
  const finish = '!macro InstallFile Name'
  for (const anchor of [start, warning, finish, retry, recover, cancel])
    if (template.split(anchor).length !== 2) throw new Error('Review the probe installer hooks.')
  return template
    .replace(
      retry,
      `FileOpen $3 "$INSTDIR\\recovery-warning" w
  FileWrite $3 "retry"
  FileClose $3`,
    )
    .replace(
      cancel,
      () => `${cancel}
  IfFileExists "$INSTDIR\\fail-restore" 0 +2
  FileOpen $8 "$INSTDIR\\probe.txt" r`,
    )
    .replace(
      recover,
      () => `${recover}
  \${GetOptions} $CMDLINE "/ONLYRECOVER" $0
  \${IfNot} \${Errors}
    SetErrorLevel 0
    Quit
  \${EndIf}
  ClearErrors`,
    )
    .replace(
      finish,
      () => `${finish}
  !if "\${Name}" == "uninstall.exe"
    IfFileExists "$INSTDIR\\fail-extract" failed
  !endif`,
    )
    .replace(
      start,
      () => `StrCpy $2 "\${MAINBINARYNAME}.exe"
    IfFileExists "$INSTDIR\\fail-start" 0 +2
    StrCpy $2 "missing.exe"
    Exec '"$INSTDIR\\$2" $1'`,
    )
    .replace(
      warning,
      `FileOpen $3 "$INSTDIR\\start-warning" w
      FileWrite $3 "$2"
      FileClose $3`,
    )
}

interface RegistryKey {
  children: number
  values: Record<string, unknown>
}

export function ownsInstallation(
  entries: RegistryKey[],
  marker: string,
  install: string,
  product: string,
  binary: string,
) {
  const [vendor, location, key] = entries
  if (
    entries.length !== 3 ||
    !vendor ||
    !location ||
    !key ||
    vendor.children !== 1 ||
    location.children ||
    key.children
  )
    return false
  if (Object.keys(vendor.values).length || location.values.ProbeRun !== marker || key.values.ProbeRun !== marker)
    return false
  if (Object.keys(location.values).some(name => !['', 'ProbeRun', 'Installer Language'].includes(name))) return false
  const allowed = new Set([
    'DisplayName',
    'DisplayIcon',
    'DisplayVersion',
    'MainBinaryName',
    'Publisher',
    'InstallLocation',
    'UninstallString',
    'NoModify',
    'NoRepair',
    'EstimatedSize',
    'ProbeRun',
  ])
  const values = key.values
  return (
    !Object.keys(values).some(name => !allowed.has(name)) &&
    location.values[''] === install &&
    values.DisplayName === product &&
    values.Publisher === product &&
    (values.DisplayVersion === '0.1.0' || values.DisplayVersion === '0.1.1') &&
    values.MainBinaryName === `${binary}.exe` &&
    values.InstallLocation === `"${install}"` &&
    values.UninstallString === `"${resolve(install, 'uninstall.exe')}"`
  )
}

async function smoke() {
  preflight()
  const { product, identifier, binary, registry } = probeIdentity(randomUUID().replaceAll('-', '').slice(0, 16))
  const local = process.env.LOCALAPPDATA
  const roaming = process.env.APPDATA
  if (!local || !roaming) throw new Error('Windows profile not found.')
  const temp = resolve(tmpdir(), product)
  const updater = resolve(tmpdir(), `${product}-updater`)
  const appData = resolve(roaming, identifier)
  const data = resolve(local, identifier)
  const install = resolve(local, product)
  const unrelated = resolve(local, `${product}-other`)
  const app = resolve(install, `${binary}.exe`)
  const uninstall = resolve(install, 'uninstall.exe')
  const cli = resolve(import.meta.dirname, '../node_modules/@tauri-apps/cli/tauri.js')
  const key = resolve(temp, 'test.key')
  const target = resolve(temp, 'target')
  const project = resolve(temp, 'src-tauri')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CARGO_TARGET_DIR: target,
    CARGO_BUILD_BUILD_DIR: resolve(temp, 'build'),
    CARGO_BUILD_JOBS: cargoJobs(),
    PROBE_IDENTIFIER: identifier,
  }
  for (const name of Object.keys(env)) if (/^(TAURI_|CIVUP_|CARGO_BUILD_TARGET$)/.test(name)) delete env[name]
  const vendor = `HKCU:\\Software\\${product}`
  const marker = randomUUID()
  const location = `${vendor}\\${product}`
  function ps(command: string) {
    const child = Bun.spawnSync(
      ['pwsh', '-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop';${command}`],
      {
        windowsHide: true,
        stdin: 'ignore',
        env: { ...process.env, PROBE_INSTALL: install, PROBE_TEMP: temp, PROBE_UPDATER: updater },
      },
    )
    if (!child.success)
      throw new Error(`Could not inspect ${install}, ${registry}, ${vendor}, ${location}, ${temp}, ${updater}.`)
    return child.stdout.toString().trim()
  }
  const shortcuts = ['DesktopDirectory', 'Programs'].map(folder =>
    resolve(ps(`[Environment]::GetFolderPath('${folder}')`), `${product}.lnk`),
  )
  const keys = [registry, vendor, location, `HKCU:\\Software\\Classes\\AppUserModelId\\${identifier}`]
  const leftovers = () => [
    ...shortcuts.filter(path => existsSync(path)),
    ...ps(`@('${keys.join("','")}') | Where-Object {Test-Path -LiteralPath $_}`)
      .split(/\r?\n/)
      .filter(Boolean),
  ]
  const absent = () => !existsSync(app) && !existsSync(uninstall) && !leftovers().length
  const roots = [temp, updater, data, unrelated, install, appData]
  const collision = [...roots.filter(path => existsSync(path)), ...leftovers()]
  if (collision.length) throw new Error(`Already in use: ${collision.join(', ')}`)
  const folders = new ProbeFolders()
  let installed = false
  let uninstallerHash = ''
  const idle = () =>
    ps(`$paths=@($env:PROBE_INSTALL,$env:PROBE_TEMP,$env:PROBE_UPDATER)
    foreach($p in Get-CimInstance Win32_Process){
      foreach($path in $paths){if($p.ExecutablePath -and $p.ExecutablePath.StartsWith($path+'\\',[StringComparison]::OrdinalIgnoreCase)){return 'busy'}}
    }
    'idle'`) === 'idle'
  const version = () => ps(`Get-ItemPropertyValue -LiteralPath '${registry}' -Name DisplayVersion`)
  async function wait(check: () => boolean) {
    const end = Date.now() + 90000
    while (!check()) {
      if (Date.now() > end) throw new Error(`Timed out. Check: ${[...roots, ...keys, ...shortcuts].join(', ')}`)
      await Bun.sleep(300)
    }
  }
  async function run(args: string[], options: { secret?: boolean; expected?: number; build?: boolean } = {}) {
    const command = options.build
      ? args
      : [
          'pwsh',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `
      $ErrorActionPreference='Stop'
      $child=Start-Process -FilePath $env:PROBE_PROGRAM -ArgumentList $env:PROBE_ARGS -WindowStyle Hidden -Wait -PassThru
      exit $child.ExitCode`,
        ]
    const child = Bun.spawn(command, {
      cwd: temp,
      env: options.build
        ? env
        : { ...process.env, TMP: updater, TEMP: updater, PROBE_PROGRAM: args[0], PROBE_ARGS: args.slice(1).join(' ') },
      windowsHide: true,
      stdin: 'ignore',
      stdout: options.secret ? 'ignore' : 'inherit',
      stderr: options.secret ? 'ignore' : 'inherit',
    })
    const code = await child.exited
    if (child.signalCode || code !== (options.expected ?? 0))
      throw new Error(`Unexpected exit code ${code} from ${options.build ? 'Tauri' : product}.`)
  }
  const installer = (v: string) => resolve(target, `debug/bundle/nsis/${product}_${v}_x64-setup.exe`)
  let signature = ''
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/latest.json') {
        return Response.json({
          version: '0.1.1',
          platforms: { 'windows-x86_64': { signature, url: env.PROBE_PACKAGE } },
        })
      }
      if (path === '/setup.exe') return new Response(Bun.file(installer('0.1.1')))
      return new Response(null, { status: 404 })
    },
  })
  env.PROBE_ENDPOINT = `http://127.0.0.1:${server.port}/latest.json`
  env.PROBE_PACKAGE = `http://127.0.0.1:${server.port}/setup.exe`
  const sentinel = resolve(data, 'sentinel')
  const result = resolve(data, 'result')
  const sibling = resolve(unrelated, 'sentinel')
  async function verifyData() {
    for (const file of [sentinel, sibling])
      if ((await readFile(file, 'utf8')) !== identifier) throw new Error('Test data changed.')
  }
  async function rememberInstall() {
    folders.inspect(install, onlyFiles(`${binary}.exe`, 'uninstall.exe', 'probe.txt'))
    if (!existsSync(app) || !existsSync(uninstall)) throw new Error(`Incomplete installation: ${install}`)
    uninstallerHash = sha256(await readFile(uninstall))
    installed = true
  }
  async function removeInstall() {
    if (!installed) return
    await wait(idle)
    folders.inspect(
      install,
      onlyFiles(`${binary}.exe`, 'uninstall.exe', 'probe.txt', 'fail-start', 'start-warning', 'fail-extract'),
    )
    const entries = JSON.parse(
      ps(`
      $entries=foreach($path in '${vendor}','${location}','${registry}'){
        $item=Get-Item -LiteralPath $path
        $values=@{}
        foreach($name in $item.GetValueNames()){$values[$name]=$item.GetValue($name)}
        @{children=$item.SubKeyCount;values=$values}
      }
      ConvertTo-Json -InputObject $entries -Depth 4 -Compress`),
    )
    if (
      !ownsInstallation(entries, marker, install, product, binary) ||
      shortcuts.some(path => existsSync(path)) ||
      sha256(await readFile(uninstall)) !== uninstallerHash
    )
      throw new Error(`Unclear ownership: ${install}, ${registry}, ${vendor}, ${location}`)
    installed = false
    await run([uninstall, '/S'])
    await wait(idle)
    await wait(absent)
    // NSIS uninstalls from a copy of itself inside this run's private TEMP.
    const entriesAfter = folders.inspect(updater, updaterFiles(product, true))
    const copy = resolve(updater, '~nsu1.tmp/Un.exe')
    if (entriesAfter.has('~nsu1.tmp/Un.exe')) {
      if (sha256(await readFile(copy)) !== uninstallerHash) throw new Error(`Unknown uninstaller: ${copy}`)
      await rm(copy)
    }
    if (entriesAfter.has('~nsu1.tmp')) await rmdir(resolve(updater, '~nsu1.tmp'))
  }
  async function cleanup() {
    let incomplete = false
    await wait(idle)
    try {
      await removeInstall()
    } finally {
      await wait(idle)
      const remaining = leftovers()
      if (existsSync(appData)) remaining.push(appData)
      for (const path of remaining) console.warn(`Left in place: ${path}`)
      folders.cleanup()
      incomplete = remaining.length > 0
    }
    if (incomplete) throw new Error('Probe cleanup incomplete.')
  }
  try {
    folders.create(temp, buildFiles)
    await mkdir(resolve(project, 'src'), { recursive: true })
    await mkdir(resolve(temp, 'dist'))
    await writeFile(resolve(temp, 'dist/index.html'), '<!doctype html>')
    await writeFile(
      resolve(project, 'Cargo.toml'),
      `[package]
name = "${binary}"
version = "0.1.0"
edition = "2021"
[build-dependencies]
tauri-build = "=2.7.4"
[dependencies]
serde_json = "1"
tauri = "=2.12.5"
tauri-plugin-updater = { version = "=2.14.1", default-features = false, features = ["rustls-tls"] }
reqwest = {version="0.12",default-features=false,features=["rustls-tls","json"]}
[profile.dev]
debug=0
incremental=false`,
    )
    await writeFile(resolve(project, 'build.rs'), 'fn main(){tauri_build::build()}')
    await copyFile(resolve(import.meta.dirname, 'update-smoke.rs'), resolve(project, 'src/main.rs'))
    await copyFile(resolve(import.meta.dirname, '../src-tauri/icons/icon.ico'), resolve(project, 'icon.ico'))
    await writeFile(resolve(project, 'installer.nsi'), probeTemplate(await installerTemplate()))
    await run(['node', cli, 'signer', 'generate', '--ci', '-w', key], { secret: true, build: true })
    env.TAURI_SIGNING_PRIVATE_KEY = key
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
    const pubkey = (await readFile(`${key}.pub`, 'utf8')).trim()
    for (const v of ['0.1.0', '0.1.1']) {
      preflight()
      await writeFile(resolve(project, 'probe.txt'), v)
      const config = {
        productName: product,
        identifier,
        version: v,
        build: { frontendDist: '../dist' },
        app: { windows: [] },
        bundle: {
          active: true,
          useLocalToolsDir: true,
          publisher: product,
          icon: ['icon.ico'],
          resources: { 'probe.txt': 'probe.txt' },
          targets: ['nsis'],
          createUpdaterArtifacts: true,
          windows: {
            allowDowngrades: false,
            webviewInstallMode: { type: 'skip' },
            nsis: { installMode: 'currentUser', template: 'installer.nsi' },
          },
        },
        plugins: {
          updater: {
            pubkey,
            requireSignedVersion: true,
            dangerousInsecureTransportProtocol: true,
            windows: { installMode: 'quiet' },
          },
        },
      }
      await writeFile(resolve(project, 'tauri.conf.json'), JSON.stringify(config))
      await run(['node', cli, 'build', '--ci', '--debug', '--bundles', 'nsis'], { build: true })
    }
    folders.seal(temp)
    preflight()
    folders.create(updater, updaterFiles(product))
    folders.create(data, onlyFiles('sentinel', 'bad', 'result'))
    folders.create(unrelated, onlyFiles('sentinel'))
    folders.create(install, onlyFiles())
    if (!absent()) throw new Error(`Test installation already exists: ${install}, ${registry}, ${vendor}`)
    ps(`
      $null=New-Item -Path '${vendor}'
      foreach($path in '${location}','${registry}'){
        $null=New-Item -Path $path
        $null=New-ItemProperty -LiteralPath $path -Name ProbeRun -Value '${marker}' -PropertyType String
      }`)
    await writeFile(sentinel, identifier, { flag: 'wx' })
    await writeFile(sibling, identifier, { flag: 'wx' })
    await run([installer('0.1.0'), '/S', '/NS'])
    if (version() !== '0.1.0' || !existsSync(app)) throw new Error('Initial install failed.')
    await rememberInstall()
    const payload = [app, resolve(install, 'probe.txt'), uninstall]
    const before = await Promise.all(payload.map(file => readFile(file).then(sha256)))
    const fault = resolve(install, 'fail-extract')
    await writeFile(fault, 'block extraction', { flag: 'wx' })
    await run([installer('0.1.1'), '/S', '/NS'], { expected: 2 })
    folders.inspect(install, onlyFiles(`${binary}.exe`, 'uninstall.exe', 'probe.txt', 'fail-extract'))
    await rm(fault)
    for (const [i, file] of payload.entries())
      if (sha256(await readFile(file)) !== before[i]) throw new Error(`Rollback failed: ${file}`)
    if (version() !== '0.1.0' || existsSync(resolve(install, `.${identifier}.rollback`)))
      throw new Error('Incomplete rollback.')
    const rollback = `.${identifier}.rollback`
    const backup = resolve(install, rollback)
    const record = resolve(backup, 'in-progress.ini')
    const retry = resolve(install, 'recovery-warning')
    const lock = resolve(install, 'fail-restore')
    const failStart = resolve(install, 'fail-start')
    const warning = resolve(install, 'start-warning')
    const recover = [installer('0.1.1'), '/S', '/NS', '/ONLYRECOVER']
    const names = [`${binary}.exe`, 'probe.txt', 'uninstall.exe']
    const saved = names.map(name => resolve(backup, name))
    const inspectFailure = () => {
      const allowed = onlyFiles(
        ...names,
        'fail-extract',
        'fail-restore',
        'fail-start',
        'recovery-warning',
        ...[...names, 'in-progress.ini'].map(name => `${rollback}/${name}`),
      )
      folders.inspect(install, (name, dir) => (dir ? name === rollback : allowed(name, false)))
    }
    await writeFile(fault, 'block extraction', { flag: 'wx' })
    await writeFile(lock, 'lock resource', { flag: 'wx' })
    await writeFile(failStart, 'missing executable', { flag: 'wx' })
    await run([installer('0.1.1'), '/S', '/NS', '/UPDATE', `/WAITPID=${ps('$PID')}`], { expected: 1 })
    inspectFailure()
    if (
      existsSync(warning) ||
      (await readFile(retry, 'utf8')) !== 'retry' ||
      (await readFile(resolve(install, 'probe.txt'), 'utf8')) !== '0.1.1'
    )
      throw new Error('Failed restore did not stop the restart.')
    const journal = await readFile(record)
    const original = await Promise.all(saved.map(path => readFile(path)))
    for (const [i, bytes] of original.entries())
      if (sha256(bytes) !== before[i]) throw new Error(`Lost backup: ${saved[i]}`)
    for (const path of [retry, lock, fault, failStart]) await rm(path)
    await run(recover)
    await rememberInstall()
    for (const [i, file] of payload.entries())
      if (sha256(await readFile(file)) !== before[i]) throw new Error(`Recovery failed: ${file}`)
    await mkdir(backup)
    await writeFile(resolve(backup, 'in-progress.tmp'), journal.subarray(0, 17), { flag: 'wx' })
    await rename(uninstall, saved[2]!)
    await run(recover)
    await rememberInstall()
    if (sha256(await readFile(uninstall)) !== before[2]) throw new Error('Interrupted move lost the uninstaller.')
    await mkdir(backup)
    await run(recover)
    await rememberInstall()
    const bad = resolve(data, 'bad')
    await writeFile(bad, '', { flag: 'wx' })
    signature = (await readFile(`${installer('0.1.0')}.sig`, 'utf8')).trim()
    await run([app, '--background'])
    if ((await readFile(result, 'utf8')) !== 'rejected' || version() !== '0.1.0')
      throw new Error('Signature check failed.')
    folders.inspect(data)
    await rm(bad)
    await rm(result)
    signature = (await readFile(`${installer('0.1.1')}.sig`, 'utf8')).trim()
    await run([app, '--background'])
    await wait(() => existsSync(result) && idle())
    if ((await readFile(result, 'utf8')) !== 'updated' || version() !== '0.1.1')
      throw new Error('Update or restart failed.')
    await rememberInstall()
    const current = await Promise.all(payload.map(path => readFile(path).then(sha256)))
    await mkdir(backup)
    for (const [i, bytes] of original.entries()) await writeFile(saved[i]!, bytes, { flag: 'wx' })
    await writeFile(record, journal, { flag: 'wx' })
    await run(recover)
    await rememberInstall()
    for (const [i, file] of payload.entries())
      if (sha256(await readFile(file)) !== current[i]) throw new Error(`Stale backup replaced ${file}`)
    for (const file of [resolve(install, 'probe.txt'), uninstall]) {
      await mkdir(backup)
      for (const [i, bytes] of original.entries()) await writeFile(saved[i]!, bytes, { flag: 'wx' })
      await writeFile(record, journal, { flag: 'wx' })
      await truncate(file, 1)
      await run(recover)
      await rememberInstall()
      if (version() !== '0.1.0') throw new Error('Truncated install kept its version.')
      for (const [i, path] of payload.entries())
        if (sha256(await readFile(path)) !== before[i]) throw new Error(`Truncated install kept ${path}`)
      await run([installer('0.1.1'), '/S', '/NS'])
      await rememberInstall()
      if (version() !== '0.1.1') throw new Error('Retry after truncation failed.')
    }
    await verifyData()
    await run([installer('0.1.0'), '/S', '/NS'], { expected: 1 })
    if (version() !== '0.1.1') throw new Error('Downgrade succeeded.')
    await writeFile(failStart, 'missing executable', { flag: 'wx' })
    await run([installer('0.1.1'), '/S', '/NS', '/UPDATE', `/WAITPID=${ps('$PID')}`], { expected: 1 })
    if ((await readFile(warning, 'utf8')) !== 'missing.exe')
      throw new Error('Installer did not report a failed restart.')
    folders.inspect(install, onlyFiles(`${binary}.exe`, 'uninstall.exe', 'probe.txt', 'fail-start', 'start-warning'))
    await rm(warning)
    await rm(failStart)
    await rememberInstall()
    await removeInstall()
    await verifyData()
    console.warn(
      'Verified silent install, rollback, signature rejection, update, background restart, failed start, downgrade refusal, preserved data and uninstall.',
    )
  } finally {
    await server.stop(true)
    await cleanup()
  }
}
if (import.meta.main) await smoke()
