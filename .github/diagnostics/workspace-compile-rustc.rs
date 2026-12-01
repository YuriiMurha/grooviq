use std::env;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::path::Path;
use std::process::{self, Command, ExitStatus, Stdio};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PHASES: &[&str] = &[
    "parse_crate",
    "expand_crate",
    "macro_expand_crate",
    "configure_and_expand",
    "type_check_crate",
    "MIR_borrow_checking",
    "analysis",
    "collect_and_partition_mono_items",
    "codegen_to_LLVM_IR",
    "codegen_crate",
    "finish_ongoing_codegen",
    "run_linker",
    "link_binary",
    "link_crate",
    "link",
    "total",
];

fn option<'a>(args: &'a [&str], name: &str) -> Option<&'a str> {
    args.iter().enumerate().find_map(|(i, arg)| {
        let value = arg.strip_prefix(name)?;
        if value.is_empty() {
            args.get(i + 1).copied()
        } else {
            value.strip_prefix('=')
        }
    })
}

fn codegen<'a>(args: &'a [&str], name: &str) -> Option<&'a str> {
    args.iter().enumerate().find_map(|(i, arg)| {
        let value = arg.strip_prefix("-C")?;
        let value = if value.is_empty() {
            args.get(i + 1)?
        } else {
            value
        };
        let (key, value) = value.split_once('=')?;
        (key == name).then_some(value)
    })
}

fn record_value(out: &mut impl Write, key: &str, value: &str) -> io::Result<()> {
    // All recorded fields are identifiers, flags or numbers. Do not copy paths or diagnostics.
    if value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.,+".contains(&b))
    {
        writeln!(out, "{key}\t{value}")?;
    }
    Ok(())
}

fn exit_code(status: ExitStatus) -> i32 {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        status
            .code()
            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
    }
    #[cfg(not(unix))]
    {
        status.code().unwrap_or(1)
    }
}

