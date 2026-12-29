use std::{
    fs,
    io::{self, Write},
    path::Path,
};

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        os::windows::{ffi::OsStrExt, io::FromRawHandle},
        ptr::null_mut,
    };
    use windows_sys::Win32::{
        Foundation::{LocalFree, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
            },
            GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_USER,
        },
        Storage::FileSystem::{
            CreateFileW, MoveFileExW, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, MOVEFILE_REPLACE_EXISTING,
            MOVEFILE_WRITE_THROUGH, WRITE_DAC,
        },
    };
    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }
    pub(super) fn create(path: &Path) -> io::Result<fs::File> {
        let mut user = [0usize; 128];
        let mut len = 0;
        let mut sid = null_mut();
        let mut descriptor = null_mut();
        // GetCurrentProcessToken is a Windows pseudo-handle.
        unsafe {
            if GetTokenInformation(
                -4isize as _,
                TokenUser,
                user.as_mut_ptr().cast(),
                std::mem::size_of_val(&user) as u32,
                &mut len,
            ) == 0
                || ConvertSidToStringSidW((*user.as_ptr().cast::<TOKEN_USER>()).User.Sid, &mut sid)
                    == 0
            {
                return Err(io::Error::last_os_error());
            }
            let mut sddl: Vec<u16> = "D:P(A;;FA;;;".encode_utf16().collect();
            let mut p = sid;
            while *p != 0 {
                sddl.push(*p);
                p = p.add(1);
            }
            LocalFree(sid.cast());
            sddl.extend([b')' as u16, 0]);
            if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                1,
                &mut descriptor,
                null_mut(),
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let attrs = SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: descriptor,
                bInheritHandle: 0,
            };
            let handle = CreateFileW(
                wide(path).as_ptr(),
                GENERIC_WRITE | WRITE_DAC,
                0,
                &attrs,
                CREATE_NEW,
                FILE_ATTRIBUTE_NORMAL,
                null_mut(),
            );
            let error = io::Error::last_os_error();
            LocalFree(descriptor);
            if handle == INVALID_HANDLE_VALUE {
                return Err(error);
            }
            Ok(fs::File::from_raw_handle(handle))
        }
    }
    pub(super) fn permissions(dst: &Path, file: &fs::File) -> io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Security::{
            GetFileSecurityW, GetSecurityDescriptorControl, SetKernelObjectSecurity,
            DACL_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PROTECTED,
            UNPROTECTED_DACL_SECURITY_INFORMATION,
        };
        let path = wide(dst);
        let mut len = 0;
        unsafe {
            GetFileSecurityW(
                path.as_ptr(),
                DACL_SECURITY_INFORMATION,
                null_mut(),
                0,
                &mut len,
            );
            if len == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut data = vec![0usize; (len as usize).div_ceil(std::mem::size_of::<usize>())];
            let descriptor = data.as_mut_ptr().cast();
            let mut control = 0;
            let mut revision = 0;
            if GetFileSecurityW(
                path.as_ptr(),
                DACL_SECURITY_INFORMATION,
                descriptor,
                len,
                &mut len,
            ) == 0
                || GetSecurityDescriptorControl(descriptor, &mut control, &mut revision) == 0
            {
                return Err(io::Error::last_os_error());
            }
            let flags = if control & SE_DACL_PROTECTED != 0 {
                PROTECTED_DACL_SECURITY_INFORMATION
            } else {
                UNPROTECTED_DACL_SECURITY_INFORMATION
            };
            if SetKernelObjectSecurity(
                file.as_raw_handle(),
                DACL_SECURITY_INFORMATION | flags,
                descriptor,
            ) == 0
            {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(())
    }
    pub(super) fn rename(dst: &Path, tmp: &Path, replace: bool) -> io::Result<()> {
        let flags = MOVEFILE_WRITE_THROUGH
            | if replace {
                MOVEFILE_REPLACE_EXISTING
            } else {
                0
            };
        if unsafe { MoveFileExW(wide(tmp).as_ptr(), wide(dst).as_ptr(), flags) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
#[cfg(not(windows))]
mod platform {
    use super::*;
    use std::os::unix::fs::OpenOptionsExt;
    pub(super) fn create(path: &Path) -> io::Result<fs::File> {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
    }
    pub(super) fn permissions(dst: &Path, file: &fs::File) -> io::Result<()> {
        file.set_permissions(dst.metadata()?.permissions())
    }
    pub(super) fn rename(dst: &Path, tmp: &Path, replace: bool) -> io::Result<()> {
        if replace {
            fs::rename(tmp, dst)
        } else {
            fs::hard_link(tmp, dst)?;
            fs::remove_file(tmp)
        }
    }
}
pub(super) fn recover(record: &super::Record, client: super::Client) -> io::Result<()> {
    let tmp = record.temp();
    let Some(text) = super::read(&tmp)? else {
        return Ok(());
    };
    if super::read(&record.path)?.is_some() {
        return cleanup(&tmp);
    }
    let src = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if (record.digest.is_none() && src.trim().is_empty())
        || record
            .digest
            .is_some_and(|digest| digest != super::digest(&text))
        || !client.parse(src).is_some_and(|v| v.is_object())
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    fs::File::options().write(true).open(&tmp)?.sync_all()?;
    platform::rename(&record.path, &tmp, false)
}

pub(super) fn cleanup(tmp: &Path) -> io::Result<()> {
    match tmp.symlink_metadata() {
        Ok(meta) if meta.is_file() => fs::remove_file(tmp),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(io::ErrorKind::InvalidInput.into()),
    }
}

pub(super) fn retry<T>(mut op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..32 {
        match op() {
            Err(e) if cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32)) => {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            result => return result,
        }
    }
    op()
}

pub(super) fn write(
    path: &Path,
    tmp: &Path,
    original: Option<&str>,
    out: &str,
    before: impl FnOnce(),
) -> io::Result<()> {
    fs::create_dir_all(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    let mut file = platform::create(tmp)?;
    let result = (|| {
        file.write_all(out.as_bytes())?;
        before();
        if original.is_some() {
            retry(|| platform::permissions(path, &file))?;
        }
        file.sync_all()?;
        drop(file);
        let Some(text) = original else {
            return platform::rename(path, tmp, false);
        };
        retry(|| {
            if super::read_once(path)?.as_deref() != Some(text) {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
            platform::rename(path, tmp, true)
        })
    })();
    if result.is_err() && matches!(path.try_exists(), Ok(true)) {
        let _ = cleanup(tmp);
    }
    result
}
