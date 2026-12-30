//! Generate the JSON IPC types from Tauri registrations and the Rust wire DTOs.

mod signature;
use signature::{Command, commands};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
};
use ts_rs::{Config, TS, TypeVisitor};

const MIGRATED: &[&str] = &[
    "mixer_cmds::mixer_delay",
    "mixer_cmds::mixer_fader_live",
    "arrangement_cmds::arrangement_curve",
    "arrangement_cmds::arrangement_edit",
    "arrangement_cmds::arrangement_history",
    "arrangement_cmds::arrangement_loop",
    "arrangement_cmds::arrangement_mode",
    "arrangement_cmds::arrangement_seek",
    "arrangement_cmds::arrangement_view",
    "arrangement_cmds::audio_cancel",
    "arrangement_cmds::audio_cancel_ticket",
    "arrangement_cmds::audio_import",
    "arrangement_cmds::audio_relink",
    "arrangement_cmds::history_head",
    "arrangement_cmds::step_history_head",
    "commands::audio_log",
    "commands::audio_outputs",
    "commands::audio_select",
    "commands::audio_set_guard",
    "commands::audio_settings",
    "commands::live_endpoint",
    "commands::synth_note",
    "commands::test_tone",
    "library_cmds::library_cancel",
    "library_cmds::library_choose",
    "library_cmds::library_contains",
    "library_cmds::library_describe",
    "library_cmds::library_folders",
    "library_cmds::library_preview",
    "library_cmds::library_refresh",
    "library_cmds::library_remove",
    "library_cmds::library_search",
    "library_cmds::library_stop",
    "library_place_cmds::library_clear_placement",
    "library_place_cmds::library_commit_placement",
    "library_place_cmds::library_prepare_placement",
    "midi_cmds::midi_inputs",
    "midi_cmds::midi_set_enabled",
    "notes_cmds::automation_meter",
    "notes_cmds::channel_add_synth",
    "notes_cmds::channel_mix_live",
    "notes_cmds::channel_note",
    "notes_cmds::channel_param_live",
    "notes_cmds::channel_select",
    "notes_cmds::metronome_set",
    "notes_cmds::notes_edit",
    "notes_cmds::record_set",
    "notes_cmds::synth_meter",
    "notes_cmds::tempo_live",
    "patterns_cmds::pattern_edit",
    "patterns_cmds::pattern_list",
    "project_cmds::autosave_status",
    "project_cmds::channel_add",
    "project_cmds::channel_duplicate",
    "project_cmds::channel_preview",
    "project_cmds::channel_set_sample",
    "project_cmds::project_edit",
    "project_cmds::project_export",
    "project_cmds::project_export_cancel",
    "project_cmds::project_new",
    "project_cmds::project_open",
    "project_cmds::project_save",
    "project_cmds::project_save_as",
    "project_cmds::project_view",
    "project_cmds::recovery_discard",
    "project_cmds::recovery_restore",
    "project_cmds::recovery_status",
    "project_cmds::transport_play",
    "project_cmds::transport_stop",
    "sampler_cmds::sampler_command",
    "sampler_trim_cmds::sampler_trim_reset",
    "sampler_trim_cmds::sampler_trim_undo",
    "sampler_trim_cmds::sampler_trim_view",
];

// Each entry is an intentional migration exception. Keep the registered Rust path,
// so a move, removal or new command requires a decision here.
const DEFERRED: &[(&str, &str)] = &[
    ("arrangement_cmds::arrangement_waveform", "binary"),
    ("mixer_cmds::mixer_view", "mixer"),
    ("mixer_cmds::mixer_edit", "mixer"),
    ("mixer_cmds::mixer_fader_release", "mixer"),
    ("mixer_cmds::mixer_insert_detail", "mixer"),
    ("mixer_meter_cmd::mixer_meter", "mixer"),
    ("mixer_meter_cmd::mixer_insert_meter", "mixer"),
    ("menu::edit_history_enabled", "shell"),
    ("project_cmds::app_pending_input", "shell"),
    ("project_cmds::app_exit", "shell"),
    ("notes_cmds::pattern_notes", "binary"),
    ("notes_cmds::channel_waveform", "binary"),
];

const FILE: &str = "contract.ts";

#[derive(Default)]
pub(crate) struct Declarations {
    types: BTreeMap<String, (std::any::TypeId, String)>,
    duplicate: Option<String>,
}

impl TypeVisitor for Declarations {
    fn visit<T: TS + 'static + ?Sized>(&mut self) {
        if T::output_path().is_none() {
            return;
        }
        let config = Config::default();
        let name = T::ident(&config);
        let identity = std::any::TypeId::of::<T>();
        match self.types.entry(name) {
            std::collections::btree_map::Entry::Vacant(slot) => {
                slot.insert((identity, T::decl(&config)));
                T::visit_dependencies(self);
            }
            std::collections::btree_map::Entry::Occupied(slot) => {
                if slot.get().0 != identity {
                    self.duplicate = Some(slot.key().clone());
                }
            }
        }
    }
}

impl Declarations {
    pub(crate) fn reference<T: TS + 'static>(&mut self) -> String {
        self.visit::<T>();
        T::name(&Config::default())
    }

    fn write(self, output: &mut String) -> Result<(), String> {
        if let Some(name) = self.duplicate {
            return Err(format!("duplicate exported IPC DTO {name}"));
        }
        for (name, (_, declaration)) in self.types {
            if declaration
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .any(|word| word == "bigint")
            {
                return Err(format!(
                    "{name} emits bigint; annotate the field with its JSON number range"
                ));
            }
            output.push_str("export ");
            for line in declaration.lines() {
                writeln!(output, "{}", line.trim_end()).unwrap();
            }
            output.push('\n');
        }
        Ok(())
    }
}

