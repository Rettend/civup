import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { freemem } from 'node:os'
import { relative, resolve } from 'node:path'
import { analyzerAssets, assertReleaseGameData } from '../../../config/game-data'
import { manifest, names, requireTarget, sha256, updates, validateFiles, versionParts } from './release-files'
import { github, publishDesktop, sourceTree } from './release-github'
import { releasePrivacy } from './release-privacy'
import { prepareTauri } from './tauri'

const desktop = resolve(import.meta.dirname, '..')
const root = resolve(desktop, '../..')
const output = resolve(root, '.local/desktop-release')
const templateUrl =
  'https://raw.githubusercontent.com/tauri-apps/tauri/tauri-cli-v2.12.4/crates/tauri-bundler/src/bundle/windows/nsis/installer.nsi'

export async function installerTemplate() {
  const response = await fetch(templateUrl)
  const source = await response.text()
  if (!response.ok || sha256(source) !== 'd00089d3b1a2c4a30d7b6e098079100cb8f25e980f84d4515aca4597b95e967d')
    throw new Error('Review the pinned Tauri NSIS template before building.')
  return customizeInstaller(source)
}

export async function customizeInstaller(source: string) {
  const guard = await readFile(resolve(import.meta.dirname, 'installer.nsh'), 'utf8')
  // An upgrade replaces the installed files in place. Only a final uninstall removes integrations.
  const template = source
    .replace(/; 4\. Custom page[^]*?(?=; 5\. Choose install)/, () => `${guard}\n\n`)
    .replace(/  ; Abort downgrades[^]*?(?=FunctionEnd)/, '  Call WaitForUpdater\n  Call CheckInstall\n')
    .replace(/  !insertmacro CheckIfAppIsRunning .+/, '  Call CheckInstall')
    .replace(
      /  !insertmacro CheckIfAppIsRunning .+/,
      `  Call un.CheckProcesses
  \${If} $Refusal != ""
    IfSilent +2
    MessageBox MB_ICONSTOP|MB_OK "$Refusal"
    SetErrorLevel 1
    Quit
  \${EndIf}
  Call un.LockFiles
  Call un.RecoverFiles
  \${If} \${Errors}
    !insertmacro RecoveryFailed
  \${EndIf}
  \${If} $UpdateMode <> 1
    ExecWait '"$INSTDIR\\\${MAINBINARYNAME}.exe" --uninstall-integrations' $0
    ClearErrors
  \${EndIf}`,
    )
    .replace(
      '  ; Copy main executable\n  File',
      `  Call BeginReplacement
  ClearErrors
  InitPluginsDir
  SetOutPath "\${Staged}"
  IfErrors 0 +2
  Abort
  SetOverwrite try
  ClearErrors
  ; Copy main executable
  File`,
    )
    .replace(
      '  ; Create file associations',
      `  SetOverwrite on
  IfErrors 0 +2
  Abort
  WriteUninstaller "\${Staged}\\uninstall.exe"
  IfErrors 0 +2
  Abort
  SetOutPath $INSTDIR
  IfErrors 0 +2
  Abort
  Call ReplaceFiles
  ; Create file associations`,
    )
    .replace('  ; Create uninstaller\n  WriteUninstaller "$INSTDIR\\uninstall.exe"', '')
    .replace('Function .onInstSuccess', 'Function .onInstSuccess\n  Call CommitReplacement\n  Call ResumeUpdate')
    .replace(/  ; Removes the Autostart entry[^]*?(?=  ; Delete app data if)/, '')
    .replace(/Var DeleteAppDataCheckbox[^]*?(?=!define MUI_PAGE_CUSTOMFUNCTION_PRE un.SkipIfPassive)/, '')
    .replace(
      /  ; Delete app data if[^]*?; Clear the install location/,
      '  ${If} $UpdateMode <> 1\n    ; Clear the install location',
    )
    .replace(
      /    SetShellVarContext current\n    RmDir \/r "\$APPDATA[^\n]+\n    RmDir \/r "\$LOCALAPPDATA[^\n]+\n/,
      '',
    )
    // Remember the existing preference even when a manual upgrade uninstalls first.
    .replace(
      'Function .onInit',
      `Var PreviousAppRun
Function .onInit
  ReadRegStr $PreviousAppRun HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "\${PRODUCTNAME}"`,
    )
    .replace(
      '  ; Create start menu shortcut',
      `  \${If} $PreviousAppRun != ""
    WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "\${PRODUCTNAME}" '"$INSTDIR\\\${MAINBINARYNAME}.exe" --background'
  \${EndIf}
  ; Create start menu shortcut`,
    )
  if (/CheckIfAppIsRunning|RmForceShutdown|Page custom PageReinstall|DeleteAppData|RmDir\s+\/r\b/i.test(template))
    throw new Error('Unsafe uninstall template.')
  if (
    !template.includes('Call BeginReplacement') ||
    !template.includes('Call ReplaceFiles') ||
    !template.includes('Call CommitReplacement') ||
    template.includes('WriteUninstaller "$INSTDIR') ||
    !template.includes('SetOverwrite try')
  )
    throw new Error('Missing installer rollback steps.')
  return template
}

