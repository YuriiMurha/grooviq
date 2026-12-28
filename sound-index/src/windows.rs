use super::scan::{Item, Kind};
use super::{OpenError, invalid};
use std::ffi::{OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io;
use std::mem::offset_of;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr;
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_NO_RECALL,
    FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT, FileFullDirectoryInformation,
    NtCreateFile, NtQueryDirectoryFile,
};
use windows_sys::Win32::Foundation::{
    ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE,
    RtlNtStatusToDosError, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

pub fn encode(path: &Path) -> Vec<u8> {
    path.as_os_str()
        .encode_wide()
        .flat_map(u16::to_le_bytes)
        .collect()
}

fn wide(bytes: &[u8]) -> io::Result<OsString> {
    let (pairs, rest) = bytes.as_chunks::<2>();
    if !rest.is_empty() {
        return Err(invalid());
    }
    let units: Vec<_> = pairs.iter().copied().map(u16::from_le_bytes).collect();
    Ok(OsString::from_wide(&units))
}

pub fn decode(bytes: &[u8]) -> io::Result<PathBuf> {
    wide(bytes).map(PathBuf::from)
}

pub fn root(path: &Path) -> io::Result<File> {
    let mut parts = path.components();
    let Some(Component::Prefix(prefix)) = parts.next() else {
        return Err(invalid());
    };
    if !matches!(
        prefix.kind(),
        Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::UNC(..) | Prefix::VerbatimUNC(..)
    ) || parts.next() != Some(Component::RootDir)
    {
        return Err(invalid());
    }
    let mut volume = prefix.as_os_str().to_owned();
    volume.push("\\");
    let mut dir = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(volume)?;
    for part in parts {
        let Component::Normal(name) = part else {
            return Err(invalid());
        };
        dir = relative(&dir, name, true, true)?;
    }
    Ok(dir)
}

pub fn child(parent: &File, name: &OsStr, directory: bool) -> io::Result<File> {
    relative(parent, name, directory, false)
}

// Win32 paths can be redirected by a junction between checking and opening.
// Use a single NT name relative to a live handle. Share delete as well as read/write.
fn relative(parent: &File, name: &OsStr, directory: bool, trusted_root: bool) -> io::Result<File> {
    let file = nt_open(parent, name, directory, trusted_root, false)?;
    let attrs = file.metadata()?.file_attributes();
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
        // SAFETY: the live file handle and the writable structure remain valid for this call.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileAttributeTagInfo,
                (&raw mut info).cast(),
                size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if redirects(attrs, info.ReparseTag) {
            return Err(invalid());
        }
    }
    if !trusted_root && attrs & FILE_ATTRIBUTE_HIDDEN != 0 {
        return Err(invalid());
    }
    Ok(file)
}

fn counted(units: &mut [u16]) -> io::Result<UNICODE_STRING> {
    let bytes = u16::try_from(std::mem::size_of_val(units)).map_err(|_| invalid())?;
    Ok(UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: units.as_mut_ptr(),
    })
}

fn nt_error(status: i32) -> io::Error {
    // SAFETY: translates a status value only.
    io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32)
}

fn nt_open(
    parent: &File,
    name: &OsStr,
    directory: bool,
    trusted_root: bool,
    filtered: bool,
) -> io::Result<File> {
    let mut units: Vec<_> = name.encode_wide().collect();
    let name = counted(&mut units)?;
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &name,
        // A data filter may supply bytes, but a swapped link must never
        // redirect the open, even before we can compare the handles.
        Attributes: OBJ_DONT_REPARSE
            | if trusted_root {
                OBJ_CASE_INSENSITIVE
            } else {
                0
            },
        ..Default::default()
    };
    let mut handle = ptr::null_mut();
    let kind = if directory {
        FILE_DIRECTORY_FILE
    } else {
        FILE_NON_DIRECTORY_FILE
    };
    // SAFETY: name, units, parent and the two out-parameters live through the synchronous call.
    let status = unsafe {
        NtCreateFile(
            &mut handle,
            FILE_GENERIC_READ,
            &attributes,
            &mut IO_STATUS_BLOCK::default(),
            ptr::null(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            FILE_OPEN,
            FILE_SYNCHRONOUS_IO_NONALERT
                | kind
                | if directory { 0 } else { FILE_OPEN_NO_RECALL }
                | if filtered { 0 } else { FILE_OPEN_REPARSE_POINT },
            ptr::null(),
            0,
        )
    };
    if status < 0 {
        return Err(nt_error(status));
    }
    // SAFETY: success transferred a new owned handle to this caller.
    Ok(unsafe { File::from_raw_handle(handle) })
}

