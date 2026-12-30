// Run with Bun or Node. Import only the reviewed files; never copy a checkout wholesale.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../vendor/bge')
const revision = 'a57b8c8b51da19753cd7e973cd42aefeb37453f4'
const baseRelease = { tag: 'v0.12.0', revision: '0bcb7aff7a1ab891daf3e2866b63211f8428e926' }
const paths = [
  'LICENSE',
  'release/public_key.txt',
  'updater/src/http.rs',
  'updater/src/lib.rs',
  'updater/src/managed.rs',
  'updater/src/managed_profile.rs',
  'updater/src/release.rs',
]
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
// Keep the upstream transaction and rollback for both automatic updates and confirmed replacements.
function reviewedSource(path, original) {
  if (path === 'updater/src/release.rs') {
    if (digest(original) !== '01c5e60a13c455b426a98a23505d2acbaf07176c46aa6d83af043a92233a37bc')
      throw new Error('Review the signed release transport before importing a new revision.')
    return Buffer.from(
      original.toString().replace(
        'pub fn fetch_files(',
        `pub fn fetch_version(version: &str, work: &Path) -> Result<Manifest, String> {
    if version.is_empty() || version.len() > 64 || !version.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        return Err("Invalid release version.".into());
    }
    let base = format!("{RELEASES}/download/v{version}");
    download(&format!("{base}/manifest.json"), &work.join("manifest.json"), MAX_MANIFEST_SIZE)?;
    download(&format!("{base}/manifest.json.sig"), &work.join("manifest.json.sig"), 256)?;
    let manifest = verify_manifest(work)?;
    if manifest.version != version { return Err("Release version mismatch.".into()); }
    Ok(manifest)
}

pub fn fetch_files(`,
      ),
    )
  }
  if (path !== 'updater/src/managed.rs') return original
  if (digest(original) !== '03a85e7bfd77928789cf9093fca90bb1acbe76a4c2871064afecbad564c5d74c')
    throw new Error('Review the managed installer changes before importing a new revision.')
  return Buffer.from(
    original
      .toString()
      .replace(
        '    PreserveUnverified,',
        `    PreserveUnverified,
    Automatic,
    VerifiedPair([[u8; 64]; 2]),
    ReplaceCustom,`,
      )
      .replace(
        '    let m = release::verify_manifest(package)',
        `    install_if(game, package, policy, || true)
}

pub fn install_if(game: &Path, package: &Path, policy: OriginalPolicy, allowed: impl FnOnce() -> bool) -> Result<Ownership> {
    let m = release::verify_manifest(package)`,
      )
      .replace(
        '    let mut guard = process_closed;',
        `    if !allowed() { return Err(Error::Busy); }
    let mut guard = process_closed;`,
      )
      .replace(
        '        let current_hash = current.map(|b| release::digest(b));',
        `        let current_hash = current.map(|b| release::digest(b));
        let verified = if let OriginalPolicy::VerifiedPair(hashes) = policy {
            if prior.is_some() || current_hash.as_ref().is_none_or(|h| h.as_bytes() != hashes[i]) {
                return Err(Error::Conflict("The verified BGE pair changed.".into()));
            }
            true
        } else { false };
        if matches!(policy, OriginalPolicy::Automatic)
            && (current.is_none() || !prior.as_ref().is_some_and(|o| o.schema == SCHEMA)) {
            return Err(Error::Conflict("The managed installation changed.".into()));
        }
        let replacing = matches!(policy, OriginalPolicy::ReplaceCustom) && current.is_some_and(|b|
            b.windows(TARGETS[i].marker.len()).any(|w| w == TARGETS[i].marker)
                && b.windows(b"BetterGameDLLs".len()).any(|w| w == b"BetterGameDLLs"));
`,
      )
      .replace('hash != &p.installed_sha256)', 'hash != &p.installed_sha256 && !replacing)')
      .replace(
        '|| !matches!(policy, OriginalPolicy::PreserveUnverified)',
        '|| (!verified && !replacing && !matches!(policy, OriginalPolicy::PreserveUnverified))',
      ),
  )
}
const [mode = 'verify', checkout] = process.argv.slice(2)
if (!['verify', 'import'].includes(mode) || (mode === 'import' && !checkout)) {
  throw new Error('Usage: vendor.mjs verify [source-checkout] | import <source-checkout>')
}
const recordPath = resolve(root, 'provenance.json')
const previous = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, 'utf8')) : null
if (mode === 'verify' && previous?.sourceRevision !== revision) throw new Error('Unexpected vendor revision.')
const files = []
for (const path of paths) {
  const dest = resolve(root, path)
  const recorded = previous?.files.find(file => file.path === path)?.sha256
  if (mode === 'import' && existsSync(dest) && (!recorded || digest(readFileSync(dest)) !== recorded)) {
    throw new Error(`Preserve local changes before importing: ${path}`)
  }
  const original = checkout
    ? reviewedSource(path, execFileSync('git', ['-C', checkout, 'show', `${revision}:${path}`], { windowsHide: true }))
    : null
  if (mode === 'import') {
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, original)
  }
  const sha256 = digest(readFileSync(dest))
  if (mode === 'verify' && (sha256 !== recorded || (original && digest(original) !== sha256))) {
    throw new Error(`Reviewed source differs: ${path}`)
  }
  files.push({ path, sha256 })
}
if (mode === 'import') {
  writeFileSync(
    recordPath,
    `${JSON.stringify(
      {
        repository: 'https://github.com/Goaterino/Civ6-BetterGameExperience',
        sourceRevision: revision,
        baseRelease,
        license: 'MIT',
        files,
        packaging: 'Library-only Cargo.toml; CLI, game proxies and release binaries excluded.',
        localChanges: [
          'updater/src/release.rs: verify the signed manifest for an installed version (scripts/vendor.mjs)',
          'updater/src/managed.rs: guarded updates and explicit custom build replacement (scripts/vendor.mjs)',
        ],
      },
      null,
      2,
    )}\n`,
  )
}
console.log(`Reviewed vendor files ${mode === 'import' ? 'imported' : 'verified'} (${files.length}).`)
