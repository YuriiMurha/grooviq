//! Trusted local automation, deliberately absent from ordinary builds.
use std::{
    fs::{self, File, Metadata, OpenOptions, TryLockError},
    io::{self, ErrorKind, Read, Write},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt},
        net::{UnixDatagram, UnixListener, UnixStream},
    },
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, Instant},
};
use tauri::Manager;

mod roll;
pub(crate) use roll::{RollWatch, monotonic_ns, relaunch_placement, watch_roll};
pub(crate) const ROLL_BUNDLE_ID: &str = roll::ROLL_BUNDLE_ID;
const LIMIT: usize = 65536;
static FORCED_SHUTDOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub(crate) fn forced_shutdown_requested() -> bool {
    FORCED_SHUTDOWN.load(std::sync::atomic::Ordering::Acquire)
}

#[derive(Debug, PartialEq)]
enum Control {
    Shutdown,
    Quit,
    Script,
}

impl Control {
    fn forces(&self) -> bool {
        matches!(self, Self::Shutdown)
    }
}

fn classify(bytes: &[u8]) -> Control {
    match bytes {
        b"{\"shutdown\":true}" => Control::Shutdown,
        b"{\"quit\":true}" => Control::Quit,
        _ => Control::Script,
    }
}

#[derive(Debug)]
pub(crate) struct Endpoint {
    dir: PathBuf,
    identity: (u64, u64),
    // The home directory survives cleanup and crash. Its kernel lock serializes claims
    // and is released on process exit even if the socket file is left behind.
    _home_lock: File,
}

impl Endpoint {
    fn remove_socket(&self) {
        let socket = self.dir.join("control.sock");
        if socket
            .symlink_metadata()
            .is_ok_and(|meta| meta.file_type().is_socket() && file_identity(&meta) == self.identity)
        {
            let _ = fs::remove_file(socket);
            let _ = fs::remove_dir(&self.dir);
        }
    }
}

impl Drop for Endpoint {
    fn drop(&mut self) {
        self.remove_socket();
    }
}

/// Called on actual exit, including a guarded Quit confirmed by the person.
pub(crate) fn cleanup(app: &tauri::AppHandle) {
    if let Some(endpoint) = app.try_state::<Endpoint>() {
        endpoint.remove_socket();
    }
}

pub fn enabled() -> bool {
    std::env::var_os("GROOVIQ_QA_DRIVER").is_some()
}

fn safe_mode(opt: Option<&str>, audio: Option<&str>) -> bool {
    opt == Some("1") && audio == Some("null")
}

pub fn validate() -> Result<(Endpoint, UnixListener), String> {
    if !safe_mode(
        std::env::var("GROOVIQ_QA_DRIVER").ok().as_deref(),
        std::env::var("GROOVIQ_AUDIO").ok().as_deref(),
    ) {
        return Err("QA requires explicit opt-in and null audio".into());
    }
    let home = PathBuf::from(std::env::var_os("HOME").ok_or("missing HOME")?);
    let temp = std::env::temp_dir()
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let fixed = PathBuf::from(std::env::var_os("CFFIXED_USER_HOME").ok_or("missing fixed HOME")?);
    validate_home(&home, &fixed, &temp)
}

fn validate_home(
    home: &Path,
    fixed: &Path,
    temp: &Path,
) -> Result<(Endpoint, UnixListener), String> {
    let canonical = home.canonicalize().map_err(|e| e.to_string())?;
    let meta = std::fs::symlink_metadata(home).map_err(|e| e.to_string())?;
    // SAFETY: getuid has no preconditions.
    let uid = unsafe { libc::getuid() };
    if meta.uid() != uid
        || canonical != home
        || !home.starts_with(temp)
        || home == temp
        || !meta.is_dir()
        || meta.mode() & 0o077 != 0
        || fixed != home
    {
        return Err("QA requires a private canonical temporary HOME".into());
    }
    let dir = home.join(".qa-driver");
    // Validate the platform's byte limit before claiming the home or entering native setup.
    std::os::unix::net::SocketAddr::from_pathname(dir.join("control.sock"))
        .map_err(|_| "QA socket path is too long; use a shorter QA_HOME".to_string())?;
    claim_endpoint(home, &meta, dir).map_err(|error| error.to_string())
}