// RECALL_ON_OPEN is reported only by directory enumeration. Query just this
// name on the fresh parent handle from Index::open, before touching file data.
pub(super) fn listed_attributes(parent: &File, name: &OsStr) -> io::Result<u32> {
    let mut units: Vec<_> = name.encode_wide().collect();
    let name = counted(&mut units)?;
    let mut buf = Buffer([0; 16 * 1024]);
    let mut result = IO_STATUS_BLOCK::default();
    // SAFETY: parent was opened for synchronous I/O. Both output buffers
    // and the counted name remain live for the duration of this call.
    let status = unsafe {
        NtQueryDirectoryFile(
            parent.as_raw_handle(),
            ptr::null_mut(),
            None,
            ptr::null(),
            &mut result,
            buf.0.as_mut_ptr().cast(),
            buf.0.len() as u32,
            FileFullDirectoryInformation,
            true,
            &name,
            true,
        )
    };
    if status < 0 {
        return Err(nt_error(status));
    }
    let at = offset_of!(FILE_FULL_DIR_INFO, FileAttributes);
    if result.Information < at + 4 {
        return Err(invalid());
    }
    Ok(u32::from_le_bytes(buf.0[at..at + 4].try_into().unwrap()))
}

fn identity(file: &File) -> io::Result<(u64, [u8; 16])> {
    let mut info = FILE_ID_INFO::default();
    // SAFETY: file and the correctly sized FileIdInfo output live through the call.
    let ok = unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&raw mut info).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((info.VolumeSerialNumber, info.FileId.Identifier))
}

fn check_local(attrs: u32) -> Result<(), OpenError> {
    if attrs
        & (FILE_ATTRIBUTE_OFFLINE
            | FILE_ATTRIBUTE_RECALL_ON_OPEN
            | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)
        != 0
    {
        return Err(OpenError::OnlineOnly);
    }
    Ok(())
}

pub fn sound(parent: &File, name: &OsStr) -> Result<File, OpenError> {
    check_local(listed_attributes(parent, name)?)?;
    let raw = child(parent, name, false)?;
    let attrs = raw.metadata()?.file_attributes();
    check_local(attrs)?;
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
        return Ok(raw);
    }
    // A non-surrogate filter (e.g. WOF compression) supplies the real bytes.
    // Keep the checked handle alive and never read the reopened stream until
    // its volume and file ID both match.
    reopen_filtered(parent, name, &raw)
}

pub(super) fn reopen_filtered(parent: &File, name: &OsStr, raw: &File) -> Result<File, OpenError> {
    let filtered = nt_open(parent, name, false, false, true)?;
    if identity(raw)? != identity(&filtered)? {
        return Err(invalid().into());
    }
    let attrs = filtered.metadata()?.file_attributes();
    if attrs & FILE_ATTRIBUTE_HIDDEN != 0 {
        return Err(invalid().into());
    }
    check_local(attrs)?;
    Ok(filtered)
}

// Unix walks mounted filesystems. Windows mount points, like junctions,
// are name surrogates and must be skipped. Cloud placeholders are not.
fn redirects(attrs: u32, tag: u32) -> bool {
    attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 && (tag == 0 || tag & 0x2000_0000 != 0)
}

