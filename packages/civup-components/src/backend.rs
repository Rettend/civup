//! A private testing seam, not a selectable installer or signature verifier in the public API.
use bgd_updater::{managed, release};
use std::path::Path;

pub(crate) trait Backend: Send + Sync {
    fn inspect(&self, game: &Path) -> std::result::Result<managed::Inspection, managed::Error>;
    fn install(
        &self,
        game: &Path,
        package: &Path,
        policy: managed::OriginalPolicy,
        allowed: &mut dyn FnMut() -> bool,
    ) -> std::result::Result<(), managed::Error>;
    fn remove(&self, game: &Path) -> std::result::Result<(), managed::Error>;
    fn recover(&self, game: &Path) -> std::result::Result<(), managed::Error>;
    fn fetch_manifest(&self, work: &Path) -> std::result::Result<release::Manifest, String>;
    fn fetch_version(
        &self,
        version: &str,
        work: &Path,
    ) -> std::result::Result<release::Manifest, String>;
    fn verify_manifest(&self, work: &Path) -> std::result::Result<release::Manifest, String>;
    fn fetch_files(
        &self,
        manifest: &release::Manifest,
        work: &Path,
    ) -> std::result::Result<(), String>;
}
pub(crate) struct Native;
impl Backend for Native {
    fn inspect(&self, game: &Path) -> std::result::Result<managed::Inspection, managed::Error> {
        managed::inspect(game)
    }
    fn install(
        &self,
        game: &Path,
        package: &Path,
        policy: managed::OriginalPolicy,
        allowed: &mut dyn FnMut() -> bool,
    ) -> std::result::Result<(), managed::Error> {
        managed::install_if(game, package, policy, allowed).map(drop)
    }
    fn remove(&self, game: &Path) -> std::result::Result<(), managed::Error> {
        managed::remove(game)
    }
    fn recover(&self, game: &Path) -> std::result::Result<(), managed::Error> {
        managed::recover(game)
    }
    fn fetch_manifest(&self, work: &Path) -> std::result::Result<release::Manifest, String> {
        check_transport()?;
        release::fetch_manifest(work)
    }
    fn fetch_version(
        &self,
        version: &str,
        work: &Path,
    ) -> std::result::Result<release::Manifest, String> {
        check_transport()?;
        release::fetch_version(version, work)
    }
    fn verify_manifest(&self, work: &Path) -> std::result::Result<release::Manifest, String> {
        release::verify_manifest(work)
    }
    fn fetch_files(
        &self,
        manifest: &release::Manifest,
        work: &Path,
    ) -> std::result::Result<(), String> {
        check_transport()?;
        release::fetch_files(manifest, work)
    }
}

fn check_transport() -> std::result::Result<(), String> {
    // The shared WinHTTP transport caps every response body while reading it. A local release
    // folder would replace the upstream endpoints, so the companion never honours one.
    if std::env::var_os("BGD_DIST").is_some() {
        return Err("Local release overrides are not supported by the companion.".into());
    }
    if cfg!(windows) {
        Ok(())
    } else {
        Err("Windows release transport is unavailable.".into())
    }
}