fn file_identity(meta: &Metadata) -> (u64, u64) {
    (meta.dev(), meta.ino())
}

fn already_running() -> io::Error {
    io::Error::new(ErrorKind::AddrInUse, "QA driver already running")
}

fn claim_endpoint(
    home: &Path,
    expected_home: &Metadata,
    dir: PathBuf,
) -> io::Result<(Endpoint, UnixListener)> {
    let home_lock = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
        .open(home)?;
    if file_identity(&home_lock.metadata()?) != file_identity(expected_home) {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "QA home changed during startup",
        ));
    }
    match home_lock.try_lock() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Err(already_running()),
        Err(TryLockError::Error(error)) => return Err(error),
    }

    match fs::DirBuilder::new().mode(0o700).create(&dir) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    let meta = dir.symlink_metadata()?;
    if !meta.is_dir() || meta.uid() != expected_home.uid() || meta.mode() & 0o777 != 0o700 {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "QA endpoint directory must be owned and private",
        ));
    }

    let socket = dir.join("control.sock");
    match socket.symlink_metadata() {
        Ok(meta) => {
            if !meta.file_type().is_socket() || meta.uid() != expected_home.uid() {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "QA endpoint path is not an owned socket",
                ));
            }
            probe_stale_socket(&socket)?;
            if file_identity(&socket.symlink_metadata()?) != file_identity(&meta) {
                return Err(io::Error::new(
                    ErrorKind::AddrInUse,
                    "QA socket changed during startup",
                ));
            }
            fs::remove_file(&socket)?;
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = UnixListener::bind(&socket)?;
    let endpoint = Endpoint {
        dir,
        identity: file_identity(&socket.symlink_metadata()?),
        _home_lock: home_lock,
    };
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600))?;
    Ok((endpoint, listener))
}

fn probe_stale_socket(socket: &Path) -> io::Result<()> {
    match UnixStream::connect(socket) {
        Ok(_) => return Err(already_running()),
        Err(error) if error.raw_os_error() == Some(libc::EPROTOTYPE) => {
            return Err(already_running());
        }
        Err(error) if error.kind() == ErrorKind::ConnectionRefused => {}
        Err(error) => return Err(error),
    }
    // macOS can also refuse a stream connection when a live listener's accept queue is
    // full. Connecting as a datagram then returns EPROTOTYPE as long as it is bound.
    match UnixDatagram::unbound()?.connect(socket) {
        Ok(()) => Err(already_running()),
        Err(error) if error.raw_os_error() == Some(libc::EPROTOTYPE) => Err(already_running()),
        Err(error) if error.kind() == ErrorKind::ConnectionRefused => Ok(()),
        Err(error) => Err(error),
    }
}

fn wait_ready(
    stream: &UnixStream,
    events: libc::c_short,
    deadline: Instant,
) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .filter(|duration| !duration.is_zero())
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::TimedOut, "socket deadline"))?;
        let mut fd = libc::pollfd {
            fd: stream.as_raw_fd(),
            events,
            revents: 0,
        };
        let milliseconds = remaining.as_millis().max(1).min(i32::MAX as u128) as i32;
        // SAFETY: one initialized pollfd for a live borrowed socket, bounded timeout.
        let ready = unsafe { libc::poll(&mut fd, 1, milliseconds) };
        if ready > 0 {
            return Ok(());
        }
        if ready < 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() != std::io::ErrorKind::Interrupted {
                return Err(error);
            }
        }
    }
}

fn read_request(stream: &mut UnixStream) -> std::io::Result<Vec<u8>> {
    stream.set_nonblocking(true)?;
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut bytes = Vec::new();
    loop {
        wait_ready(stream, libc::POLLIN, deadline)?;
        let mut chunk = [0; 4096];
        let count = match stream.read(&mut chunk) {
            Ok(count) => count,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(error) => return Err(error),
        };
        if count == 0 {
            return Ok(bytes);
        }
        if bytes.len() + count > LIMIT {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "request too large",
            ));
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
}