function capture(args: string[]) {
  const child = Bun.spawnSync(args, { cwd: root, windowsHide: true, stdin: 'ignore', stderr: 'inherit' })
  if (!child.success) throw new Error(`${args[0]} ${args[1]} failed.`)
  return child.stdout.toString().trim()
}

export function cargoJobs(bytes = freemem()) {
  return String(Math.min(8, Math.max(2, Math.floor(bytes / 1024 ** 3))))
}

export function preflight(games = 'CivilizationVI*,RimWorld*') {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build on Windows x64.')
  capture([
    'pwsh',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `
    $ErrorActionPreference='Stop'
    if (Get-Process ${games},cargo,rustc -ErrorAction SilentlyContinue) {throw 'Close these first: ${games}, other Rust builds.'}
    if ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt 2097152 -or (Get-PSDrive (Get-Location).Drive.Name).Free -lt 8GB) {throw 'Need 2 GB of free RAM and 8 GB of free disk space.'}
  `,
  ])
}

async function run(args: string[], env: NodeJS.ProcessEnv) {
  const child = Bun.spawn([process.execPath, ...args], {
    cwd: desktop,
    windowsHide: true,
    env,
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  if ((await child.exited) !== 0) throw new Error(`Failed to run ${args[0]}.`)
}

async function load(dir: string, version: string, target: string) {
  const n = names(version)
  const text = (name: string) => readFile(resolve(dir, name), 'utf8')
  const files = {
    exe: await readFile(resolve(dir, n.exe)),
    signature: await text(n.signature),
    checksum: await text(n.checksum),
    latest: JSON.parse(await text('latest.json')),
  }
  const receipt = JSON.parse(await text('build.json'))
  validateFiles(version, files, receipt, target)
  return {
    tree: sourceTree('', receipt.tree),
    hashes: {
      [n.exe]: sha256(files.exe),
      [n.signature]: sha256(files.signature),
      [n.checksum]: sha256(files.checksum),
      'latest.json': sha256(await text('latest.json')),
    },
  }
}

function cleanTree() {
  return sourceTree(
    capture(['git', 'status', '--porcelain', '--untracked-files=normal']),
    capture(['git', 'rev-parse', 'HEAD^{tree}']),
  )
}

async function build(version: string, dir: string, target: string, secrets: string) {
  const tree = cleanTree()
  assertReleaseGameData()
  preflight('RimWorld*')
  if (process.env.CIVUP_LOCAL_TARGETS_FILE || process.env.CARGO_BUILD_TARGET || process.env.TAURI_CONFIG)
    throw new Error('Remove target and Tauri overrides for a release.')
  const n = names(version)
  const key = resolve(secrets, 'desktop-updater.key')
  if ((await readFile(`${key}.pub`, 'utf8')).trim() !== updates.publicKey) throw new Error('Wrong updater key.')
  if (Bun.version !== '1.4.4') throw new Error('Build releases with Bun 1.4.4.')
  const privacy = await releasePrivacy(root, secrets)
  for (const value of Object.values(n)) privacy.checkText(value)
  const cargo = resolve(output, 'target')
  const env = {
    ...process.env,
    CARGO_ENCODED_RUSTFLAGS: privacy.rustflags,
    CARGO_TARGET_DIR: cargo,
    CARGO_BUILD_BUILD_DIR: resolve(output, 'build'),
    CARGO_BUILD_JOBS: cargoJobs(),
  }
  console.warn('Cargo jobs:', env.CARGO_BUILD_JOBS)
  const prepared = await prepareTauri(['build', '--ci', '--no-bundle'], env)
  const config = JSON.parse(prepared.args.at(-1)!)
  requireTarget(target, config.plugins.civup.target)
  delete config.plugins.civup.target
  if (!prepared.appFiles || !config.plugins.civup.serviceOrigin)
    throw new Error('Configure Discord and the release service first.')
  const template = resolve(output, 'installer.nsi')
  const analyzer = resolve(output, 'civup-analysis.exe')
  await mkdir(output, { recursive: true })
  await writeFile(template, await installerTemplate())
  const staged = (path: string) => relative(resolve(desktop, 'src-tauri'), path).replaceAll('\\', '/')
  const resources: Record<string, string> = { [staged(analyzer)]: 'civup-analysis.exe' }
  for (const [source, name] of Object.entries(prepared.appFiles.files)) {
    const dest = resolve(output, name)
    await copyFile(source, dest)
    resources[staged(dest)] = name
  }
  config.version = version
  config.build.features = ['discord-social']
  for (const window of config.app.windows) delete window.devtools
  config.plugins.civup.updates = updates
  config.plugins.updater = { pubkey: updates.publicKey, requireSignedVersion: true, windows: { installMode: 'quiet' } }
  config.bundle = {
    active: true,
    useLocalToolsDir: true,
    targets: ['nsis'],
    createUpdaterArtifacts: true,
    resources,
    windows: {
      allowDowngrades: false,
      webviewInstallMode: { type: 'downloadBootstrapper', silent: true },
      nsis: { installMode: 'currentUser', template: staged(template) },
    },
  }
  const overlay = ['--config', JSON.stringify(config)]
  await run(
    [
      'build',
      resolve(root, 'packages/civup-analyzer/scripts/desktop.ts'),
      '--compile',
      ...analyzerAssets(),
      `--compile-executable-path=${process.execPath}`,
      '--outfile',
      analyzer,
    ],
    env,
  )
  await privacy.check(analyzer)
  for (const name of Object.values(prepared.appFiles.files)) await privacy.check(resolve(output, name))
  await run(['x', '--no-install', 'tauri', 'build', '--no-bundle', '--ci', ...overlay], env)
  const binary = resolve(cargo, 'release/civup-desktop.exe')
  await privacy.check(binary, config.plugins.civup.serviceOrigin)
  const bytes = await readFile(binary)
  if (
    !bytes.includes(config.plugins.civup.serviceOrigin) ||
    !bytes.includes(updates.endpoint) ||
    !bytes.includes(updates.publicKey)
  )
    throw new Error('The executable does not contain the selected service and updater configuration.')
  const bundle = resolve(cargo, 'release/bundle/nsis')
  const exe = resolve(bundle, n.exe)
  if (await Bun.file(exe).exists())
    throw new Error('Move the previous installer out of the bundle folder before rebuilding this version.')
  await run(['x', '--no-install', 'tauri', 'bundle', '--ci', '--bundles', 'nsis', ...overlay], {
    ...env,
    TAURI_SIGNING_PRIVATE_KEY: key,
    TAURI_SIGNING_PRIVATE_KEY_PASSWORD: (await readFile(`${key}.password`, 'utf8')).trim(),
  })
  const signature = (await readFile(`${exe}.sig`, 'utf8')).trim()
  await privacy.check(exe, config.plugins.civup.serviceOrigin)
  const installer = await readFile(exe)
  if (installer.length > 256 * 1024 * 1024) throw new Error('Installer exceeds the desktop download limit.')
  const digest = sha256(installer)
  if (tree !== cleanTree()) throw new Error('Source changed during the release build.')
  await mkdir(dir, { recursive: true })
  await copyFile(exe, resolve(dir, n.exe))
  await writeFile(resolve(dir, n.signature), signature)
  await writeFile(resolve(dir, n.checksum), `${digest}  ${n.exe}\n`)
  const latest = `${JSON.stringify(manifest(version, signature), null, 2)}\n`
  privacy.checkText(latest)
  await writeFile(resolve(dir, 'latest.json'), latest)
  await writeFile(resolve(dir, 'build.json'), JSON.stringify({ tree, target, version, sha256: digest }))
  await load(dir, version, target)
  console.warn(`Verified ${dir}`)
}

async function upload(version: string, dir: string, target: string, publish: boolean, secrets: string) {
  const { tree, hashes } = await load(dir, version, target)
  const path = resolve(output, 'notes', `${version}.md`)
  const notes = (await Bun.file(path).exists()) ? (await readFile(path, 'utf8')).trim() : ''
  if (!notes) throw new Error(`Write the release notes in ${path}.`)
  const privacy = await releasePrivacy(root, secrets)
  privacy.checkText(notes)
  await publishDesktop(github(dir, capture), version, tree, dir, hashes, notes, publish)
}

export function parseArgs(args: string[]) {
  const [action, version, flag] = args
  if (
    !version ||
    !['build', 'upload'].includes(action ?? '') ||
    (args.length !== 2 && !(args.length === 3 && action === 'upload' && flag === '--publish'))
  )
    throw new Error('Use build VERSION or upload VERSION [--publish].')
  versionParts(version)
  return { action, version, publish: flag === '--publish' }
}

if (import.meta.main) {
  const { action, version, publish } = parseArgs(process.argv.slice(2))
  const secrets = resolve(root, capture(['git', 'rev-parse', '--git-common-dir']), '../.local/secrets')
  const { target } = JSON.parse(await readFile(resolve(secrets, 'desktop-release.json'), 'utf8'))
  if (typeof target !== 'string' || !target) throw new Error('Configure the desktop release target.')
  requireTarget(target, process.env.CIVUP_TARGET)
  const dir = resolve(output, names(version).tag)
  if (action === 'build') await build(version, dir, target, secrets)
  else await upload(version, dir, target, publish, secrets)
}
