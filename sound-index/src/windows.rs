use super::invalid;
use super::scan::{Item, Kind};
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
    FILE_DIRECTORY_FILE, FILE_NON_DIRECTORY_FILE, FILE_OPEN, FILE_OPEN_REPARSE_POINT,
    FILE_SYNCHRONOUS_IO_NONALERT, NtCreateFile,
};
use windows_sys::Win32::Foundation::{
    ERROR_NO_MORE_FILES, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE, RtlNtStatusToDosError,
    UNICODE_STRING,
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
    if !bytes.len().is_multiple_of(2) {
        return Err(invalid());
    }
    let units: Vec<_> = bytes
        .chunks_exact(2)
        .map(|p| u16::from_le_bytes([p[0], p[1]]))
        .collect();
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
    let mut units: Vec<_> = name.encode_wide().collect();
    let bytes = u16::try_from(units.len() * 2).map_err(|_| invalid())?;
    let name = UNICODE_STRING {
        Length: bytes,
        MaximumLength: bytes,
        Buffer: units.as_mut_ptr(),
    };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: parent.as_raw_handle(),
        ObjectName: &name,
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
            FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT | kind,
            ptr::null(),
            0,
        )
    };
    if status < 0 {
        // SAFETY: translates an NT status value without accessing any pointers.
        return Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ));
    }
    // SAFETY: success transferred a new owned handle to this caller.
    let file = unsafe { File::from_raw_handle(handle) };
    let attrs = file.metadata()?.file_attributes();
    if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (!trusted_root && attrs & FILE_ATTRIBUTE_HIDDEN != 0)
    {
        return Err(invalid());
    }
    Ok(file)
}

#[repr(align(8))]
struct Buffer([u8; 16 * 1024]);

pub fn entries(dir: &File) -> io::Result<impl Iterator<Item = Item> + '_> {
    let mut buf = Box::new(Buffer([0; 16 * 1024]));
    let mut offset = 0;
    let mut done = false;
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
                    FileIdBothDirectoryInfo,
                    buf.0.as_mut_ptr().cast(),
                    buf.0.len() as u32,
                )
            };
            if ok == 0 {
                done = true;
                let err = io::Error::last_os_error();
                return (err.raw_os_error() != Some(ERROR_NO_MORE_FILES as i32))
                    .then_some(Err(err));
            }
        }
        let result = parse(&buf.0[offset..], &mut offset);
        done = result.is_err();
        Some(result)
    }))
}

fn parse(bytes: &[u8], offset: &mut usize) -> Item {
    type Info = FILE_ID_BOTH_DIR_INFO;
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
    let kind = if attrs & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        Kind::Skip
    } else if attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
        Kind::Directory
    } else {
        Kind::SoundCandidate
    };
    Ok((name, kind))
}