#[repr(align(8))]
struct Buffer([u8; 16 * 1024]);

pub fn entries(dir: &File) -> io::Result<impl Iterator<Item = Item> + '_> {
    let mut buf = Box::new(Buffer([0; 16 * 1024]));
    let mut offset = 0;
    let mut done = false;
    let mut first = true;
    Ok(std::iter::from_fn(move || {
        if done {
            return None;
        }
        if offset == 0 {
            // SAFETY: the aligned writable buffer has the stated byte size. The
            // call is synchronous and the iterator borrows the directory.
            let ok = unsafe {
                GetFileInformationByHandleEx(
                    dir.as_raw_handle(),
                    FileFullDirectoryInfo,
                    buf.0.as_mut_ptr().cast(),
                    buf.0.len() as u32,
                )
            };
            if ok == 0 {
                done = true;
                let err = io::Error::last_os_error();
                let code = err.raw_os_error();
                // Empty FAT roots don't contain dot entries.
                if code == Some(ERROR_NO_MORE_FILES as i32)
                    || (first && code == Some(ERROR_FILE_NOT_FOUND as i32))
                {
                    return None;
                }
                return Some(Err(err));
            }
            first = false;
        }
        let result = parse(&buf.0[offset..], &mut offset);
        done = result.is_err();
        Some(result)
    }))
}