fn write_response_until(
    stream: &mut UnixStream,
    mut bytes: &[u8],
    deadline: Instant,
) -> std::io::Result<()> {
    // Blocking writes can renew a kernel timeout internally while making partial progress.
    stream.set_nonblocking(true)?;
    while !bytes.is_empty() {
        wait_ready(stream, libc::POLLOUT, deadline)?;
        match stream.write(bytes) {
            Ok(0) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(n) => bytes = &bytes[n..],
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                continue;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

pub fn start(app: tauri::AppHandle, endpoint: Endpoint, listener: UnixListener) {
    app.manage(endpoint);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            let request = read_request(&mut stream);
            let bytes = request.as_ref().cloned().unwrap_or_default();
            let control = classify(&bytes);
            if control != Control::Script {
                let _ = write_response_until(
                    &mut stream,
                    b"{\"ok\":true}",
                    Instant::now() + Duration::from_secs(3),
                );
                if control.forces() {
                    // Only this explicit cleanup request bypasses unsaved-close.
                    FORCED_SHUTDOWN.store(true, std::sync::atomic::Ordering::Release);
                }
                app.exit(0);
                if control.forces() {
                    break;
                }
                // Cancel must leave the driver available for subsequent requests.
                continue;
            }
            let result = (|| -> Result<String, String> {
                request.map_err(|e| e.to_string())?;
                if bytes.len() > LIMIT {
                    return Err("request too large".into());
                }
                let req: serde_json::Value =
                    serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
                if req.get("roll").is_some() {
                    let request: roll::RollRequest =
                        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
                    return request
                        .dispatch(&app)
                        .map(|value| serde_json::json!({"ok": true, "value": value}).to_string());
                }
                let script = req["script"].as_str().ok_or("missing script")?;
                let window = app.get_webview_window("main").ok_or("missing window")?;
                let (tx, rx) = mpsc::sync_channel(1);
                window.eval_with_callback(format!("JSON.stringify((()=>{{try{{return {{ok:true,value:(()=>{{{script}}})()}}}}catch(e){{return {{ok:false,error:String(e)}}}}}})())"), move |value| { let _ = tx.try_send(value); }).map_err(|e| e.to_string())?;
                let value = rx
                    .recv_timeout(Duration::from_secs(5))
                    .map_err(|e| e.to_string())?;
                if value.len() > LIMIT {
                    return Err("response too large".into());
                }
                Ok(value)
            })();
            let id = serde_json::from_slice::<serde_json::Value>(&bytes)
                .ok()
                .and_then(|v| v.get("id").cloned());
            let reply = serde_json::json!({"id":id,"result":result.as_ref().ok(), "error":result.as_ref().err()});
            let _ = write_response_until(
                &mut stream,
                reply.to_string().as_bytes(),
                Instant::now() + Duration::from_secs(3),
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_exact_shutdown_request_forces_close() {
        let shutdown = classify(br#"{"shutdown":true}"#);
        assert_eq!(shutdown, Control::Shutdown);
        assert!(shutdown.forces());
        let quit = classify(br#"{"quit":true}"#);
        assert_eq!(quit, Control::Quit);
        assert!(!quit.forces());
        for bytes in [
            br#"{"shutdown":false}"#.as_slice(),
            br#"{"shutdown":true,"script":"return 1"}"#,
            br#"{"quit":true,"shutdown":true}"#,
            br#"{"script":"return 1"}"#,
            b"garbage",
        ] {
            let control = classify(bytes);
            assert_eq!(control, Control::Script);
            assert!(!control.forces());
        }
    }
    #[test]
    fn response_bytes_are_preserved() {
        let (mut writer, mut reader) = UnixStream::pair().unwrap();
        write_response_until(&mut writer, b"{}", Instant::now() + Duration::from_secs(1)).unwrap();
        let mut bytes = [0; 2];
        reader.read_exact(&mut bytes).unwrap();
        assert_eq!(&bytes, b"{}");
    }

    #[test]
    fn slow_reader_does_not_renew_response_deadline() {
        use std::os::fd::AsRawFd;
        use std::sync::{
            Arc,
            atomic::{AtomicBool, AtomicUsize, Ordering},
        };
        let (mut writer, mut reader) = UnixStream::pair().unwrap();
        let size: libc::c_int = 1024;
        // SAFETY: live socket descriptor and a correctly sized integer socket option.
        assert_eq!(
            unsafe {
                libc::setsockopt(
                    writer.as_raw_fd(),
                    libc::SOL_SOCKET,
                    libc::SO_SNDBUF,
                    (&size as *const libc::c_int).cast(),
                    std::mem::size_of_val(&size) as libc::socklen_t,
                )
            },
            0
        );
        reader
            .set_read_timeout(Some(Duration::from_millis(500)))
            .unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let read = Arc::new(AtomicUsize::new(0));
        let client = std::thread::spawn({
            let (stop, read) = (Arc::clone(&stop), Arc::clone(&read));
            move || {
                let mut bytes = [0; 1024];
                while !stop.load(Ordering::Relaxed) {
                    match reader.read(&mut bytes) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            read.fetch_add(n, Ordering::Relaxed);
                        }
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        });
        let result = write_response_until(
            &mut writer,
            &vec![b'x'; LIMIT],
            Instant::now() + Duration::from_millis(500),
        );
        stop.store(true, Ordering::Relaxed);
        drop(writer);
        client.join().unwrap();
        assert!(
            read.load(Ordering::Relaxed) > 1024,
            "client made partial progress"
        );
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::TimedOut);
    }
    #[test]
    fn request_limit_is_enforced_on_the_socket() {
        use std::net::Shutdown;
        let (mut reader, mut writer) = UnixStream::pair().unwrap();
        let sender = std::thread::spawn(move || {
            writer
                .set_write_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let _ = writer.write_all(&vec![b'x'; LIMIT + 1]);
            let _ = writer.shutdown(Shutdown::Write);
        });
        assert_eq!(
            read_request(&mut reader).unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
        sender.join().unwrap();
        let (mut reader, mut writer) = UnixStream::pair().unwrap();
        writer.write_all(b"{}").unwrap();
        writer.shutdown(Shutdown::Write).unwrap();
        assert_eq!(read_request(&mut reader).unwrap(), b"{}");
    }
    #[test]
    fn explicit_opt_in_and_null_audio() {
        assert!(safe_mode(Some("1"), Some("null")));
        for opt in [None, Some("0"), Some("true"), Some("")] {
            assert!(!safe_mode(opt, Some("null")));
        }
        for audio in [None, Some("default"), Some("")] {
            assert!(!safe_mode(Some("1"), audio));
        }
    }
    #[test]
    fn home_and_endpoint_guards() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let home = root.join("home");
        std::fs::create_dir(&home).unwrap();
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(validate_home(&home, &root, &root).is_err());
        assert!(validate_home(&root, &root, &root).is_err());
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(validate_home(&home, &home, &root).is_err());
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&home, &link).unwrap();
        assert!(validate_home(&link, &link, &root).is_err());
        let (endpoint, _listener) = validate_home(&home, &home, &root).unwrap();
        assert_eq!(
            std::fs::metadata(&endpoint.dir).unwrap().mode() & 0o777,
            0o700
        );
        std::fs::write(endpoint.dir.join("sentinel"), "keep").unwrap();
        assert!(validate_home(&home, &home, &root).is_err());
        assert_eq!(
            std::fs::read_to_string(endpoint.dir.join("sentinel")).unwrap(),
            "keep"
        );
    }

    fn endpoint_fixture() -> (tempfile::TempDir, PathBuf, PathBuf, PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let home = root.join("home");
        let dir = home.join(".qa-driver");
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&home)
            .unwrap();
        std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
        (temp, root, home, dir.join("control.sock"))
    }

    #[test]
    fn stale_socket_is_replaced_with_a_listening_private_endpoint() {
        let (_temp, root, home, socket) = endpoint_fixture();
        drop(UnixListener::bind(&socket).unwrap());
        assert_eq!(
            UnixStream::connect(&socket).unwrap_err().kind(),
            std::io::ErrorKind::ConnectionRefused
        );
        let claim = validate_home(&home, &home, &root).unwrap();
        assert!(UnixStream::connect(&socket).is_ok());
        assert_eq!(socket.symlink_metadata().unwrap().mode() & 0o777, 0o600);
        drop(claim);
    }

    #[test]
    fn a_claimed_home_protects_its_stale_socket_until_the_lock_is_released() {
        let (_temp, root, home, socket) = endpoint_fixture();
        let startup_lock = File::open(&home).unwrap();
        startup_lock.try_lock().unwrap();
        drop(UnixListener::bind(&socket).unwrap());
        let before = file_identity(&socket.symlink_metadata().unwrap());

        let error = validate_home(&home, &home, &root)
            .expect_err("reclaimed a stale socket in a home held by another startup");
        assert!(error.contains("QA driver already running"), "{error}");
        assert_eq!(file_identity(&socket.symlink_metadata().unwrap()), before);
        assert_eq!(
            UnixStream::connect(&socket).unwrap_err().kind(),
            ErrorKind::ConnectionRefused
        );

        drop(startup_lock);
        let _claim = validate_home(&home, &home, &root).unwrap();
        assert!(UnixStream::connect(&socket).is_ok());
    }

    #[test]
    fn live_listener_is_refused_and_keeps_its_socket() {
        let (_temp, root, home, socket) = endpoint_fixture();
        let listener = UnixListener::bind(&socket).unwrap();
        let before = socket.symlink_metadata().unwrap().ino();
        let error = validate_home(&home, &home, &root).expect_err("replaced a live listener");
        assert!(error.contains("QA driver already running"), "{error}");
        assert_eq!(socket.symlink_metadata().unwrap().ino(), before);
        // Both the liveness probe and a later client can still reach the original listener.
        listener.set_nonblocking(true).unwrap();
        listener
            .accept()
            .expect("startup should probe the existing listener");
        let _client = UnixStream::connect(&socket).unwrap();
        listener.accept().unwrap();
    }

    #[test]
    fn a_full_live_listen_queue_does_not_make_its_socket_stale() {
        use std::os::fd::AsRawFd;

        let (_temp, root, home, socket) = endpoint_fixture();
        let listener = UnixListener::bind(&socket).unwrap();
        // SAFETY: this descriptor is a live stream listener owned by the test.
        assert_eq!(unsafe { libc::listen(listener.as_raw_fd(), 1) }, 0);
        let mut queued = Vec::new();
        let full = (0..16).any(|_| match UnixStream::connect(&socket) {
            Ok(stream) => {
                queued.push(stream);
                false
            }
            Err(error) => {
                assert_eq!(error.kind(), ErrorKind::ConnectionRefused);
                true
            }
        });
        assert!(
            full && !queued.is_empty(),
            "could not fill the live listen queue"
        );
        let before = socket.symlink_metadata().unwrap().ino();
        let error = validate_home(&home, &home, &root).expect_err("replaced a live listener");
        assert!(error.contains("QA driver already running"), "{error}");
        assert_eq!(socket.symlink_metadata().unwrap().ino(), before);
    }

    #[test]
    fn non_socket_path_is_refused_without_removing_it() {
        let (_temp, root, home, socket) = endpoint_fixture();
        std::fs::write(&socket, b"keep me").unwrap();
        let error = validate_home(&home, &home, &root).err().unwrap();
        assert!(error.contains("not an owned socket"), "{error}");
        assert_eq!(std::fs::read(&socket).unwrap(), b"keep me");
    }

    #[test]
    fn long_socket_home_is_rejected_before_claiming_it() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let home = root.join("x".repeat(200));
        std::fs::create_dir(&home).unwrap();
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700)).unwrap();
        for _ in 0..2 {
            let error = validate_home(&home, &home, &root).unwrap_err();
            assert!(error.contains("shorter QA_HOME"), "{error}");
            assert!(!home.join(".qa-driver").exists());
        }
    }
}
