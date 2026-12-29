//! Opt-in measurements on synthetic files only; each measured operation gets a fresh process.
use super::*;
use std::ffi::c_void;
use std::os::windows::process::CommandExt;
use std::process::Command;
use std::time::Instant;

#[repr(C)]
#[derive(Default)]
struct Memory {
    size: u32,
    faults: u32,
    peak_working_set: usize,
    working_set: usize,
    pools_and_pagefile: [usize; 6],
}
#[repr(C)]
#[derive(Default)]
struct Time {
    low: u32,
    high: u32,
}
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> *mut c_void;
    fn GetProcessTimes(
        process: *mut c_void,
        creation: *mut Time,
        exit: *mut Time,
        kernel: *mut Time,
        user: *mut Time,
    ) -> i32;
}
#[link(name = "psapi")]
extern "system" {
    fn GetProcessMemoryInfo(process: *mut c_void, counters: *mut Memory, size: u32) -> i32;
}
fn cpu_ms() -> u64 {
    let (mut creation, mut exit, mut kernel, mut user) = (
        Time::default(),
        Time::default(),
        Time::default(),
        Time::default(),
    );
    assert_ne!(
        unsafe {
            GetProcessTimes(
                GetCurrentProcess(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        },
        0
    );
    let ticks = |t: Time| ((t.high as u64) << 32) | t.low as u64;
    (ticks(kernel) + ticks(user)) / 10_000
}
fn peak_mib() -> f64 {
    let mut memory = Memory {
        size: std::mem::size_of::<Memory>() as u32,
        ..Memory::default()
    };
    assert_ne!(
        unsafe {
            GetProcessMemoryInfo(
                GetCurrentProcess(),
                &mut memory,
                std::mem::size_of::<Memory>() as u32,
            )
        },
        0
    );
    memory.peak_working_set as f64 / (1024.0 * 1024.0)
}
fn large_pair(version: u8) -> [Vec<u8>; 2] {
    std::array::from_fn(|i| {
        let mut bytes = vec![version; 8 * 1024 * 1024];
        bytes[..TARGETS[i].marker.len()].copy_from_slice(TARGETS[i].marker);
        bytes
    })
}

#[test]
#[ignore = "writes large synthetic fixtures; run explicitly in release mode with --nocapture"]
fn synthetic_large_file_profile() {
    if let Some(root) = std::env::var_os("BGD_PROFILE_ROOT") {
        let root = PathBuf::from(root);
        assert_eq!(
            fs::read(root.join("synthetic-profile-only")).unwrap(),
            b"synthetic"
        );
        let mode = std::env::var("BGD_PROFILE_MODE").unwrap();
        let cpu = cpu_ms();
        let start = Instant::now();
        if mode == "inspect" {
            assert!(inspect(&root)
                .unwrap()
                .files
                .iter()
                .all(|s| *s == FileState::Installed));
        } else {
            let l = Locked::open(&root, &mut || Ok(())).unwrap();
            match mode.as_str() {
                "install" | "update" => {
                    install_locked(
                        &l,
                        large_pair(2).map(Into::into),
                        "1.0.2",
                        OriginalPolicy::PreserveUnverified,
                        &mut || Ok(()),
                        &mut |_| Ok(()),
                    )
                    .unwrap();
                }
                "remove" => remove_locked(&l, &mut || Ok(()), &mut |_| Ok(())).unwrap(),
                "recover" => recover_locked(&l, &mut || Ok(())).unwrap(),
                _ => panic!("unknown synthetic profile mode"),
            }
        }
        println!(
            "PROFILE {mode}: CPU={} ms, elapsed={} ms, peak working set={:.1} MiB",
            cpu_ms() - cpu,
            start.elapsed().as_millis(),
            peak_mib()
        );
        return;
    }
    for mode in ["install", "update", "inspect", "remove", "recover"] {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("synthetic-profile-only"), b"synthetic").unwrap();
        for (i, t) in TARGETS.iter().enumerate() {
            fs::create_dir_all(dir.path().join(t.dest)).unwrap();
            fs::write(
                target_paths(dir.path())[5 + i].clone(),
                vec![i as u8; 64 * 1024 * 1024],
            )
            .unwrap();
        }
        if mode != "install" {
            let l = Locked::open(dir.path(), &mut || Ok(())).unwrap();
            install_locked(
                &l,
                large_pair(1).map(Into::into),
                "1.0.1",
                OriginalPolicy::PreserveUnverified,
                &mut || Ok(()),
                &mut |_| Ok(()),
            )
            .unwrap();
            if mode == "recover" {
                assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _ = install_locked(
                        &l,
                        large_pair(2).map(Into::into),
                        "1.0.2",
                        OriginalPolicy::RecordedOnly,
                        &mut || Ok(()),
                        &mut |step| {
                            if step == 3 {
                                panic!("synthetic profile interruption");
                            }
                            Ok(())
                        },
                    );
                }))
                .is_err());
            }
        }
        let status = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "managed::profile::synthetic_large_file_profile",
                "--ignored",
                "--nocapture",
            ])
            .env("BGD_PROFILE_ROOT", dir.path())
            .env("BGD_PROFILE_MODE", mode)
            .creation_flags(release::CREATE_NO_WINDOW)
            .status()
            .unwrap();
        assert!(status.success());
    }
}
