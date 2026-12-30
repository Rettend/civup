use super::*;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

#[derive(Default)]
struct Fake {
    checks: AtomicUsize,
    downloads: AtomicUsize,
    installs: Mutex<Vec<bool>>,
    removes: AtomicUsize,
    recoveries: AtomicUsize,
    fail_check: AtomicBool,
    bad_signature: AtomicBool,
    oversized_manifest: AtomicBool,
    install_error: Mutex<Option<managed::Error>>,
    fail_inspection_after_install: AtomicBool,
    inspection_failed: AtomicBool,
}
fn manifest() -> release::Manifest {
    release::Manifest {
        version: "1.0.0".into(),
        files: managed::TARGETS
            .iter()
            .map(|t| release::File {
                name: t.name.into(),
                dest: t.dest.into(),
                size: 15,
                sha256: hash(b"synthetic proxy"),
            })
            .collect(),
    }
}
impl Backend for Fake {
    fn inspect(&self, game: &Path) -> std::result::Result<managed::Inspection, managed::Error> {
        if self.inspection_failed.load(Ordering::SeqCst) {
            return Err(managed::Error::Invalid("private diagnostic text".into()));
        }
        managed::inspect(game)
    }
    fn install(
        &self,
        _game: &Path,
        _package: &Path,
        policy: managed::OriginalPolicy,
        allowed: &mut dyn FnMut() -> bool,
    ) -> std::result::Result<(), managed::Error> {
        if !allowed() {
            return Err(managed::Error::Busy);
        }
        self.installs.lock().unwrap().push(matches!(
            policy,
            managed::OriginalPolicy::PreserveUnverified
        ));
        if let Some(error) = self.install_error.lock().unwrap().take() {
            return Err(error);
        }
        if self.fail_inspection_after_install.load(Ordering::SeqCst) {
            self.inspection_failed.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
    fn remove(&self, _game: &Path) -> std::result::Result<(), managed::Error> {
        self.removes.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn recover(&self, _game: &Path) -> std::result::Result<(), managed::Error> {
        self.recoveries.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
    fn fetch_manifest(&self, work: &Path) -> std::result::Result<release::Manifest, String> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        if self.fail_check.load(Ordering::SeqCst) {
            return Err("private diagnostic text".into());
        }
        let data = if self.oversized_manifest.load(Ordering::SeqCst) {
            vec![b' '; release::MAX_MANIFEST_SIZE as usize + 1]
        } else {
            br#"{"version":"1.0.0","lobby_version":"0.3.0","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","fixture":"synthetic"}"#.to_vec()
        };
        fs::write(work.join("manifest.json"), data).unwrap();
        // Deliberately not a signed release: the PRIVATE fake never reaches the real installer.
        fs::write(work.join("manifest.json.sig"), b"synthetic test signature").unwrap();
        Ok(manifest())
    }
    fn fetch_version(
        &self,
        version: &str,
        _work: &Path,
    ) -> std::result::Result<release::Manifest, String> {
        let mut m = manifest();
        m.version = version.into();
        m.files[0].sha256 = hash(b"BetterGameDLLs RolloverProxyStatus BgdVersion=0.9.0");
        m.files[1].sha256 = hash(b"BetterGameDLLs StartupProxyStatus");
        Ok(m)
    }
    fn verify_manifest(&self, _work: &Path) -> std::result::Result<release::Manifest, String> {
        if self.bad_signature.load(Ordering::SeqCst) {
            return Err("invalid signature".into());
        }
        Ok(manifest())
    }
    fn fetch_files(
        &self,
        _manifest: &release::Manifest,
        work: &Path,
    ) -> std::result::Result<(), String> {
        self.downloads.fetch_add(1, Ordering::SeqCst);
        for target in &managed::TARGETS {
            fs::write(work.join(target.name), b"synthetic proxy").unwrap();
        }
        Ok(())
    }
}
/// Steam's own DLLs, in TARGETS order. BGE installs its proxies beside them.
const ORIGINALS: [&str; 2] = [
    "GameCore_XP2_FinalRelease.dll",
    "DatabaseDLL_FinalRelease.dll",
];
fn game(root: &Path) -> PathBuf {
    let game = root.join("synthetic-game");
    for (target, original) in managed::TARGETS.iter().zip(ORIGINALS) {
        fs::create_dir_all(game.join(target.dest)).unwrap();
        fs::write(game.join(target.dest).join(original), b"synthetic original").unwrap();
    }
    fs::write(
        game.join(managed::TARGETS[1].dest)
            .join("CivilizationVI.exe"),
        b"not executable; synthetic fixture",
    )
    .unwrap();
    fs::write(
        game.join(managed::TARGETS[0].dest)
            .join("rollover_proxy.cfg"),
        b"keep settings",
    )
    .unwrap();
    game
}
fn owned(game: &Path, version: &str) {
    for target in &managed::TARGETS {
        fs::write(game.join(target.dest).join(target.name), b"synthetic proxy").unwrap();
    }
    fs::create_dir_all(game.join(".bettergamedlls")).unwrap();
    let ownership = managed::Ownership {
        schema: 2,
        release: version.into(),
        originals_verified: false,
        files: std::array::from_fn(|_| managed::OwnedFile {
            original_sha256: hash(b"synthetic original"),
            installed_sha256: hash(b"synthetic proxy"),
        }),
    };
    fs::write(
        game.join(".bettergamedlls/ownership.json"),
        serde_json::to_vec(&ownership).unwrap(),
    )
    .unwrap();
}
fn setup() -> (TempDir, PathBuf, Arc<Fake>, ComponentManager) {
    let dir = tempfile::tempdir().unwrap();
    let game = game(dir.path());
    let fake = Arc::new(Fake::default());
    let mut config = Config::new(dir.path().join("cache"));
    config.game_dir = Some(game.clone());
    let manager = ComponentManager::create(config, fake.clone()).unwrap();
    (dir, game, fake, manager)
}

#[test]
fn automatic_update_checks_again_after_download_and_reuses_the_release() {
    let (_dir, game, fake, manager) = setup();
    owned(&game, "0.9.0");
    let deferred = manager.automatic_update(|| {
        assert_eq!(fake.downloads.load(Ordering::SeqCst), 1);
        false
    });
    assert_eq!(deferred.unwrap_err().code, ErrorCode::Busy);
    assert!(fake.installs.lock().unwrap().is_empty());
    assert!(manager.automatic_update(|| true).unwrap().is_some());
    assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
    assert_eq!(*fake.installs.lock().unwrap(), [false]);
    for version in ["1.0.0", "2.0.0"] {
        owned(&game, version);
        assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    }
}

#[test]
fn automatic_update_skips_absent_modified_and_interrupted_installs() {
    let (_dir, game, fake, manager) = setup();
    assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    owned(&game, "0.9.0");
    let proxy = game.join(managed::TARGETS[1].dest).join("winmm.dll");
    let custom = b"BetterGameDLLs StartupProxyStatus dll_version0.9.1release source_revision";
    fs::write(&proxy, custom).unwrap();
    let status = manager.inspect().unwrap();
    assert!(status.custom_build);
    assert_eq!(status.installed_version.as_deref(), Some("0.9.1"));
    assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    assert_eq!(fs::read(&proxy).unwrap(), custom);
    fs::write(&proxy, b"foreign").unwrap();
    assert!(!manager.inspect().unwrap().custom_build);
    assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    owned(&game, "0.9.0");
    fs::create_dir(game.join(".bettergamedlls/transaction")).unwrap();
    assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
    assert!(fake.installs.lock().unwrap().is_empty());
}

#[test]
fn unrecorded_installations_require_both_hashes_from_one_signed_release() {
    let (_dir, game, fake, manager) = setup();
    let core = game
        .join(managed::TARGETS[0].dest)
        .join(managed::TARGETS[0].name);
    let startup = game.join(managed::TARGETS[1].dest).join("winmm.dll");
    fs::write(
        &core,
        b"BetterGameDLLs RolloverProxyStatus BgdVersion=0.9.0",
    )
    .unwrap();
    fs::write(
        &startup,
        b"BetterGameDLLs StartupProxyStatus custom dll_version0.9.0",
    )
    .unwrap();
    assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    let custom = manager.inspect().unwrap();
    assert!(custom.custom_build);
    assert_eq!(custom.installed_version.as_deref(), Some("0.9.0"));
    assert_eq!(fake.downloads.load(Ordering::SeqCst), 0);
    fs::write(&startup, b"BetterGameDLLs StartupProxyStatus").unwrap();
    fs::write(
        &core,
        b"BetterGameDLLs RolloverProxyStatus BgdVersion=0.9.0 custom",
    )
    .unwrap();
    assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
    fs::write(
        &core,
        b"BetterGameDLLs RolloverProxyStatus BgdVersion=0.9.0",
    )
    .unwrap();
    let official = manager.inspect().unwrap();
    assert!(!official.custom_build);
    assert_eq!(official.update, UpdateAvailability::Available);
    assert_eq!(official.installed_version.as_deref(), Some("0.9.0"));
    assert!(manager.automatic_update(|| true).unwrap().is_some());
    assert_eq!(fake.downloads.load(Ordering::SeqCst), 1);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
}

#[test]
fn automatic_failures_back_off_but_manual_check_still_works() {
    for failure in [
        ErrorCode::ReleaseCheckFailed,
        ErrorCode::ReleaseDownloadFailed,
        ErrorCode::PermissionDenied,
    ] {
        let (_dir, game, fake, manager) = setup();
        owned(&game, "0.9.0");
        match failure {
            ErrorCode::ReleaseCheckFailed => fake.fail_check.store(true, Ordering::SeqCst),
            ErrorCode::ReleaseDownloadFailed => fake.bad_signature.store(true, Ordering::SeqCst),
            _ => {
                *fake.install_error.lock().unwrap() = Some(managed::Error::Io(
                    std::io::ErrorKind::PermissionDenied.into(),
                ))
            }
        }
        assert_eq!(manager.automatic_update(|| true).unwrap_err().code, failure);
        assert!(manager.automatic_update(|| panic!()).unwrap().is_none());
        assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
        if failure != ErrorCode::PermissionDenied {
            assert!(fake.installs.lock().unwrap().is_empty());
        }
        fake.fail_check.store(false, Ordering::SeqCst);
        assert!(manager.check_release(true).is_ok());
    }
}

#[test]
fn construction_and_inspection_never_download_or_create_game_metadata() {
    let (dir, game, fake, manager) = setup();
    let status = manager.inspect().unwrap();
    assert_eq!(status.state, InstallationState::Unmanaged);
    assert_eq!(status.installed_version, None);
    assert!(!game.join(".bettergamedlls").exists());
    assert!(!dir.path().join("cache").exists());
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
}
#[test]
fn files_copied_in_by_hand_count_as_installed_only_when_they_are_ours() {
    let (_dir, game, _, manager) = setup();
    assert!(!manager.inspect().unwrap().installed_by_hand);
    let winmm = game.join("Base/Binaries/Win64Steam/winmm.dll");
    fs::write(&winmm, b"another mod").unwrap();
    assert!(!manager.inspect().unwrap().installed_by_hand);
    let mut bytes = vec![0; 70_000];
    bytes.extend(b"..BetterGameDLLs..");
    fs::write(&winmm, bytes).unwrap();
    let status = manager.inspect().unwrap();
    assert!(status.installed_by_hand);
    assert_eq!(status.state, InstallationState::Unmanaged);
    assert_eq!(status.installed_version, None);
}
#[test]
fn clean_first_install_and_update_use_recorded_files_only() {
    let (_dir, game, fake, manager) = setup();
    let release = manager.check_release(false).unwrap();
    manager
        .install(InstallRequest {
            release_id: release.id.clone(),
            acknowledge_unverified_originals: false,
        })
        .unwrap();
    owned(&game, "1.0.0");
    manager.update(&release.id).unwrap();
    assert_eq!(*fake.installs.lock().unwrap(), [false, false]);
    assert_eq!(
        manager
            .install(InstallRequest {
                release_id: release.id,
                acknowledge_unverified_originals: true
            })
            .unwrap_err()
            .code,
        ErrorCode::AlreadyManaged
    );
}
#[test]
fn adopting_unrecorded_bge_files_needs_explicit_consent() {
    let unrecorded_proxy = |game: &Path| {
        let target = &managed::TARGETS[0];
        let path = game.join(target.dest).join(target.name);
        fs::write(path, b"synthetic RolloverProxyStatus").unwrap();
    };
    let legacy_backup = |game: &Path| {
        let path = game
            .join(managed::TARGETS[1].dest)
            .join("DatabaseDLL_FinalRelease_orig.dll");
        fs::write(path, b"synthetic original").unwrap();
    };
    for existing in [&unrecorded_proxy as &dyn Fn(&Path), &legacy_backup] {
        let (_dir, game, fake, manager) = setup();
        existing(&game);
        let request = InstallRequest {
            release_id: "not checked".into(),
            acknowledge_unverified_originals: false,
        };
        assert_eq!(
            manager.install(request).unwrap_err().code,
            ErrorCode::ConsentRequired
        );
        assert!(fake.installs.lock().unwrap().is_empty());
        assert_eq!(fake.downloads.load(Ordering::SeqCst), 0);
        let release = manager.check_release(false).unwrap();
        manager
            .install(InstallRequest {
                release_id: release.id,
                acknowledge_unverified_originals: true,
            })
            .unwrap();
        assert_eq!(*fake.installs.lock().unwrap(), [true]);
    }
}
#[test]
fn update_and_remove_never_adopt_an_unmanaged_installation() {
    let (_dir, _game, fake, manager) = setup();
    assert_eq!(
        manager.update("anything").unwrap_err().code,
        ErrorCode::NotManaged
    );
    assert_eq!(manager.remove().unwrap_err().code, ErrorCode::NotManaged);
    assert!(fake.installs.lock().unwrap().is_empty());
    assert_eq!(fake.removes.load(Ordering::SeqCst), 0);
}
#[test]
fn cache_ttl_force_refresh_release_identity_and_cleanup() {
    let (dir, game, fake, manager) = setup();
    let first = manager.check_release(false).unwrap();
    assert!(!first.from_cache && !first.game_compatibility_verified);
    assert_eq!(first.lobby_version.as_deref(), Some("0.3.0"));
    assert!(manager.check_release(false).unwrap().from_cache);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
    manager.download_release(&first.id).unwrap();
    assert_eq!(fake.downloads.load(Ordering::SeqCst), 1);
    assert_eq!(
        manager.download_release("../outside").unwrap_err().code,
        ErrorCode::ReleaseSelectionChanged
    );
    let directory = manager
        .state
        .lock()
        .unwrap()
        .cache
        .as_ref()
        .unwrap()
        .directory
        .path()
        .to_owned();
    manager
        .state
        .lock()
        .unwrap()
        .cache
        .as_mut()
        .unwrap()
        .checked = Instant::now() - Duration::from_secs(3600);
    assert_eq!(
        manager.download_release(&first.id).unwrap_err().code,
        ErrorCode::ReleaseCheckRequired
    );
    manager.check_release(false).unwrap();
    assert_eq!(fake.checks.load(Ordering::SeqCst), 2);
    assert!(!directory.exists());
    manager.check_release(true).unwrap();
    assert_eq!(fake.checks.load(Ordering::SeqCst), 3);
    fs::write(dir.path().join("cache/unrelated"), b"keep unrelated").unwrap();
    fs::create_dir_all(game.join(".bettergamedlls/transaction")).unwrap();
    fs::write(
        game.join(".bettergamedlls/transaction/ready.json"),
        b"keep journal",
    )
    .unwrap();
    manager.clear_cache().unwrap();
    manager.clear_cache().unwrap();
    assert_eq!(
        fs::read(dir.path().join("cache/unrelated")).unwrap(),
        b"keep unrelated"
    );
    assert_eq!(
        fs::read(game.join(".bettergamedlls/transaction/ready.json")).unwrap(),
        b"keep journal"
    );
    assert_eq!(
        manager.download_release(&first.id).unwrap_err().code,
        ErrorCode::ReleaseCheckRequired
    );
}
#[test]
fn failed_refresh_and_oversize_metadata_leave_game_and_previous_cache_alone() {
    let (dir, game, fake, manager) = setup();
    let first = manager.check_release(false).unwrap();
    fake.fail_check.store(true, Ordering::SeqCst);
    let error = manager.check_release(true).unwrap_err();
    assert_eq!(error.code, ErrorCode::ReleaseCheckFailed);
    assert_eq!(manager.check_release(false).unwrap().id, first.id);
    assert!(!serde_json::to_string(&error)
        .unwrap()
        .contains("private diagnostic text"));
    fake.fail_check.store(false, Ordering::SeqCst);
    fake.oversized_manifest.store(true, Ordering::SeqCst);
    assert_eq!(
        manager.check_release(true).unwrap_err().code,
        ErrorCode::ReleaseCheckFailed
    );
    assert_eq!(fs::read_dir(dir.path().join("cache")).unwrap().count(), 1);
    assert!(!game.join(".bettergamedlls").exists());
}
#[test]
fn pending_recovery_blocks_other_mutations_and_survives_cache_clear() {
    let (_dir, game, fake, manager) = setup();
    fs::create_dir_all(game.join(".bettergamedlls/transaction")).unwrap();
    assert!(manager.inspect().unwrap().recovery_pending);
    assert_eq!(
        manager.update("anything").unwrap_err().code,
        ErrorCode::RecoveryRequired
    );
    assert_eq!(
        manager.remove().unwrap_err().code,
        ErrorCode::RecoveryRequired
    );
    assert_eq!(
        manager
            .install(InstallRequest {
                release_id: "anything".into(),
                acknowledge_unverified_originals: true
            })
            .unwrap_err()
            .code,
        ErrorCode::RecoveryRequired
    );
    manager.clear_cache().unwrap();
    manager.recover().unwrap();
    assert_eq!(fake.recoveries.load(Ordering::SeqCst), 1);
    assert!(game.join(".bettergamedlls/transaction").is_dir());
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
}
#[test]
fn only_a_complete_recorded_pair_has_an_installed_version() {
    let (_dir, game, fake, manager) = setup();
    owned(&game, "1.0.0");
    assert_eq!(
        manager.inspect().unwrap().installed_version.as_deref(),
        Some("1.0.0")
    );
    let release = manager.check_release(false).unwrap();
    assert_eq!(
        manager.inspect().unwrap().update,
        UpdateAvailability::Current
    );
    fs::write(
        game.join(managed::TARGETS[0].dest)
            .join(managed::TARGETS[0].name),
        b"unknown modification",
    )
    .unwrap();
    let status = manager.inspect().unwrap();
    assert_eq!(status.installed_version, None);
    assert_eq!(status.recorded_version.as_deref(), Some("1.0.0"));
    assert_eq!(status.state, InstallationState::RepairRequired);
    assert_eq!(status.update, UpdateAvailability::RepairRequired);
    assert_eq!(release.files.len(), 2);
    assert_eq!(
        manager.update(&release.id).unwrap_err().code,
        ErrorCode::InstallationChanged
    );
    assert_eq!(fake.downloads.load(Ordering::SeqCst), 0);
}
#[test]
fn downgrade_rejected_and_shared_errors_have_stable_safe_codes() {
    let (_dir, game, fake, manager) = setup();
    owned(&game, "2.0.0");
    let release = manager.check_release(false).unwrap();
    assert_eq!(
        manager.update(&release.id).unwrap_err().code,
        ErrorCode::DowngradeBlocked
    );
    owned(&game, "1.0.0");
    for (error, code) in [
        (managed::Error::GameRunning, ErrorCode::GameRunning),
        (
            managed::Error::RecoveryRequired("private diagnostic text".into()),
            ErrorCode::RecoveryRequired,
        ),
        (
            managed::Error::Io(std::io::Error::from(std::io::ErrorKind::PermissionDenied)),
            ErrorCode::PermissionDenied,
        ),
    ] {
        *fake.install_error.lock().unwrap() = Some(error);
        let error = manager.update(&release.id).unwrap_err();
        assert_eq!(error.code, code);
        assert!(!serde_json::to_string(&error)
            .unwrap()
            .contains("private diagnostic text"));
    }
}
#[test]
fn successful_write_is_not_reported_as_failed_if_refresh_fails() {
    let (_dir, _game, fake, manager) = setup();
    let release = manager.check_release(false).unwrap();
    fake.fail_inspection_after_install
        .store(true, Ordering::SeqCst);
    let result = manager
        .install(InstallRequest {
            release_id: release.id,
            acknowledge_unverified_originals: true,
        })
        .unwrap();
    assert!(result.installation.is_none());
    assert!(result.inspection_error.is_some());
}
#[test]
fn one_operation_mutex_is_shared_by_clones_without_wait_loops() {
    let (_dir, _game, _fake, manager) = setup();
    let clone = manager.clone();
    let _held = manager.state.lock().unwrap();
    assert_eq!(clone.inspect().unwrap_err().code, ErrorCode::Busy);
    assert_eq!(
        clone.check_release(false).unwrap_err().code,
        ErrorCode::Busy
    );
    assert_eq!(clone.clear_cache().unwrap_err().code, ErrorCode::Busy);
}
#[test]
fn invalid_selection_preserves_previous_path_and_cache_cannot_be_in_game() {
    let (_dir, game, _fake, manager) = setup();
    assert_eq!(
        manager
            .set_game_path(Some(game.join("missing")))
            .unwrap_err()
            .code,
        ErrorCode::InvalidGamePath
    );
    assert_eq!(
        manager.inspect().unwrap().state,
        InstallationState::Unmanaged
    );
    manager.state.lock().unwrap().config.cache_dir = game.join("must-not-create");
    assert_eq!(
        manager.check_release(false).unwrap_err().code,
        ErrorCode::InvalidConfiguration
    );
    assert!(!game.join("must-not-create").exists());
}
#[test]
fn real_backend_rejects_unsigned_synthetic_package_before_any_game_write() {
    let dir = tempfile::tempdir().unwrap();
    let game = game(dir.path());
    let package = dir.path().join("package");
    fs::create_dir(&package).unwrap();
    fs::write(package.join("manifest.json"), b"{}").unwrap();
    fs::write(
        package.join("manifest.json.sig"),
        b"synthetic, not a signature",
    )
    .unwrap();
    let error = Native
        .install(
            &game,
            &package,
            managed::OriginalPolicy::PreserveUnverified,
            &mut || true,
        )
        .unwrap_err();
    assert!(matches!(error, managed::Error::Invalid(_)));
    assert!(!game.join(".bettergamedlls").exists());
}
#[test]
fn steam_discovery_uses_app_manifest_and_rejects_traversal_and_bad_metadata() {
    let dir = tempfile::tempdir().unwrap();
    let steam = dir.path().join("steam");
    fs::create_dir_all(steam.join("steamapps/common")).unwrap();
    let synthetic = game(&steam.join("steamapps/common"));
    let manifest = steam.join("steamapps/appmanifest_289070.acf");
    fs::write(
        &manifest,
        b"\"AppState\" { \"appid\" \"289070\" \"installdir\" \"synthetic-game\" }",
    )
    .unwrap();
    let found = discovery::discover(std::slice::from_ref(&steam));
    assert_eq!(found.candidates.len(), 1);
    assert_eq!(
        found.candidates[0].game_dir,
        fs::canonicalize(synthetic).unwrap()
    );
    fs::write(
        &manifest,
        b"\"AppState\" { \"appid\" \"289070\" \"installdir\" \"../outside\" }",
    )
    .unwrap();
    assert!(discovery::discover(std::slice::from_ref(&steam))
        .candidates
        .is_empty());
    fs::write(&manifest, vec![b' '; 65537]).unwrap();
    assert_eq!(
        discovery::discover(std::slice::from_ref(&steam)).issues[0].code,
        DiscoveryIssueCode::InvalidSteamMetadata
    );
    fs::remove_file(&manifest).unwrap();
    fs::create_dir(&manifest).unwrap();
    assert_eq!(
        discovery::discover(&[steam]).issues[0].code,
        DiscoveryIssueCode::UnreadableSteamMetadata
    );
}

#[cfg(windows)]
#[test]
fn clearing_a_replaced_cache_directory_does_not_follow_a_junction_into_game_data() {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let (_dir, game, _fake, manager) = setup();
    manager.check_release(false).unwrap();
    let path = manager
        .state
        .lock()
        .unwrap()
        .cache
        .as_ref()
        .unwrap()
        .directory
        .path()
        .to_owned();
    fs::remove_file(path.join("manifest.json")).unwrap();
    fs::remove_file(path.join("manifest.json.sig")).unwrap();
    fs::remove_dir(&path).unwrap();
    let status = Command::new("cmd.exe")
        .args(["/C", "mklink", "/J"])
        .arg(&path)
        .arg(&game)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(release::CREATE_NO_WINDOW)
        .status()
        .unwrap();
    assert!(status.success());
    manager.clear_cache().unwrap();
    assert_eq!(
        fs::read(
            game.join(managed::TARGETS[0].dest)
                .join("rollover_proxy.cfg")
        )
        .unwrap(),
        b"keep settings"
    );
    assert!(game
        .join(managed::TARGETS[0].dest)
        .join(ORIGINALS[0])
        .is_file());
}