fn run() -> io::Result<i32> {
    let mut argv = env::args_os().skip(1);
    let rustc = argv
        .next()
        .ok_or_else(|| io::Error::other("missing rustc"))?;
    let original: Vec<_> = argv.collect();
    let mut args = Vec::new();
    for arg in &original {
        let arg = arg
            .to_str()
            .ok_or_else(|| io::Error::other("non-UTF-8 rustc argument"))?;
        if let Some(path) = arg.strip_prefix('@') {
            // Cargo 1.100 writes one UTF-8 argument per line when the command is too long.
            args.extend(fs::read_to_string(path)?.lines().map(str::to_owned));
        } else {
            args.push(arg.to_owned());
        }
    }
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let mut command = Command::new(rustc);
    command.args(&original);
    // Cargo's target discovery can pass --crate-name and a stdin source along with --print.
    let query = args.iter().any(|arg| {
        matches!(
            *arg,
            "-V" | "-vV" | "--version" | "-h" | "--help" | "--explain" | "--print"
        ) || arg.starts_with("--print=")
            || arg.starts_with("--explain=")
    });
    // Cargo sets the unit metadata hash. Build scripts such as proc-macro2 and
    // thiserror also use RUSTC_WRAPPER for capability probes without that hash.
    // Bootstrapping those probes could select different dependency features.
    let compile = option(&args, "--crate-name").filter(|_| {
        option(&args, "--emit").is_some() && codegen(&args, "metadata").is_some() && !query
    });
    let Some(crate_name) = compile else {
        return command.status().map(exit_code);
    };

    let directory =
        env::var_os("G984_PHASE_DIR").ok_or_else(|| io::Error::other("no phase directory"))?;
    let epoch = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_nanos();
    let stem = format!("{epoch}-{}", process::id());
    let path = Path::new(&directory).join(format!("{stem}.tsv"));
    let mut out = BufWriter::new(File::create_new(path)?);
    writeln!(out, "start_epoch_ns\t{epoch}")?;
    record_value(&mut out, "crate", crate_name)?;
    record_value(
        &mut out,
        "package",
        &env::var("CARGO_PKG_NAME").unwrap_or_default(),
    )?;
    record_value(
        &mut out,
        "version",
        &env::var("CARGO_PKG_VERSION").unwrap_or_default(),
    )?;
    record_value(
        &mut out,
        "test",
        if args.contains(&"--test") {
            "yes"
        } else {
            "no"
        },
    )?;
    for (flag, label) in [
        ("--crate-type", "crate_type"),
        ("--target", "target"),
        ("--emit", "emit"),
    ] {
        if let Some(value) = option(&args, flag) {
            record_value(&mut out, label, value)?;
        }
    }
    for key in [
        "metadata",
        "extra-filename",
        "opt-level",
        "codegen-units",
        "debuginfo",
        "split-debuginfo",
    ] {
        if let Some(value) = codegen(&args, key) {
            record_value(&mut out, key, value)?;
        }
    }
    record_value(
        &mut out,
        "incremental",
        if codegen(&args, "incremental").is_some() {
            "yes"
        } else {
            "no"
        },
    )?;
    out.flush()?;

    let timing = ["-Ztime-passes", "-Ztime-passes-format=json"];
    command
        .args(timing)
        .env("RUSTC_BOOTSTRAP", crate_name)
        .stderr(Stdio::piped());
    let start = Instant::now();
    let mut response_file = None;
    let mut child = match command.spawn() {
        // The extra timing options can push a direct invocation over Windows' limit.
        Err(err) if cfg!(windows) && err.raw_os_error() == Some(206) => {
            if args.iter().any(|arg| arg.contains(['\n', '\r'])) {
                return Err(io::Error::other(
                    "unrepresentable rustc argument in response file",
                ));
            }
            // Response files can contain arbitrary flags. Keep them outside uploaded evidence.
            let response = env::temp_dir().join(format!("grooviq-984-{stem}.args"));
            fs::write(
                &response,
                args.iter()
                    .copied()
                    .chain(timing)
                    .collect::<Vec<_>>()
                    .join("\n"),
            )?;
            let mut argument = OsString::from("@");
            argument.push(&response);
            response_file = Some(response);
            let retry = Command::new(command.get_program())
                .arg(argument)
                .env("RUSTC_BOOTSTRAP", crate_name)
                .stderr(Stdio::piped())
                .spawn();
            if retry.is_err() {
                let _ = fs::remove_file(response_file.take().unwrap());
            }
            retry?
        }
        result => result?,
    };

    let mut reader = BufReader::new(child.stderr.take().unwrap());
    let mut stderr = io::stderr().lock();
    let mut line = Vec::new();
    let mut capture = Ok(());
    while reader.read_until(b'\n', &mut line)? != 0 {
        if let Some(phase) = line.strip_prefix(b"time: {\"pass\":\"") {
            if PHASES.iter().any(|name| {
                phase
                    .strip_prefix(name.as_bytes())
                    .is_some_and(|tail| tail.starts_with(b"\",\"time\":"))
            }) && capture.is_ok()
            {
                capture = out.write_all(&line);
            }
        } else {
            stderr.write_all(&line)?;
            stderr.flush()?;
        }
        line.clear();
    }
    let status = child.wait()?;
    if let Some(response) = response_file {
        let _ = fs::remove_file(response);
    }
    let elapsed = start.elapsed().as_secs_f64();
    let code = exit_code(status);
    let completed = capture.and_then(|()| {
        writeln!(out, "compiler_elapsed_seconds\t{elapsed}\nexit\t{code}")?;
        out.flush()
    });
    if code == 0 {
        completed?;
    }
    Ok(code)
}

fn main() {
    process::exit(run().unwrap_or_else(|error| {
        eprintln!("workspace compile timing wrapper: {error}");
        125
    }));
}
