use super::scan::{Item, Kind};
use rustix::fs::{self, AtFlags, Dir, FileType, Mode, OFlags};
use std::ffi::OsStr;
use std::fs::File;
use std::io;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

pub fn encode(path: &Path) -> &[u8] {
    path.as_os_str().as_bytes()
}

pub fn decode(bytes: &[u8]) -> io::Result<std::path::PathBuf> {
    Ok(Path::new(OsStr::from_bytes(bytes)).to_owned())
}

const READ: OFlags = OFlags::RDONLY
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW);

#[cfg(target_os = "macos")]
pub fn root(path: &Path) -> io::Result<File> {
    Ok(fs::open(
        path,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::DIRECTORY | OFlags::NOFOLLOW_ANY,
        Mode::empty(),
    )?
    .into())
}

#[cfg(not(target_os = "macos"))]
pub fn root(path: &Path) -> io::Result<File> {
    let flags = READ | OFlags::DIRECTORY;
    let mut dir = fs::open("/", flags, Mode::empty())?;
    for name in path.iter().skip(1) {
        dir = fs::openat(dir, name, flags, Mode::empty())?;
    }
    Ok(dir.into())
}

fn kind(stat: &fs::Stat) -> Kind {
    #[cfg(target_os = "macos")]
    if stat.st_flags & 0x8000 != 0 {
        // UF_HIDDEN
        return Kind::Skip;
    }
    match FileType::from_raw_mode(stat.st_mode) {
        FileType::Directory => Kind::Directory,
        FileType::RegularFile => Kind::SoundCandidate,
        _ => Kind::Skip,
    }
}

pub fn entries(dir: &File) -> io::Result<impl Iterator<Item = Item> + '_> {
    Ok(Dir::read_from(dir)?.map(move |entry| {
        let entry = entry?;
        let name = OsStr::from_bytes(entry.file_name().to_bytes());
        let candidate = match entry.file_type() {
            FileType::Directory | FileType::Unknown => true,
            FileType::RegularFile => super::names::audio(name),
            _ => false,
        };
        let kind = if candidate && super::names::visible(name) {
            fs::statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map_or(Kind::Unreadable, |s| kind(&s))
        } else {
            Kind::Skip
        };
        Ok((name.to_owned(), kind))
    }))
}

pub fn child(parent: &File, name: &OsStr, directory: bool) -> io::Result<File> {
    let flags = if directory {
        OFlags::DIRECTORY
    } else {
        OFlags::NONBLOCK | OFlags::NOCTTY
    };
    let fd = fs::openat(parent, name, READ | flags, Mode::empty())?;
    match (directory, kind(&fs::fstat(&fd)?)) {
        (true, Kind::Directory) | (false, Kind::SoundCandidate) => Ok(fd.into()),
        _ => Err(io::ErrorKind::InvalidInput.into()),
    }
}
