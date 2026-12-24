use napi::{Error, Result};
use std::{
    fs::{File, OpenOptions},
    io::{self, Write},
    os::windows::{fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle},
    path::Path,
};

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
const FILE_READ_ATTRIBUTES: u32 = 0x80;
const GENERIC_WRITE: u32 = 0x40000000;
const FILE_SHARE_READ: u32 = 1;
const DELETE: u32 = 0x10000;
const FILE_RENAME_INFO: i32 = 3;
const FILE_DISPOSITION_INFO: i32 = 4;

#[link(name = "kernel32")]
extern "system" {
    fn SetFileInformationByHandle(handle: *mut std::ffi::c_void, class: i32,
        info: *const std::ffi::c_void, size: u32) -> i32;
}

fn remove(file: &File) -> io::Result<()> {
    let delete: i32 = 1;
    let ok = unsafe { SetFileInformationByHandle(file.as_raw_handle(), FILE_DISPOSITION_INFO,
        (&delete as *const i32).cast(), 4) };
    if ok == 0 { return Err(io::Error::last_os_error()); }
    Ok(())
}

// Hold each ancestor without FILE_SHARE_DELETE while checking identities
// and opening its child. Never follow a junction, symlink or other reparse tag.
#[napi]
pub struct WindowsPathGuard {
    file: Option<File>,
}

#[napi]
impl WindowsPathGuard {
    #[napi(constructor)]
    pub fn new(path: String, directory: bool, removable: bool) -> Result<Self> {
        let file = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES | if removable { DELETE } else { 0 })
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?;
        let info = file.metadata()?;
        if info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || info.is_dir() != directory {
            return Err(Error::from_reason("LOCAL_STATE_PATH_UNSAFE: unexpected path type"));
        }
        Ok(Self { file: Some(file) })
    }

    #[napi]
    pub fn move_to(&self, destination: String) -> Result<()> {
        let file = self.file.as_ref().ok_or_else(|| Error::from_reason("Closed Windows guard"))?;
        rename_exclusive(file, &destination)?;
        Ok(())
    }

    #[napi]
    pub fn remove(&mut self) -> Result<()> {
        if let Some(file) = self.file.take() { remove(&file)?; }
        Ok(())
    }

    #[napi]
    pub fn close(&mut self) { self.file.take(); }
}

// FILE_RENAME_INFO with ReplaceIfExists = FALSE and an absolute UTF-16 destination.
#[repr(C)]
struct RenameInfo {
    flags: u32,
    root: usize,
    length: u32,
    name: [u16; 4097],
}

// Never overwrite an existing destination. Both parents are pinned by the caller.
fn rename_exclusive(file: &File, destination: &str) -> io::Result<()> {
    if !Path::new(destination).is_absolute() || destination.contains('\0')
        || destination.encode_utf16().count() > 4096 {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let mut rename = RenameInfo { flags: 0, root: 0, length: 0, name: [0; 4097] };
    for (slot, unit) in rename.name.iter_mut().zip(destination.encode_utf16()) {
        *slot = unit;
        rename.length += 2;
    }
    let ok = unsafe { SetFileInformationByHandle(file.as_raw_handle(), FILE_RENAME_INFO,
        (&rename as *const RenameInfo).cast(), std::mem::size_of::<RenameInfo>() as u32) };
    if ok == 0 { return Err(io::Error::last_os_error()); }
    Ok(())
}

#[napi]
pub fn windows_publish_file(temporary: String, destination: String,
    content: napi::bindgen_prelude::Buffer) -> Result<()> {
    let target = Path::new(&destination);
    if target.parent() != Path::new(&temporary).parent() {
        return Err(Error::from_reason("ARTIFACT_PATH_INVALID: invalid destination"));
    }
    let mut file = OpenOptions::new().write(true).create_new(true)
        .access_mode(GENERIC_WRITE | DELETE).share_mode(0).open(temporary)?;
    let result = file.write_all(&content).and_then(|_| file.sync_all()).and_then(|_| {
        rename_exclusive(&file, &destination)
    });
    if let Err(e) = result {
        remove(&file)?;
        let code = if e.kind() == io::ErrorKind::AlreadyExists { "ARTIFACT_DESTINATION_EXISTS" }
            else { "ARTIFACT_WRITE_FAILED" };
        return Err(Error::from_reason(format!("{code}: {e}")));
    }
    Ok(())
}

// A PID can be reused. Observe the kernel creation timestamp, without
// starting a command or enumerating all processes for each scheduler tick.
#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut std::ffi::c_void;
    fn GetProcessTimes(handle: *mut std::ffi::c_void, creation: *mut u64, exit: *mut u64,
        kernel: *mut u64, user: *mut u64) -> i32;
    fn QueryFullProcessImageNameW(handle: *mut std::ffi::c_void, flags: u32,
        path: *mut u16, size: *mut u32) -> i32;
    fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
}

#[napi(object)]
pub struct WindowsProcess {
    pub started_at: f64,
    pub executable: Option<String>,
}

#[napi]
pub fn windows_process(pid: u32, include_path: bool) -> Result<Option<WindowsProcess>> {
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        let e = io::Error::last_os_error();
        if e.raw_os_error() == Some(87) { return Ok(None); }
        return Err(e.into());
    }
    let (mut created, mut exited, mut kernel, mut user) = (0, 0, 0, 0);
    let ok = unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    let mut error = if ok == 0 { Some(io::Error::last_os_error()) } else { None };
    let mut executable = None;
    if include_path && error.is_none() && exited == 0 {
        let mut path = vec![0u16; 32768];
        let mut length = path.len() as u32;
        if unsafe { QueryFullProcessImageNameW(handle, 0, path.as_mut_ptr(), &mut length) } == 0 {
            error = Some(io::Error::last_os_error());
        } else {
            executable = String::from_utf16(&path[..length as usize]).ok();
            if executable.is_none() { error = Some(io::Error::from(io::ErrorKind::InvalidData)); }
        }
    }
    unsafe { CloseHandle(handle); }
    if let Some(e) = error { return Err(e.into()); }
    if exited != 0 { return Ok(None); }
    Ok(Some(WindowsProcess {
        started_at: (created / 10_000) as f64 - 11_644_473_600_000.0, executable,
    }))
}