fn parse(bytes: &[u8], offset: &mut usize) -> Item {
    type Info = FILE_FULL_DIR_INFO;
    let field = |at: usize| -> io::Result<u32> {
        Ok(u32::from_le_bytes(
            bytes
                .get(at..at + 4)
                .ok_or_else(invalid)?
                .try_into()
                .unwrap(),
        ))
    };
    let next = field(offset_of!(Info, NextEntryOffset))? as usize;
    let attrs = field(offset_of!(Info, FileAttributes))?;
    let length = field(offset_of!(Info, FileNameLength))? as usize;
    let start = offset_of!(Info, FileName);
    let name = wide(bytes.get(start..start + length).ok_or_else(invalid)?)?;
    *offset = if next == 0 {
        0
    } else if next >= start + length && next < bytes.len() {
        *offset + next
    } else {
        return Err(invalid());
    };
    // For reparse points, EaSize holds the tag. Never open a file to
    // classify it while scanning, as that can hydrate an online-only file.
    let tag = field(offset_of!(Info, EaSize))?;
    let kind = if attrs & FILE_ATTRIBUTE_HIDDEN != 0 || redirects(attrs, tag) {
        Kind::Skip
    } else if attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
        Kind::Directory
    } else {
        Kind::SoundCandidate
    };
    Ok((name, kind))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unhandled_filter_never_returns_the_raw_stream() {
        use windows_sys::Win32::Foundation::{
            ERROR_CANT_ACCESS_FILE, ERROR_REPARSE_POINT_ENCOUNTERED,
        };
        use windows_sys::Win32::System::IO::DeviceIoControl;
        use windows_sys::core::GUID;

        const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00a4;
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let name = OsStr::new("unhandled.wav");
        let file = File::create_new(base.join(name)).unwrap();
        // A private, non-surrogate tag with one byte of data and no filter.
        let point = REPARSE_GUID_DATA_BUFFER {
            ReparseTag: 0x6731,
            ReparseDataLength: 1,
            ReparseGuid: GUID::from_u128(0x6da84f26_699e_4adf_8ea9_07237f6cbfe3),
            ..Default::default()
        };
        let length = offset_of!(REPARSE_GUID_DATA_BUFFER, GenericReparseBuffer) + 1;
        let mut returned = 0;
        // SAFETY: the synchronous call borrows the live fixture handle and
        // exactly the initialized header and one payload byte, excluding padding.
        let ok = unsafe {
            DeviceIoControl(
                file.as_raw_handle(),
                FSCTL_SET_REPARSE_POINT,
                (&raw const point).cast(),
                length as u32,
                ptr::null_mut(),
                0,
                &mut returned,
                ptr::null_mut(),
            )
        };
        assert_ne!(
            ok,
            0,
            "could not set fixture tag: {}",
            io::Error::last_os_error()
        );
        drop(file);
        let parent = root(&base).unwrap();
        let raw = child(&parent, name, false).unwrap();
        assert_ne!(
            raw.metadata().unwrap().file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT,
            0
        );
        let Err(OpenError::Io(error)) = sound(&parent, name) else {
            panic!("a missing filter must not expose raw data");
        };
        assert!(
            matches!(
                error.raw_os_error().map(|n| n as u32),
                Some(ERROR_CANT_ACCESS_FILE | ERROR_REPARSE_POINT_ENCOUNTERED)
            ),
            "{error:?}"
        );
    }

    #[test]
    fn filtered_reopen_stops_at_a_swapped_file_symlink() {
        use windows_sys::Win32::Foundation::ERROR_REPARSE_POINT_ENCOUNTERED;

        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let parent = root(&base).unwrap();
        let name = OsStr::new("one.wav");
        std::fs::write(base.join(name), b"first").unwrap();
        let raw = child(&parent, name, false).unwrap();
        std::fs::rename(base.join(name), base.join("moved.wav")).unwrap();
        std::os::windows::fs::symlink_file("absent.wav", base.join(name)).unwrap();
        // Following the link would instead report that its target is absent.
        let Err(OpenError::Io(error)) = reopen_filtered(&parent, name, &raw) else {
            panic!("expected a refused reparse point");
        };
        assert_eq!(
            error.raw_os_error(),
            Some(ERROR_REPARSE_POINT_ENCOUNTERED as i32)
        );
    }

    #[test]
    fn filtered_reopen_rejects_replacement_under_the_same_name() {
        let temp = tempfile::tempdir().unwrap();
        let base = temp.path().canonicalize().unwrap();
        let name = OsStr::new("one.wav");
        let parent = root(&base).unwrap();
        std::fs::write(base.join(name), b"first").unwrap();
        let raw = child(&parent, name, false).unwrap();
        assert!(reopen_filtered(&parent, name, &raw).is_ok());
        std::fs::rename(base.join(name), base.join("moved.wav")).unwrap();
        std::fs::write(base.join(name), b"second").unwrap();
        assert!(reopen_filtered(&parent, name, &raw).is_err());
    }

    #[test]
    fn every_recall_flag_refuses_a_data_open() {
        for flag in [
            FILE_ATTRIBUTE_RECALL_ON_OPEN,
            FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
            FILE_ATTRIBUTE_OFFLINE,
        ] {
            assert!(matches!(
                check_local(FILE_ATTRIBUTE_ARCHIVE | flag),
                Err(OpenError::OnlineOnly)
            ));
        }
        assert!(check_local(FILE_ATTRIBUTE_REPARSE_POINT).is_ok());
    }

    #[test]
    fn list_cloud_placeholders_but_never_junctions_or_links() {
        type Info = FILE_FULL_DIR_INFO;
        let mut buf = [0; size_of::<Info>()];
        let mut set = |pos: usize, n: u32| buf[pos..pos + 4].copy_from_slice(&n.to_le_bytes());
        set(
            offset_of!(Info, FileAttributes),
            FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_OFFLINE,
        );
        set(offset_of!(Info, FileNameLength), 2);
        buf[offset_of!(Info, FileName)] = b'x';
        for tag in [0x9000_001a_u32, 0xA000_0003, 0xA000_000C] {
            let at = offset_of!(Info, EaSize);
            buf[at..at + 4].copy_from_slice(&tag.to_le_bytes());
            let (_, kind) = parse(&buf, &mut 0).unwrap();
            assert_eq!(matches!(kind, Kind::SoundCandidate), tag == 0x9000_001a);
        }
    }
}
