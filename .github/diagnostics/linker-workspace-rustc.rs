// Cargo uses this for workspace rustc calls only. Both arms use the same wrapper path.
use std::{
    env,
    ffi::{OsStr, OsString},
    process::{self, Command},
};

fn main() -> std::io::Result<()> {
    let mut args = env::args_os().skip(1);
    let compiler = args.next().expect("Cargo must pass the real compiler");
    let args: Vec<_> = args.collect();
    let mut command = Command::new(compiler);
    command.args(&args).env_remove("G984_LINKER_PATH");
    if let Some(linker) = env::var_os("G984_LINKER_PATH")
        && args.iter().any(|arg| arg == OsStr::new("--crate-name"))
    {
        let mut flag = OsString::from("linker=");
        flag.push(linker);
        command.arg("-C").arg(flag);
    }
    process::exit(command.status()?.code().unwrap_or(1));
}
