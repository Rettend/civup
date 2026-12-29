//! Handle-relative, no-follow source reads. A confirmed directory is pinned once;
//! changing its pathname to a junction cannot redirect subsequent reads.
use crate::{Error, Result};
use cap_fs_ext::{FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use std::ffi::OsString;
use std::fs::File;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

pub(crate) type Directory = Arc<Dir>;
pub(crate) fn directory(path: &Path) -> Result<Directory> {
    Ok(Arc::new(Dir::open_ambient_dir(
        path,
        cap_std::ambient_authority(),
    )?))
}
#[derive(Clone)]
pub(crate) struct Source {
    pub directory: Directory,
    pub name: OsString,
    pub path: PathBuf,
}
impl Source {
    pub fn open(&self) -> Result<File> {
        self.open_inner(false)
    }
    pub(crate) fn open_export_read(&self) -> Result<File> {
        self.open_inner(true)
    }
    fn open_inner(&self, protect_export: bool) -> Result<File> {
        let mut components = Path::new(&self.name).components();
        if !matches!(components.next(), Some(Component::Normal(_))) || components.next().is_some() {
            return Err(Error::InvalidConfiguration);
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(windows)]
        {
            use cap_std::fs::OpenOptionsExt;
            // Permit retention unlink while denying concurrent writers.
            if protect_export {
                options.share_mode(1 | 4);
            }
        }
        #[cfg(not(windows))]
        let _ = protect_export;
        let file = self.directory.open_with(&self.name, &options)?.into_std();
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(Error::SourceRejected);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                return Err(Error::SourceRejected);
            }
        }
        Ok(file)
    }
}

pub(crate) fn identity(file: &File) -> Result<String> {
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::os::windows::io::AsRawHandle;
        #[repr(C)]
        #[derive(Default)]
        struct Information {
            attributes: u32,
            creation: [u32; 2],
            access: [u32; 2],
            write: [u32; 2],
            volume: u32,
            size_high: u32,
            size_low: u32,
            links: u32,
            index_high: u32,
            index_low: u32,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetFileInformationByHandle(handle: *mut c_void, info: *mut Information) -> i32;
        }
        let mut info = Information::default();
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(format!(
            "{}:{}:{}",
            info.volume, info.index_high, info.index_low
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let m = file.metadata()?;
        Ok(format!("{}:{}", m.dev(), m.ino()))
    }
    #[cfg(not(any(windows, unix)))]
    {
        Err(Error::SourceRejected)
    }
}