fn render(source: &Path) -> Result<String, String> {
    let registry = read(&source.join("lib.rs"))?;
    let mut declarations = Declarations::default();
    let commands = commands(&registry, MIGRATED, DEFERRED, &mut declarations, |module| {
        read(&source.join(format!("{module}.rs")))
    })?;
    // The command carries a bounded JSON string. Export the Rust operations callers encode.
    declarations.reference::<grooviq_project::arrangement_edit::ArrangementEdit>();
    // AudioAssetView inlines this type. Mock project fixtures still need the saved shape.
    declarations.reference::<grooviq_project::AudioAsset>();
    let mut events = BTreeMap::new();
    for (name, payload) in crate::events::contract(&mut declarations) {
        if events.insert(name, payload).is_some() {
            return Err(format!("duplicate IPC event name {name}"));
        }
    }
    let mut output = String::from("// Generated by make ipc-contract-update. Do not edit.\n\n");
    let (bpm_min, bpm_max, bpm_default) = grooviq_project::model::BPM;
    let (export_rate_min, export_rate_max) = crate::project_cmds::EXPORT_RATES;
    let max_steps = grooviq_project::MAX_STEPS;
    let export_loops_max = crate::project_cmds::MAX_EXPORT_LOOPS;
    writeln!(
        output,
        "export const IPC_LIMITS = {{\n\
         \x20 bpmMin: {bpm_min},\n\
         \x20 bpmMax: {bpm_max},\n\
         \x20 bpmDefault: {bpm_default},\n\
         \x20 maxSteps: {max_steps},\n\
         \x20 exportRateMin: {export_rate_min},\n\
         \x20 exportRateMax: {export_rate_max},\n\
         \x20 exportLoopsMax: {export_loops_max},\n\
         }} as const;\n"
    )
    .unwrap();
    declarations.write(&mut output)?;

    output.push_str("export type CommandMap = {\n");
    for Command {
        name, signature, ..
    } in &commands
    {
        if let Some(signature) = signature {
            let args = if signature.args.is_empty() {
                "undefined".to_owned()
            } else {
                format!("{{ {} }}", signature.args.join("; "))
            };
            writeln!(
                output,
                "  {name}: {{ args: {args}; reply: {} }};",
                signature.reply
            )
            .unwrap();
        }
    }
    output.push_str("};\n\nexport type DeferredCommands = {\n");
    for Command { name, deferred, .. } in &commands {
        if let Some(reason) = deferred {
            writeln!(output, "  {name}: \"{reason}\";").unwrap();
        }
    }
    output.push_str("};\n\nexport type EventMap = {\n");
    for (name, payload) in events {
        writeln!(output, "  {name:?}: {payload};").unwrap();
    }
    output.push_str("};\n");
    Ok(output.replace("\r\n", "\n"))
}

fn read(path: &Path) -> Result<String, String> {
    fs::read_to_string(path).map_err(|error| format!("{}: {error}", path.display()))
}

fn write_contract(directory: &Path, contract: &str) -> Result<(), String> {
    let path = directory.join(FILE);
    fs::write(&path, contract).map_err(|error| format!("{}: {error}", path.display()))
}

fn update_contract(directory: &Path, contract: &str) -> Result<(), String> {
    fs::create_dir_all(directory).map_err(|error| format!("{}: {error}", directory.display()))?;
    let existing = inventory(directory)?;
    // Prune case variants before writing on case-insensitive filesystems.
    for file in existing {
        if file != Path::new(FILE) {
            let path = directory.join(file);
            fs::remove_file(&path).map_err(|error| format!("{}: {error}", path.display()))?;
        }
    }
    write_contract(directory, contract)
}

fn inventory(directory: &Path) -> Result<BTreeSet<PathBuf>, String> {
    let entries =
        fs::read_dir(directory).map_err(|error| format!("{}: {error}", directory.display()))?;
    entries
        .map(|entry| {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_file()
            {
                return Err(format!(
                    "unexpected generated entry {}",
                    entry.path().display()
                ));
            }
            Ok(entry.file_name().into())
        })
        .collect()
}

fn compare(expected: &Path, committed: &Path) -> Result<(), String> {
    let generated = inventory(expected)?;
    if generated.is_empty() {
        return Err("generated IPC file inventory is empty".into());
    }
    let actual = inventory(committed)?;
    if actual != generated {
        let missing: Vec<_> = generated.difference(&actual).collect();
        let extra: Vec<_> = actual.difference(&generated).collect();
        return Err(format!(
            "IPC file inventory differs (missing: {missing:?}; extra: {extra:?})"
        ));
    }
    for file in generated {
        if read(&expected.join(&file))? != read(&committed.join(&file))?.replace("\r\n", "\n") {
            return Err(format!("IPC contract differs in {}", file.display()));
        }
    }
    Ok(())
}

fn paths() -> (PathBuf, PathBuf) {
    let app = Path::new(env!("CARGO_MANIFEST_DIR"));
    (app.join("src"), app.join("../ui/src/api/generated"))
}

pub fn update() -> Result<(), String> {
    let (source, committed) = paths();
    update_contract(&committed, &render(&source)?)
}

pub fn check() -> Result<(), String> {
    let (source, committed) = paths();
    let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
    write_contract(temp.path(), &render(&source)?)?;
    compare(temp.path(), &committed)
        .map_err(|error| format!("{error}. Run make ipc-contract-update and review the diff."))
}

#[cfg(test)]
mod event_boundary;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod wide;

#[cfg(test)]
#[test]
fn committed_ipc_contract_matches_rust() {
    check().unwrap();
}
