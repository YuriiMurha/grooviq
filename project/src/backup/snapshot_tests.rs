use super::*;
use crate::{
    Project, SampleFiles,
    file::{Disk, RealDisk},
    session::Session,
};
use std::process::Command;

thread_local! {
    pub(super) static COPIED: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

#[test]
fn independent_backup_and_reuse_count_only_copied_payload() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("song.grooviq");
    let backups = dir.path().join("backups");
    let data = vec![42u8; 123457];
    fs::write(&path, &data).unwrap();
    COPIED.set(0);
    let b = backup_before_save(&path, &backups, 1).unwrap().unwrap();
    let copied = COPIED.replace(0);
    #[cfg(target_os = "macos")]
    assert_eq!(copied, 0, "expected an APFS clone");
    #[cfg(not(target_os = "macos"))]
    assert_eq!(copied, data.len() as u64);
    assert!(backup_before_save(&path, &backups, 1).unwrap().is_none());
    assert_eq!(COPIED.get(), 0);
    fs::write(&path, b"later").unwrap();
    assert_eq!(fs::read(&b).unwrap(), data);
    fs::remove_file(&b).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"later");
}

#[cfg(target_os = "macos")]
#[test]
fn protected_sources_use_a_writable_prunable_copy() {
    use std::os::unix::fs::PermissionsExt;
    for kind in ["locked", "read-only"] {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("song.grooviq");
        let backups = dir.path().join("backups");
        let data = b"keep this revision";
        fs::write(&path, data).unwrap();
        let change = |tool: &str, args: &[&str]| {
            assert!(
                Command::new(tool)
                    .args(args)
                    .arg(&path)
                    .status()
                    .unwrap()
                    .success()
            )
        };
        match kind {
            "locked" => change("chflags", &["uchg"]),
            _ => fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap(),
        }
        let before = fs::metadata(&path).unwrap();
        COPIED.set(0);
        let result = backup_before_save(&path, &backups, 1);
        let after = fs::metadata(&path).unwrap();
        if kind == "locked" {
            change("chflags", &["nouchg"]);
        }
        assert_eq!(before.permissions(), after.permissions());
        use std::os::darwin::fs::MetadataExt;
        assert_eq!(before.st_flags(), after.st_flags());
        let copy = result.unwrap().unwrap();
        assert_eq!(COPIED.get(), data.len() as u64, "{kind}");
        assert_eq!(fs::read(&copy).unwrap(), data);
        assert!(lock_backup(&copy).is_some());
        fs::remove_file(&path).unwrap();
        fs::write(&path, b"next").unwrap();
        let next = backup_before_save(&path, &backups, 1).unwrap().unwrap();
        assert!(!copy.exists());
        assert_eq!(fs::read(next).unwrap(), b"next");
    }
}

#[cfg(target_os = "macos")]
#[test]
fn tagged_song_clones_and_survives_the_backup_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tagged.grooviq");
    let backups = dir.path().join("backups");
    fs::write(&path, b"first").unwrap();
    for (name, value) in [
        (
            "com.apple.metadata:_kMDItemUserTags",
            r#"<plist version="1.0"><array><string>Demo</string></array></plist>"#,
        ),
        ("com.apple.quarantine", "0081;65000000;Grooviq;"),
        ("com.apple.lastuseddate#PS", "0000000000000000"),
    ] {
        assert!(
            Command::new("xattr")
                .args(["-w", name, value])
                .arg(&path)
                .status()
                .unwrap()
                .success()
        );
    }
    COPIED.set(0);
    let first = backup_before_save(&path, &backups, 1).unwrap().unwrap();
    assert_eq!(COPIED.get(), 0);
    assert!(lock_backup(&first).is_some());
    let reused = prepare_backup(&path, &backups, 1).unwrap();
    assert!(reused.candidate.is_none());
    reused.rollback().unwrap();
    fs::write(&path, b"next").unwrap();
    let pending = prepare_backup(&path, &backups, 1).unwrap();
    let rolled = pending.candidate.clone().unwrap();
    pending.rollback().unwrap();
    assert!(!rolled.exists());
    assert_eq!(fs::read(&first).unwrap(), b"first");
    let next = backup_before_save(&path, &backups, 1).unwrap().unwrap();
    assert!(!first.exists());
    assert_eq!(fs::read(next).unwrap(), b"next");
    assert_eq!(COPIED.get(), 0);
}

#[cfg(target_os = "macos")]
thread_local! {
    pub(super) static SPOIL: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(target_os = "macos")]
