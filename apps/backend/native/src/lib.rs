#[macro_use]
extern crate napi_derive;

#[napi]
pub fn levenshtein_distance(a: String, b: String) -> u32 {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let (n, m) = (a.len(), b.len());
    if n == 0 { return m as u32; }
    if m == 0 { return n as u32; }
    let mut prev: Vec<u32> = (0..=m as u32).collect();
    let mut curr: Vec<u32> = vec![0; m + 1];
    for i in 1..=n {
        curr[0] = i as u32;
        for j in 1..=m {
            let cost = if a[i - 1] == b[j - 1] { 0 } else { 1 };
            curr[j] = (prev[j] + 1).min(curr[j - 1] + 1).min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[m]
}

#[cfg(windows)]
mod windows;

#[cfg(not(windows))]
mod posix {
use napi::{Error, Result, Status};
use std::ffi::{c_char, CStr, CString};

#[cfg(target_os = "macos")]
#[napi]
pub fn mcp_keychain_put(service: String, account: String, secret: napi::bindgen_prelude::Buffer) -> Result<()> {
    let service = c_string(service)?;
    let account = c_string(account)?;
    let status = unsafe { corptie_mcp_keychain_put(service.as_ptr(), account.as_ptr(), secret.as_ptr(), secret.len()) };
    if status == 0 { Ok(()) } else { Err(keychain_error(status)) }
}

#[cfg(target_os = "macos")]
#[napi]
pub fn mcp_keychain_get(service: String, account: String) -> Result<Option<napi::bindgen_prelude::Buffer>> {
    let service = c_string(service)?;
    let account = c_string(account)?;
    let mut pointer: *mut u8 = std::ptr::null_mut();
    let mut length = 0_usize;
    let status = unsafe { corptie_mcp_keychain_get(service.as_ptr(), account.as_ptr(), &mut pointer, &mut length) };
    if status == -25300 { return Ok(None); } // errSecItemNotFound
    if status != 0 { return Err(keychain_error(status)); }
    let bytes = unsafe { std::slice::from_raw_parts(pointer, length).to_vec() };
    unsafe { corptie_mcp_keychain_free(pointer, length) };
    Ok(Some(bytes.into()))
}

#[cfg(target_os = "macos")]
#[napi]
pub fn mcp_keychain_delete(service: String, account: String) -> Result<()> {
    let service = c_string(service)?;
    let account = c_string(account)?;
    let status = unsafe { corptie_mcp_keychain_delete(service.as_ptr(), account.as_ptr()) };
    if status == 0 { Ok(()) } else { Err(keychain_error(status)) }
}

#[cfg(target_os = "macos")]
fn keychain_error(status: i32) -> Error {
    Error::new(Status::GenericFailure, format!("MCP_KEYCHAIN_UNAVAILABLE: Keychain operation failed ({status})."))
}

#[repr(C)]
struct NativeSafeTreeResult {
    root_device: u64,
    root_inode: u64,
    target_device: u64,
    target_inode: u64,
    files: u64,
    bytes: u64,
    error_code: [c_char; 64],
    error_message: [c_char; 256],
}

#[repr(C)]
struct NativeLocalStateResult {
    root_device: u64, root_inode: u64, directory_device: u64, directory_inode: u64,
    ignore_device: u64, ignore_inode: u64,
    exists: i32, ignore_exists: i32, created_directory: i32, created_ignore: i32, retained: i32,
    ignore_text: [c_char; 65537], error_code: [c_char; 64], error_message: [c_char; 256],
}

impl Default for NativeLocalStateResult {
    fn default() -> Self { unsafe { std::mem::zeroed() } }
}

#[napi(object)]
pub struct LocalStateDirectory {
    pub root_device: String, pub root_inode: String, pub directory_device: String, pub directory_inode: String,
    pub ignore_device: String, pub ignore_inode: String,
    pub exists: bool, pub ignore_exists: bool, pub created_directory: bool, pub created_ignore: bool, pub retained: bool,
    pub ignore_text: String, pub error_code: String,
}

fn local_state_result(value: &NativeLocalStateResult) -> LocalStateDirectory {
    LocalStateDirectory {
        root_device:value.root_device.to_string(), root_inode:value.root_inode.to_string(),
        directory_device:value.directory_device.to_string(), directory_inode:value.directory_inode.to_string(),
        ignore_device:value.ignore_device.to_string(), ignore_inode:value.ignore_inode.to_string(),
        exists:value.exists!=0, ignore_exists:value.ignore_exists!=0, created_directory:value.created_directory!=0,
        created_ignore:value.created_ignore!=0, retained:value.retained!=0,
        ignore_text:unsafe { CStr::from_ptr(value.ignore_text.as_ptr()) }.to_string_lossy().into_owned(),
        error_code:unsafe { CStr::from_ptr(value.error_code.as_ptr()) }.to_string_lossy().into_owned(),
    }
}

fn parse_u64(value: String) -> Result<u64> { parse_identity(&value, "local-state identity") }

fn local_state_native(receipt:LocalStateDirectory) -> Result<NativeLocalStateResult> {
    let mut value=NativeLocalStateResult::default();
    value.root_device=parse_u64(receipt.root_device)?; value.root_inode=parse_u64(receipt.root_inode)?;
    value.directory_device=parse_u64(receipt.directory_device)?; value.directory_inode=parse_u64(receipt.directory_inode)?;
    value.ignore_device=parse_u64(receipt.ignore_device)?; value.ignore_inode=parse_u64(receipt.ignore_inode)?;
    value.created_directory=if receipt.created_directory {1} else {0}; value.created_ignore=if receipt.created_ignore {1} else {0};
    let text=receipt.ignore_text.as_bytes();
    if text.len()>65536 || text.contains(&0) { return Err(Error::new(Status::InvalidArg,"Invalid ignore rules")); }
    for (index,byte) in text.iter().enumerate() { value.ignore_text[index]=*byte as c_char; }
    Ok(value)
}

#[napi]
pub fn local_state_directory(root_path:String, create:bool, expected_device:Option<String>, expected_inode:Option<String>,
    expected_directory_device:Option<String>, expected_directory_inode:Option<String>,
    adopt_ignored_existing:Option<bool>) -> Result<LocalStateDirectory> {
    let root=c_string(root_path)?;
    let mut value=NativeLocalStateResult::default();
    unsafe { corptie_local_state(root.as_ptr(), if create { if adopt_ignored_existing.unwrap_or(false) {3} else {1} } else {0},
        parse_u64(expected_device.unwrap_or("0".into()))?, parse_u64(expected_inode.unwrap_or("0".into()))?,
        parse_u64(expected_directory_device.unwrap_or("0".into()))?, parse_u64(expected_directory_inode.unwrap_or("0".into()))?, &mut value); }
    Ok(local_state_result(&value))
}

#[napi]
pub fn rollback_local_state_directory(root_path:String, receipt:LocalStateDirectory) -> Result<LocalStateDirectory> {
    let root=c_string(root_path)?;
    let mut value=local_state_native(receipt)?;
    unsafe { corptie_local_state_rollback(root.as_ptr(), &mut value); }
    Ok(local_state_result(&value))
}

#[napi]
pub fn write_local_state_file(root_path:String, relative_path:String, content:napi::bindgen_prelude::Buffer,
    receipt:LocalStateDirectory) -> Result<SafeTreeInspection> {
    let root=c_string(root_path)?; let relative=c_string(relative_path)?;
    let mut local=local_state_native(receipt)?;
    let mut out=NativeSafeTreeResult::default();
    let status=unsafe { corptie_write_local_file(root.as_ptr(),relative.as_ptr(),content.as_ptr(),content.len(),&mut local,&mut out) };
    convert_result(status,out,"bound openat(O_NOFOLLOW)+fsync+linkat(no-replace)")
}

#[napi]
pub fn begin_local_state_file(root_path:String, relative_path:String, temporary:String,
    receipt:LocalStateDirectory) -> Result<LocalFileWrite> {
    let root=c_string(root_path)?; let relative=c_string(relative_path)?; let name=c_string(temporary)?;
    let mut local=local_state_native(receipt)?;
    let mut out=NativeSafeTreeResult::default();
    let mut parent=-1;
    let fd=unsafe { corptie_begin_local_file(root.as_ptr(),relative.as_ptr(),name.as_ptr(),&mut local,&mut parent,&mut out) };
    if fd < 0 { convert_result(-1,out,"bound openat(O_EXCL)")?; }
    Ok(LocalFileWrite { parent, fd })
}

#[napi(object)]
pub struct LocalFileWrite {
    pub parent:i32,
    pub fd:i32,
}

#[napi]
pub fn finish_local_state_file(root_path:String, relative_path:String, temporary:String,
    receipt:LocalStateDirectory, file:LocalFileWrite, publish:bool) -> Result<()> {
    let root=c_string(root_path)?; let relative=c_string(relative_path)?; let name=c_string(temporary)?;
    let mut local=local_state_native(receipt)?;
    let mut out=NativeSafeTreeResult::default();
    let status=unsafe { corptie_finish_local_file(root.as_ptr(),relative.as_ptr(),name.as_ptr(),
        &mut local,file.parent,file.fd,publish as i32,&mut out) };
    convert_result(status,out,"bound linkat(no-replace)")?;
    Ok(())
}

#[napi]
pub fn open_local_state_file(root_path:String, relative_path:String, receipt:LocalStateDirectory) -> Result<i32> {
    let root=c_string(root_path)?; let relative=c_string(relative_path)?;
    let mut local=local_state_native(receipt)?;
    let mut out=NativeSafeTreeResult::default();
    let fd=unsafe { corptie_open_local_file(root.as_ptr(),relative.as_ptr(),&mut local,&mut out) };
    if fd < 0 { convert_result(-1,out,"bound openat(O_NOFOLLOW)")?; }
    Ok(fd)
}

impl Default for NativeSafeTreeResult {
    fn default() -> Self {
        Self {
            root_device: 0, root_inode: 0, target_device: 0, target_inode: 0,
            files: 0, bytes: 0, error_code: [0; 64], error_message: [0; 256],
        }
    }
}

unsafe extern "C" {
    fn corptie_open_local_file(root:*const c_char, relative:*const c_char,
        receipt:*mut NativeLocalStateResult, out:*mut NativeSafeTreeResult) -> i32;
    fn corptie_local_state(root:*const c_char, create:i32, expected_device:u64, expected_inode:u64,
        expected_directory_device:u64, expected_directory_inode:u64, out:*mut NativeLocalStateResult) -> i32;
    fn corptie_local_state_rollback(root:*const c_char, receipt:*mut NativeLocalStateResult) -> i32;
    fn corptie_write_local_file(root:*const c_char, relative:*const c_char, bytes:*const u8, length:usize,
        receipt:*mut NativeLocalStateResult, out:*mut NativeSafeTreeResult) -> i32;
    fn corptie_begin_local_file(root:*const c_char, relative:*const c_char, temporary:*const c_char,
        receipt:*mut NativeLocalStateResult, parent:*mut i32, out:*mut NativeSafeTreeResult) -> i32;
    fn corptie_finish_local_file(root:*const c_char, relative:*const c_char, temporary:*const c_char,
        receipt:*mut NativeLocalStateResult, parent:i32, fd:i32, publish:i32, out:*mut NativeSafeTreeResult) -> i32;
    #[cfg(target_os = "macos")]
    fn corptie_mcp_keychain_put(service: *const c_char, account: *const c_char, bytes: *const u8, length: usize) -> i32;
    #[cfg(target_os = "macos")]
    fn corptie_mcp_keychain_get(service: *const c_char, account: *const c_char, bytes: *mut *mut u8, length: *mut usize) -> i32;
    #[cfg(target_os = "macos")]
    fn corptie_mcp_keychain_delete(service: *const c_char, account: *const c_char) -> i32;
    #[cfg(target_os = "macos")]
    fn corptie_mcp_keychain_free(bytes: *mut u8, length: usize);
    fn corptie_write_new_file(root: *const c_char, relative: *const c_char, bytes: *const u8, length: usize, out: *mut NativeSafeTreeResult) -> i32;
    fn corptie_inspect_tree(root: *const c_char, relative: *const c_char, out: *mut NativeSafeTreeResult) -> i32;
    fn corptie_remove_tree(
        root: *const c_char,
        source_relative: *const c_char,
        trash_relative: *const c_char,
        expected_root_device: u64,
        expected_root_inode: u64,
        expected_target_device: u64,
        expected_target_inode: u64,
        out: *mut NativeSafeTreeResult,
    ) -> i32;
    fn corptie_delete_tree(
        root: *const c_char,
        relative: *const c_char,
        expected_root_device: u64,
        expected_root_inode: u64,
        expected_target_device: u64,
        expected_target_inode: u64,
        out: *mut NativeSafeTreeResult,
    ) -> i32;
    fn corptie_source_journal_start(root: *const c_char, handle: *mut u64, out: *mut NativeSourceJournalResult) -> i32;
    fn corptie_source_journal_reset(handle: u64, paths: *const *const c_char, count: usize, out: *mut NativeSourceJournalResult) -> i32;
    fn corptie_source_journal_barrier(handle: u64, out: *mut NativeSourceJournalResult) -> i32;
    fn corptie_source_journal_stop(handle: u64) -> i32;
}

#[repr(C)]
struct NativeSourceJournalResult {
    epoch: u64,
    event_id: u64,
    trusted: i32,
    error_code: [c_char; 64],
}

impl Default for NativeSourceJournalResult {
    fn default() -> Self { Self { epoch: 0, event_id: 0, trusted: 0, error_code: [0; 64] } }
}

#[napi(object)]
pub struct SourceJournalStart {
    pub handle: String,
    pub epoch: String,
    pub trusted: bool,
}

#[napi(object)]
pub struct SourceJournalBarrier {
    pub epoch: String,
    pub event_id: String,
    pub trusted: bool,
    pub error_code: Option<String>,
}

#[napi]
pub fn source_journal_start(root_path: String) -> Result<SourceJournalStart> {
    let root = c_string(root_path)?;
    let mut handle = 0_u64;
    let mut result = NativeSourceJournalResult::default();
    let status = unsafe { corptie_source_journal_start(root.as_ptr(), &mut handle, &mut result) };
    if status != 0 { return Err(source_journal_error(&result)); }
    Ok(SourceJournalStart { handle: handle.to_string(), epoch: result.epoch.to_string(), trusted: result.trusted != 0 })
}

#[napi]
pub fn source_journal_barrier(handle: String) -> Result<SourceJournalBarrier> {
    let handle = parse_identity(&handle, "source journal handle")?;
    let mut result = NativeSourceJournalResult::default();
    let status = unsafe { corptie_source_journal_barrier(handle, &mut result) };
    if status != 0 { return Err(source_journal_error(&result)); }
    let code = unsafe { CStr::from_ptr(result.error_code.as_ptr()) }.to_string_lossy().into_owned();
    Ok(SourceJournalBarrier {
        epoch: result.epoch.to_string(), event_id: result.event_id.to_string(), trusted: result.trusted != 0,
        error_code: if code.is_empty() { None } else { Some(code) },
    })
}

#[napi]
pub fn source_journal_reset(handle: String, paths: Vec<String>) -> Result<SourceJournalBarrier> {
    let handle = parse_identity(&handle, "source journal handle")?;
    let values: Result<Vec<CString>> = paths.into_iter().map(c_string).collect();
    let values = values?;
    let pointers: Vec<*const c_char> = values.iter().map(|value| value.as_ptr()).collect();
    let mut result = NativeSourceJournalResult::default();
    let status = unsafe { corptie_source_journal_reset(handle, pointers.as_ptr(), pointers.len(), &mut result) };
    if status != 0 { return Err(source_journal_error(&result)); }
    let code = unsafe { CStr::from_ptr(result.error_code.as_ptr()) }.to_string_lossy().into_owned();
    Ok(SourceJournalBarrier {
        epoch: result.epoch.to_string(), event_id: result.event_id.to_string(), trusted: result.trusted != 0,
        error_code: if code.is_empty() { None } else { Some(code) },
    })
}

#[napi]
pub fn source_journal_stop(handle: String) -> Result<()> {
    let handle = parse_identity(&handle, "source journal handle")?;
    if unsafe { corptie_source_journal_stop(handle) } != 0 {
        return Err(Error::new(Status::InvalidArg, "SOURCE_JOURNAL_HANDLE_INVALID: Unknown source journal handle.".to_string()));
    }
    Ok(())
}

fn source_journal_error(result: &NativeSourceJournalResult) -> Error {
    let code = unsafe { CStr::from_ptr(result.error_code.as_ptr()) }.to_string_lossy();
    Error::new(Status::GenericFailure, format!("{code}: Source journal operation failed."))
}

#[napi(object)]
pub struct SafeTreeInspection {
    pub root_device_id: String,
    pub root_inode: String,
    pub target_device_id: String,
    pub target_inode: String,
    pub files: i64,
    pub bytes: i64,
    pub proof_mechanism: String,
}

#[napi]
pub fn inspect_tree_openat(root_path: String, relative_path: String) -> Result<SafeTreeInspection> {
    let root = c_string(root_path)?;
    let relative = c_string(relative_path)?;
    let mut result = NativeSafeTreeResult::default();
    let status = unsafe { corptie_inspect_tree(root.as_ptr(), relative.as_ptr(), &mut result) };
    convert_result(status, result, "openat(O_DIRECTORY|O_NOFOLLOW)+fstatat(AT_SYMLINK_NOFOLLOW)")
}

#[napi]
pub fn write_new_file_openat(root_path: String, relative_path: String, content: napi::bindgen_prelude::Buffer) -> Result<SafeTreeInspection> {
    let root = c_string(root_path)?;
    let relative = c_string(relative_path)?;
    let mut result = NativeSafeTreeResult::default();
    let status = unsafe { corptie_write_new_file(root.as_ptr(), relative.as_ptr(), content.as_ptr(), content.len(), &mut result) };
    convert_result(status, result, "openat(O_NOFOLLOW)+fsync+linkat(no-replace)")
}

#[napi]
pub fn safe_remove_tree_openat(
    root_path: String,
    source_relative_path: String,
    trash_relative_path: String,
    expected_root_device_id: String,
    expected_root_inode: String,
    expected_target_device_id: String,
    expected_target_inode: String,
) -> Result<SafeTreeInspection> {
    let root = c_string(root_path)?;
    let source = c_string(source_relative_path)?;
    let trash = c_string(trash_relative_path)?;
    let root_device = parse_identity(&expected_root_device_id, "root device")?;
    let root_inode = parse_identity(&expected_root_inode, "root inode")?;
    let target_device = parse_identity(&expected_target_device_id, "target device")?;
    let target_inode = parse_identity(&expected_target_inode, "target inode")?;
    let mut result = NativeSafeTreeResult::default();
    let status = unsafe {
        corptie_remove_tree(root.as_ptr(), source.as_ptr(), trash.as_ptr(), root_device, root_inode, target_device, target_inode, &mut result)
    };
    convert_result(status, result, "renameatx_np(RENAME_EXCL)+openat(O_NOFOLLOW)+unlinkat")
}

#[napi]
pub fn safe_delete_tree_openat(
    root_path: String,
    relative_path: String,
    expected_root_device_id: String,
    expected_root_inode: String,
    expected_target_device_id: String,
    expected_target_inode: String,
) -> Result<SafeTreeInspection> {
    let root = c_string(root_path)?;
    let relative = c_string(relative_path)?;
    let root_device = parse_identity(&expected_root_device_id, "root device")?;
    let root_inode = parse_identity(&expected_root_inode, "root inode")?;
    let target_device = parse_identity(&expected_target_device_id, "target device")?;
    let target_inode = parse_identity(&expected_target_inode, "target inode")?;
    let mut result = NativeSafeTreeResult::default();
    let status = unsafe {
        corptie_delete_tree(root.as_ptr(), relative.as_ptr(), root_device, root_inode, target_device, target_inode, &mut result)
    };
    convert_result(status, result, "openat(O_NOFOLLOW)+fstatat(AT_SYMLINK_NOFOLLOW)+unlinkat")
}

fn c_string(value: String) -> Result<CString> {
    CString::new(value).map_err(|_| Error::new(Status::InvalidArg, "RUN_PATH_INVALID: Path contains NUL.".to_string()))
}

fn parse_identity(value: &str, label: &str) -> Result<u64> {
    value.parse::<u64>().map_err(|_| Error::new(Status::InvalidArg, format!("RUN_IDENTITY_INVALID: {label} is invalid.")))
}

fn convert_result(status: i32, result: NativeSafeTreeResult, mechanism: &str) -> Result<SafeTreeInspection> {
    if status != 0 {
        let code = unsafe { CStr::from_ptr(result.error_code.as_ptr()) }.to_string_lossy();
        let message = unsafe { CStr::from_ptr(result.error_message.as_ptr()) }.to_string_lossy();
        return Err(Error::new(Status::GenericFailure, format!("{code}: {message}")));
    }
    Ok(SafeTreeInspection {
        root_device_id: result.root_device.to_string(),
        root_inode: result.root_inode.to_string(),
        target_device_id: result.target_device.to_string(),
        target_inode: result.target_inode.to_string(),
        files: i64::try_from(result.files).map_err(|_| Error::new(Status::GenericFailure, "RUN_TREE_OVERFLOW: file count".to_string()))?,
        bytes: i64::try_from(result.bytes).map_err(|_| Error::new(Status::GenericFailure, "RUN_TREE_OVERFLOW: byte count".to_string()))?,
        proof_mechanism: mechanism.to_string(),
    })
}
}