#[test]
fn unusable_clone_is_removed_before_copying() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("song.grooviq");
    let backups = dir.path().join("backups");
    let data = b"keep this revision";
    fs::write(&path, data).unwrap();
    COPIED.set(0);
    SPOIL.set(true);
    let b = backup_before_save(&path, &backups, 1).unwrap().unwrap();
    assert!(!SPOIL.get());
    assert_eq!(COPIED.get(), data.len() as u64);
    assert_eq!(fs::read(&b).unwrap(), data);
    assert!(lock_backup(&b).is_some());
    assert_eq!(fs::read_dir(b.parent().unwrap()).unwrap().count(), 1);
}

struct Interrupt {
    boundary: String,
    files: u8,
    exit: bool,
}
impl Interrupt {
    fn at(&self, point: &str) -> io::Result<()> {
        if self.boundary != point {
            return Ok(());
        }
        if self.exit {
            std::process::exit(83)
        }
        Err(io::Error::other(point.to_owned()))
    }
}
impl Disk for Interrupt {
    fn sync(&mut self, file: &fs::File) -> io::Result<()> {
        self.files += 1;
        self.at(if self.files == 1 { "stage" } else { "partial" })?;
        RealDisk.sync(file)
    }
    fn sync_folder(&mut self, path: &Path) -> io::Result<()> {
        self.at(if path.extension().is_some_and(|e| e == "grooviq") {
            "published"
        } else {
            "backup"
        })?;
        RealDisk.sync_folder(path)
    }
    fn rename(&mut self, from: &Path, to: &Path) -> io::Result<()> {
        self.at("rename")?;
        RealDisk.rename(from, to)
    }
}

fn save_at(root: &Path, point: &str, exit: bool) {
    let (control, _processor) = grooviq_engine::engine(grooviq_engine::EngineConfig {
        sample_rate: 48000.,
    });
    let mut session = Session::new(std::sync::Arc::new(std::sync::Mutex::new(control)));
    let mut disk = Interrupt {
        boundary: point.to_owned(),
        files: 0,
        exit,
    };
    let result = session.save_on(
        Some(&root.join("song.grooviq")),
        &root.join("backups"),
        &mut disk,
    );
    if point == "confirmed" {
        result.unwrap();
        if exit {
            std::process::exit(83)
        }
    } else {
        assert_eq!(
            result.unwrap_err().directory_unconfirmed(),
            point == "published"
        );
    }
}

#[test]
fn every_publication_boundary_preserves_committed_song_bytes() {
    const CHILD: &str = "GROOVIQ_TEST_SNAPSHOT_CHILD";
    if let Ok(point) = std::env::var(CHILD) {
        let root = std::env::current_dir().unwrap();
        assert_eq!(
            fs::read_to_string(root.join(".interruption")).unwrap(),
            point
        );
        save_at(&root, &point, true);
        panic!("missed interruption at {point}");
    }
    for point in [
        "stage",
        "partial",
        "backup",
        "rename",
        "published",
        "confirmed",
    ] {
        for exit in [false, true] {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            let target = root.join("song.grooviq");
            let expected = root.join("reference");
            let mut song = Project::new();
            song.name = "song".into();
            let files = SampleFiles::new();
            crate::save(&song, &files, &expected).unwrap();
            let new = fs::read(&expected).unwrap();
            song.bpm = 95.;
            crate::save(&song, &files, &target).unwrap();
            let old = fs::read(&target).unwrap();
            assert_ne!(old, new);
            let backups = root.join("backups");
            let folder = backup_folder(&target, &backups).unwrap();
            fs::create_dir_all(&folder).unwrap();
            let prior = folder.join("song-1.grooviq");
            song.bpm = 75.;
            crate::save(&song, &files, &prior).unwrap();
            let history = fs::read(&prior).unwrap();
            if exit {
                fs::write(root.join(".interruption"), point).unwrap();
                let test = concat!(
                    module_path!(),
                    "::every_publication_boundary_preserves_committed_song_bytes"
                );
                let status = Command::new(std::env::current_exe().unwrap())
                    .arg("--exact")
                    .arg(test.split_once("::").unwrap().1)
                    .env(CHILD, point)
                    .current_dir(root)
                    .status()
                    .unwrap();
                assert_eq!(status.code(), Some(83), "{point}");
            } else {
                save_at(root, point, false);
            }
            let replaced = matches!(point, "published" | "confirmed");
            assert_eq!(
                &fs::read(&target).unwrap(),
                if replaced { &new } else { &old }
            );
            crate::load(&target).unwrap();
            let copies = existing(&folder, "song").unwrap();
            assert_eq!(
                copies.len(),
                1 + usize::from(replaced || point == "backup" || (exit && point == "rename")),
                "{point} exit={exit}"
            );
            assert_eq!(fs::read(&prior).unwrap(), history);
            for (_, copy) in copies.iter().skip(1) {
                assert_eq!(fs::read(copy).unwrap(), old);
                crate::load(copy).unwrap();
            }
        }
    }
}
