//! The project commands: edits, channels, transport, open, save, export, recovery and exit.
//!
//! Each is a thin call into the [`Session`]. Reading, decoding, saving and exporting run on a
//! blocking thread and never under the session's lock: the lock is taken only to snapshot
//! before and to apply the result after. Lock order: session, then controller (inside the
//! session's own calls); nothing takes the session's lock while holding the controller's.
//! Every command that changes the notes emits `notes-changed` (see `notes_cmds`).

use crate::autosave_notice::AutosaveStatus;
use crate::exit::ExitState;
use crate::library_place_cmds::PlacementState;
use crate::notes_cmds::notes_changed;
use crate::{Audio, lock};
use grooviq_engine::{
    Command, ExportOptions, MAX_SAMPLE_SECONDS, NoteId, SampleBuf, WavFormat, export_wav,
};
use grooviq_project::SampleFile;
use grooviq_project::recovery::Recovery;
use grooviq_project::session::{OpenReport, ProjectView, SaveJob, Session, SessionError};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Instant;
use tauri::{AppHandle, State};

/// The quietest peak an export reports, in dB (a silent file).
const PEAK_FLOOR_DB: f32 = -120.0;
/// The longest tail after the last loop of an export, in seconds.
pub(crate) const EXPORT_TAIL_SECONDS: f32 = 10.0;
/// The most loops one export may play.
pub(crate) const MAX_EXPORT_LOOPS: u32 = 999;
/// Export rates the engine runs at.
pub(crate) const EXPORT_RATES: (u32, u32) = (8_000, 384_000);

/// [`Session::open`]'s report, as the UI gets it: `{ view, warnings }`.
pub type OpenResult = OpenReport;

/// A recovered project waiting for the person's choice.
#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RecoveryView {
    /// When it was autosaved, in unix seconds.
    /// JSON range: 0 through 2^53 - 1 Unix seconds; current system clocks fit.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    saved_at: u64,
    /// The file it was, or `null` if it was untitled.
    original: Option<String>,
}

/// What `project_export` takes.
#[derive(Clone, Copy, Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportRequest {
    sample_rate: u32,
    format: ExportFormat,
    loops: u32,
    /// Song only: export the enabled loop region. Omission defaults to false.
    #[serde(default)]
    // Keep the bool type while marking the defaulted input key optional.
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    song_region: bool,
}

/// `"pcm24"` or `"float32"`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum ExportFormat {
    Pcm24,
    Float32,
}

/// What `project_export` wrote.
#[derive(Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    /// JSON range: 0 to less than 2^42. At 384 kHz and 20 BPM, 999 patterns of
    /// 256 steps take under 74 billion frames. A 38.4 million-tick song plus
    /// 600 seconds of source audio is shorter, and the 10-second tail still fits.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    frames: u64,
    seconds: f64,
    /// The loudest sample in dB full scale (above 0 if it clipped); -120 for silence.
    peak_db: f32,
    /// Samples above full scale (left and right counted apart).
    /// JSON range: 0 to less than 2^43, at most two samples per exported frame.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    clipped: u64,
}

impl ExportRequest {
    fn options(self) -> Result<ExportOptions, String> {
        if !(EXPORT_RATES.0..=EXPORT_RATES.1).contains(&self.sample_rate) {
            return Err(format!(
                "The sample rate must be {} Hz to {} Hz.",
                EXPORT_RATES.0, EXPORT_RATES.1
            ));
        }
        if !(1..=MAX_EXPORT_LOOPS).contains(&self.loops) {
            return Err(format!(
                "The pattern can play 1 to {MAX_EXPORT_LOOPS} times."
            ));
        }
        Ok(ExportOptions {
            sample_rate: self.sample_rate,
            format: match self.format {
                ExportFormat::Pcm24 => WavFormat::Pcm24,
                ExportFormat::Float32 => WavFormat::Float32,
            },
            loops: self.loops,
            song_region: None,
            max_tail_seconds: EXPORT_TAIL_SECONDS,
        })
    }
}

#[allow(clippy::disallowed_methods, reason = "display only")]
fn peak_db(peak: f32) -> f32 {
    if peak > 0.0 && peak.is_finite() {
        (20.0 * peak.log10()).max(PEAK_FLOOR_DB)
    } else {
        PEAK_FLOOR_DB
    }
}

/// `path`, with `.extension` added unless it already ends in it (any case).
fn with_extension(path: &Path, extension: &str) -> PathBuf {
    if path
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case(extension))
    {
        return path.to_path_buf();
    }
    let mut name = path.as_os_str().to_owned();
    name.push(".");
    name.push(extension);
    PathBuf::from(name)
}

/// Passes progress on only when it moved by a percent, or reached the end, so a fast export
/// does not flood the UI.
struct Throttle {
    last: f32,
}

impl Throttle {
    fn pass(&mut self, progress: f32) -> bool {
        if progress >= 1.0 || progress - self.last >= 0.01 {
            self.last = progress;
            return true;
        }
        false
    }
}

/// Runs `work` on a blocking thread.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("The work stopped unexpectedly: {e}"))?
}

/// Reads and decodes a sample file the person picked.
fn read_and_decode(
    path: &Path,
    budget: &grooviq_engine::media_budget::MediaBudget,
) -> Result<(SampleFile, Arc<SampleBuf>), String> {
    let name = path.file_name().map_or_else(
        || path.display().to_string(),
        |n| n.to_string_lossy().into_owned(),
    );
    let file = grooviq_project::read_sample_file_budgeted(path, budget)
        .map_err(|e| format!("\"{name}\" could not be read: {e}."))?;
    let extension = path.extension().and_then(|e| e.to_str());
    let buf =
        grooviq_engine::decode_sample_budgeted(&file.bytes, extension, MAX_SAMPLE_SECONDS, budget)
            .map_err(|e| format!("\"{name}\": {e}"))?;
    Ok((file, buf))
}

fn session(audio: &Audio) -> std::sync::MutexGuard<'_, Session> {
    lock(&audio.session)
}

/// The project as the UI draws it.
#[tauri::command]
pub async fn project_view(audio: State<'_, Audio>) -> Result<ProjectView, String> {
    Ok(session(&audio).view())
}

/// Applies one edit made in the project of `generation` (`notes-changed` if it changed notes: a
/// step, or a removed channel's). An edit for a project replaced since changes nothing.
#[tauri::command]
pub async fn project_edit(
    app: AppHandle,
    audio: State<'_, Audio>,
    edit: grooviq_project::session::Edit,
    generation: u64,
    stamp: Option<grooviq_project::session::PatternStamp>,
) -> Result<ProjectView, String> {
    let (view, before) = {
        let mut session = session(&audio);
        let before = session.notes_revision();
        use grooviq_project::session::Edit;
        let scoped = matches!(
            edit,
            Edit::ToggleStep { .. }
                | Edit::SetStepVelocity { .. }
                | Edit::ClearStep { .. }
                | Edit::SetPatternLength { .. }
                | Edit::SetSwing { .. }
        );
        let view = if generation != session.generation() {
            Ok(session.view())
        } else if scoped {
            session.apply_stamped(
                stamp.ok_or("A pattern gesture must name its origin.")?,
                edit,
                Instant::now(),
            )
        } else {
            session.apply_in(generation, edit, Instant::now())
        }
        .map_err(|e| e.to_string())?;
        (view, before)
    };
    notes_changed(&app, before, view.notes_revision);
    Ok(view)
}

/// Runs `replace` (new, open, restore) on the session and tells the UI the notes changed.
fn replaced<T>(
    app: &AppHandle,
    audio: &Audio,
    placements: &PlacementState,
    replace: impl FnOnce(&mut Session) -> Result<T, String>,
) -> Result<T, String> {
    let (result, before, after) = replace_session(
        &mut session(audio),
        &audio.output,
        placements,
        &audio.exit,
        replace,
    )?;
    notes_changed(app, before, after);
    Ok(result)
}

pub(crate) fn replace_session<T>(
    session: &mut Session,
    output: &grooviq_engine::AudioOutput,
    placements: &PlacementState,
    exit: &ExitState,
    replace: impl FnOnce(&mut Session) -> Result<T, String>,
) -> Result<(T, u32, u32), String> {
    let before = session.notes_revision();
    let result = replace(session)?;
    // Clear the old ticket before a placement can enter the new project.
    placements.clear(None);
    exit.set_pending_input(false);
    output.stop_preview();
    Ok((result, before, session.notes_revision()))
}

/// Adds a channel playing the sample file at `path`, for the project of `generation`: one
/// replaced while the file was decoded is refused.
#[tauri::command]
pub async fn channel_add(
    audio: State<'_, Audio>,
    path: String,
    generation: u64,
) -> Result<ProjectView, String> {
    let path = PathBuf::from(path);
    let (file, buf) = blocking({
        let path = path.clone();
        let budget = session(&audio).media_budget();
        move || read_and_decode(&path, &budget)
    })
    .await?;
    session(&audio)
        .add_channel_in(generation, &path, file, buf, Instant::now())
        .map_err(|e| e.to_string())
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DuplicatedChannel {
    pub id: u32,
    pub view: ProjectView,
}

#[tauri::command]
pub async fn channel_duplicate(
    audio: State<'_, Audio>,
    generation: u64,
    channel: u32,
) -> Result<DuplicatedChannel, String> {
    // Recording can advance the revision between IPC calls. Read and copy under one lock.
    let mut session = session(&audio);
    let (current, revision) = session.mixer_stamp();
    if generation != current {
        return Err(SessionError::ProjectReplaced.to_string());
    }
    session
        .duplicate_instrument(generation, revision, channel, Instant::now())
        .map(|(id, view)| DuplicatedChannel { id, view })
        .map_err(|e| e.to_string())
}

/// Gives `channel` the sample file at `path` (relinking a missing sample, or replacing it), in
/// the project of `generation` (see [`channel_add`]).
#[tauri::command]
pub async fn channel_set_sample(
    audio: State<'_, Audio>,
    sampler: State<'_, crate::sampler_cmds::SamplerState>,
    channel: u32,
    path: String,
    generation: u64,
) -> Result<ProjectView, String> {
    let path = PathBuf::from(path);
    let (stamp, budget, work) = {
        let session = session(&audio);
        if session.generation() != generation {
            return Err(SessionError::ProjectReplaced.to_string());
        }
        let stamp = session.sampler_stamp(channel).map_err(|e| e.to_string())?;
        let snapshot = session
            .sampler_relink_snapshot(&stamp)
            .map_err(|e| e.to_string())?;
        let work = snapshot
            .edited()
            .then(|| (snapshot, sampler.relink_job(channel, stamp.clone())));
        (stamp, session.media_budget(), work)
    };
    if let Some((snapshot, job)) = work {
        return blocking(move || job.run(snapshot, &path, || read_and_decode(&path, &budget)))
            .await;
    }
    let (file, buf) = blocking({
        let path = path.clone();
        move || read_and_decode(&path, &budget)
    })
    .await?;
    session(&audio)
        .set_channel_sample_checked(&stamp, &path, file, buf, Instant::now())
        .map_err(|e| e.to_string())
}

/// Starts a preview of `channel` (`on`), returning its press, or releases the press `press`.
#[tauri::command]
pub async fn channel_preview(
    audio: State<'_, Audio>,
    channel: u32,
    on: bool,
    press: Option<u64>,
) -> Result<Option<u64>, String> {
    let session = session(&audio);
    if on {
        return session
            .preview_on(channel)
            .map(|press| Some(press.0))
            .map_err(|e| e.to_string());
    }
    let press = press.ok_or("A release names the press it ends.")?;
    session
        .preview_off(channel, NoteId(press))
        .map(|()| None)
        .map_err(|e| e.to_string())
}

fn stop_transport(
    controller: &std::sync::Mutex<grooviq_engine::Controller>,
    output: &grooviq_engine::AudioOutput,
) -> Result<(), String> {
    output.stop_preview();
    lock(controller)
        .send(Command::Stop)
        .map_err(|_| "The engine is busy; try again.".to_owned())
}

/// Plays the pattern from its start, looping.
#[tauri::command]
pub async fn transport_play(audio: State<'_, Audio>) -> Result<(), String> {
    session(&audio).play().map_err(|e| e.to_string())
}

/// Stops and rewinds.
#[tauri::command]
pub async fn transport_stop(audio: State<'_, Audio>) -> Result<(), String> {
    stop_transport(&audio.controller, &audio.output)
}

/// Starts an empty, untitled project. The UI asks about unsaved changes first.
#[tauri::command]
pub async fn project_new(
    app: AppHandle,
    audio: State<'_, Audio>,
    placements: State<'_, PlacementState>,
) -> Result<ProjectView, String> {
    let view = replaced(&app, &audio, &placements, |s| {
        s.new_project().map_err(|e| e.to_string())
    })?;
    audio.clear_retired_autosaves().await;
    Ok(view)
}

/// Opens the project at `path`. The UI asks about unsaved changes first.
#[tauri::command]
pub async fn project_open(
    app: AppHandle,
    audio: State<'_, Audio>,
    placements: State<'_, PlacementState>,
    path: String,
) -> Result<OpenResult, String> {
    let path = PathBuf::from(path);
    let (loaded, decoded) = blocking({
        let path = path.clone();
        let budget = session(&audio).media_budget();
        move || {
            let loaded =
                grooviq_project::file::load_for_open(&path, &budget).map_err(|e| e.to_string())?;
            let decoded =
                grooviq_project::decode_samples_budgeted_checked(loaded.loaded(), &budget)?;
            Ok((loaded, decoded))
        }
    })
    .await?;
    let report = replaced(&app, &audio, &placements, |s| {
        s.open(&path, loaded, decoded).map_err(|e| e.to_string())
    })?;
    audio.clear_retired_autosaves().await;
    Ok(report)
}

/// Saves where the project lives (fails with "Choose where to save this project." while
/// untitled: the UI then asks for a path and calls `project_save_as`).
#[tauri::command]
pub async fn project_save(audio: State<'_, Audio>) -> Result<ProjectView, String> {
    save_to(&audio, None).await
}

/// Saves to `path` (`.grooviq` is added if missing), which becomes the project's file.
#[tauri::command]
pub async fn project_save_as(audio: State<'_, Audio>, path: String) -> Result<ProjectView, String> {
    save_to(&audio, Some(PathBuf::from(path))).await
}

async fn save_to(audio: &Audio, path: Option<PathBuf>) -> Result<ProjectView, String> {
    let job: SaveJob = session(audio)
        .begin_save(path.as_deref())
        .map_err(|e| e.to_string())?;
    let backups = audio.backups.clone();
    let written = blocking(move || {
        let result = job.write(&backups);
        Ok((job, result))
    })
    .await;
    let (view, clean) = {
        let mut session = session(audio);
        let applied = match written {
            Ok((job, result)) => session.end_save(&job, result).map_err(|e| e.to_string())?,
            Err(e) => {
                session.save_failed();
                return Err(e);
            }
        };
        (session.view(), applied && !session.needs_confirmation())
    };
    if clean {
        audio.clear_retired_autosaves().await;
    }
    Ok(view)
}

/// Exports the project as it plays now to a WAV file at `path` (`.wav` is added if missing),
/// emitting `export-progress`. One export at a time.
#[tauri::command]
pub async fn project_export(
    app: AppHandle,
    audio: State<'_, Audio>,
    path: String,
    options: ExportRequest,
) -> Result<ExportResult, String> {
    let loop_region = options.song_region;
    let mut options = options.options()?;
    let path = with_extension(Path::new(&path), "wav");
    let state = select_export(&session(&audio), loop_region, &mut options)?;
    if audio.export_running.swap(true, Ordering::AcqRel) {
        return Err("An export is already running.".into());
    }
    audio.export_cancel.store(false, Ordering::Release);
    let cancel = Arc::clone(&audio.export_cancel);
    let result = blocking(move || {
        let mut throttle = Throttle { last: -1.0 };
        let mut progress = |p: f32| {
            if throttle.pass(p) {
                // Fails only while the app shuts down.
                let _ = crate::events::EXPORT_PROGRESS.emit(&app, p);
            }
        };
        export_wav(state, &options, &path, &mut progress, &cancel).map_err(|e| e.to_string())
    })
    .await;
    audio.export_running.store(false, Ordering::Release);
    let report = result?;
    Ok(ExportResult {
        frames: report.frames,
        seconds: report.frames as f64 / f64::from(options.sample_rate),
        peak_db: peak_db(report.peak),
        clipped: report.clipped,
    })
}

fn select_export(
    session: &Session,
    loop_region: bool,
    options: &mut ExportOptions,
) -> Result<grooviq_engine::EngineState, String> {
    let (state, region) = session
        .export_selection(loop_region)
        .map_err(|e| e.to_string())?;
    options.song_region = region;
    Ok(state)
}

/// Asks a running export to stop (it removes its partial file).
#[tauri::command]
pub async fn project_export_cancel(audio: State<'_, Audio>) -> Result<(), String> {
    audio.export_cancel.store(true, Ordering::Release);
    Ok(())
}

/// What the person is owed about autosave: `{ disabled, failure }`, sentences or `null`. The
/// UI asks once its listeners are attached: a notice raised before that is kept for it here
/// (`autosave-failed` carries later failures only).
#[tauri::command]
pub async fn autosave_status(audio: State<'_, Audio>) -> Result<AutosaveStatus, String> {
    Ok(lock(&audio.autosave).clone())
}

/// The project the last session left unsaved, if any.
#[tauri::command]
pub async fn recovery_status(audio: State<'_, Audio>) -> Result<Option<RecoveryView>, String> {
    Ok(lock(&audio.pending_recovery)
        .as_ref()
        .map(|r: &Recovery| RecoveryView {
            saved_at: r.saved_at,
            original: r
                .original
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
        }))
}

/// Opens the recovered project at its original path, unsaved.
#[tauri::command]
pub async fn recovery_restore(
    app: AppHandle,
    audio: State<'_, Audio>,
    placements: State<'_, PlacementState>,
) -> Result<OpenResult, String> {
    let recovery = lock(&audio.pending_recovery)
        .clone()
        .ok_or("There is no project to recover.")?;
    let (loaded, decoded) = blocking({
        let file = recovery.file.clone();
        let budget = session(&audio).media_budget();
        move || {
            let loaded =
                grooviq_project::load_budgeted(&file, &budget).map_err(|e| e.to_string())?;
            let decoded = grooviq_project::decode_samples_budgeted_checked(&loaded, &budget)?;
            Ok((loaded, decoded))
        }
    })
    .await?;
    let report = replaced(&app, &audio, &placements, |s| {
        s.open_recovered(
            recovery.original.as_deref(),
            loaded,
            decoded,
            Instant::now(),
        )
        .map_err(|e| e.to_string())
    })?;
    audio.clear_retired_autosaves().await;
    lock(&audio.pending_recovery).take();
    // No longer offered. If the folder refuses, it is offered again next launch: not worth
    // failing the restore over.
    if let Some(dir) = lock(&audio.recovery).as_ref()
        && let Err(e) = dir.restored(&recovery)
    {
        lock(&audio.log).push(
            crate::audio_log::Level::Warn,
            format!("The restored project stays offered on the next launch: {e}"),
        );
    }
    Ok(report)
}

/// Deletes the recovered project.
#[tauri::command]
pub async fn recovery_discard(audio: State<'_, Audio>) -> Result<(), String> {
    let Some(recovery) = lock(&audio.pending_recovery).take() else {
        return Ok(());
    };
    match lock(&audio.recovery).as_ref() {
        Some(dir) => dir
            .discard(recovery)
            .map_err(|e| format!("The recovered project could not be deleted: {e}.")),
        None => Ok(()),
    }
}

/// A held edit can precede its project command. Never carry it into a replacement.
#[tauri::command]
pub fn app_pending_input(audio: State<'_, Audio>, generation: u64, pending: bool) {
    audio
        .exit
        .update_input(&session(&audio), generation, pending);
}

/// Quits after the person chose (saved, or chose to lose the changes): a clean exit, then the
/// app ends.
#[tauri::command]
pub async fn app_exit(app: AppHandle, audio: State<'_, Audio>) -> Result<(), String> {
    if let Err(e) = crate::exit::confirm_exit(&audio.exit, &audio.recovery) {
        lock(&audio.log).push(
            crate::audio_log::Level::Warn,
            format!("The recovery folder was not cleaned: {e}"),
        );
    }
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replacement_retires_preview_and_pending_input_only_on_success() {
        use grooviq_engine::{AudioOutput, EngineConfig, OutputChoice, engine, null_backend};
        let (controller, processor) = engine(EngineConfig {
            sample_rate: 48000.0,
        });
        let controller = Arc::new(std::sync::Mutex::new(controller));
        let session = Arc::new(std::sync::Mutex::new(Session::new(Arc::clone(&controller))));
        let placements = PlacementState::new(session.clone());
        let output = AudioOutput::start(
            null_backend(),
            Arc::clone(&controller),
            processor,
            OutputChoice::SystemDefault,
            false,
            Box::new(|_| {}),
        );
        let first = output.begin_preview().unwrap();
        stop_transport(&controller, &output).unwrap();
        assert!(!output.preview_current(first));
        let next = output.begin_preview().unwrap();
        let exit = ExitState::default();
        let old = lock(&session).generation();
        exit.update_input(&lock(&session), old, true);
        let refused = replace_session(&mut lock(&session), &output, &placements, &exit, |_| {
            Err::<(), _>("refused".into())
        });
        assert!(refused.is_err());
        assert!(output.preview_current(next));
        assert!(exit.hold(&session, false));
        replace_session(&mut lock(&session), &output, &placements, &exit, |s| {
            s.new_project().map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(!output.preview_current(next));
        assert!(!exit.hold(&session, false));
        exit.update_input(&lock(&session), old, true);
        assert!(!exit.hold(&session, false));
        let current = lock(&session).generation();
        exit.update_input(&lock(&session), current, true);
        exit.page_started("other");
        assert!(exit.hold(&session, false));
        exit.page_started("main");
        assert!(!exit.hold(&session, false));
    }

    #[test]
    fn recovery_wire_preserves_a_missing_original_path_as_null() {
        let saved_at = 1_800_000_000;
        for original in [None, Some("/projects/Beat.grooviq".to_owned())] {
            let view = RecoveryView {
                saved_at,
                original: original.clone(),
            };
            assert_eq!(
                serde_json::to_value(Some(view)).unwrap(),
                serde_json::json!({ "savedAt": saved_at, "original": original })
            );
        }
        assert_eq!(
            serde_json::to_value(Option::<RecoveryView>::None).unwrap(),
            serde_json::Value::Null
        );
    }

    #[test]
    fn export_requests_have_the_json_shape_the_ui_sends() {
        let r: ExportRequest =
            serde_json::from_str(r#"{"sampleRate":44100,"format":"float32","loops":2}"#).unwrap();
        let o = r.options().unwrap();
        assert_eq!(
            (o.sample_rate, o.format, o.loops),
            (44_100, WavFormat::Float32, 2)
        );
        let r: ExportRequest =
            serde_json::from_str(r#"{"sampleRate":48000,"format":"pcm24","loops":1}"#).unwrap();
        assert_eq!(r.options().unwrap().format, WavFormat::Pcm24);
        assert!(
            serde_json::from_str::<ExportRequest>(r#"{"sampleRate":1,"format":"mp3","loops":1}"#)
                .is_err()
        );
    }

    #[test]
    fn song_region_defaults_to_whole_song_when_omitted_and_rejects_null() {
        let mut options = serde_json::json!({"sampleRate": 48000, "format": "pcm24", "loops": 1});
        let omitted: ExportRequest = serde_json::from_value(options.clone()).unwrap();
        assert!(!omitted.song_region);
        options["songRegion"] = serde_json::json!(true);
        let explicit: ExportRequest = serde_json::from_value(options.clone()).unwrap();
        assert!(explicit.song_region);
        options["songRegion"] = serde_json::Value::Null;
        assert!(serde_json::from_value::<ExportRequest>(options).is_err());
    }

    #[test]
    fn export_requests_out_of_range_are_refused() {
        let req = |sample_rate, loops| ExportRequest {
            sample_rate,
            format: ExportFormat::Pcm24,
            loops,
            song_region: false,
        };
        assert!(req(7_999, 1).options().is_err());
        assert!(req(384_001, 1).options().is_err());
        assert!(req(48_000, 0).options().is_err());
        assert!(req(48_000, 1_000).options().is_err());
        assert!(req(8_000, 999).options().is_ok());
        assert!(req(384_000, 1).options().is_ok());
    }

    #[test]
    fn the_result_has_the_json_shape_the_ui_reads() {
        let json = serde_json::to_value(ExportResult {
            frames: 48_000,
            seconds: 1.0,
            peak_db: -6.0,
            clipped: 0,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"frames": 48000, "seconds": 1.0, "peakDb": -6.0, "clipped": 0})
        );
        let json = serde_json::to_value(RecoveryView {
            saved_at: 5,
            original: None,
        })
        .unwrap();
        assert_eq!(json, serde_json::json!({"savedAt": 5, "original": null}));
    }

    #[test]
    fn peak_db_is_full_scale_relative_and_floored() {
        assert_eq!(peak_db(1.0), 0.0);
        assert!((peak_db(0.5) + 6.0206).abs() < 1e-3);
        assert!(peak_db(2.0) > 6.0);
        assert_eq!(peak_db(0.0), PEAK_FLOOR_DB);
        assert_eq!(peak_db(f32::NAN), PEAK_FLOOR_DB);
        assert_eq!(peak_db(1e-9), PEAK_FLOOR_DB);
    }

    #[test]
    fn the_extension_is_added_once() {
        assert_eq!(
            with_extension(Path::new("/a/mix"), "wav"),
            PathBuf::from("/a/mix.wav")
        );
        assert_eq!(
            with_extension(Path::new("/a/mix.WAV"), "wav"),
            PathBuf::from("/a/mix.WAV")
        );
        assert_eq!(
            with_extension(Path::new("/a/mix.v2"), "wav"),
            PathBuf::from("/a/mix.v2.wav")
        );
    }

    #[test]
    fn progress_is_passed_on_per_percent_and_at_the_end() {
        let mut t = Throttle { last: -1.0 };
        let passed: Vec<f32> = [0.0, 0.001, 0.005, 0.0101, 0.015, 0.5, 0.999, 1.0]
            .into_iter()
            .filter(|&p| t.pass(p))
            .collect();
        assert_eq!(passed, vec![0.0, 0.0101, 0.5, 0.999, 1.0]);
    }
}

#[cfg(test)]
mod arrangement_export_tests {
    use super::*;
    use grooviq_project::{
        Clip, ClipContent, DecodedSamples, Loaded, LoopRegion, PlayMode, PlaylistTrack, Project,
    };
    use std::collections::HashMap;
    #[test]
    fn native_export_selection_reaches_actual_exporter_whole_and_region() {
        let (c, _p) = grooviq_engine::engine(grooviq_engine::EngineConfig {
            sample_rate: 48000.0,
        });
        let mut s = Session::new(Arc::new(std::sync::Mutex::new(c)));
        let mut p = Project::new();
        p.bpm = 120.0;
        p.play_mode = PlayMode::Song;
        p.arrangement.tracks.push(PlaylistTrack {
            id: 1,
            name: "T".into(),
            color: 0,
            mute: false,
        });
        p.arrangement.clips.push(Clip {
            id: 2,
            track: 1,
            name: "Empty".into(),
            start_tick: 0,
            muted: true,
            content: ClipContent::Pattern {
                pattern: 0,
                offset_tick: 0,
                length_ticks: 960,
            },
        });
        p.arrangement.loop_region = Some(LoopRegion {
            start_tick: 240,
            end_tick: 720,
            enabled: true,
        });
        p.next_id = 3;
        let d = tempfile::tempdir().unwrap();
        s.open(
            &d.path().join("song.grooviq"),
            Loaded {
                project: p,
                samples: HashMap::new(),
                warnings: vec![],
            },
            DecodedSamples::default(),
        )
        .unwrap();
        let cancel = std::sync::atomic::AtomicBool::new(false);
        for (region, frames) in [(false, 24000), (true, 12000)] {
            let mut options = ExportOptions {
                max_tail_seconds: 0.0,
                ..Default::default()
            };
            let state = select_export(&s, region, &mut options).unwrap();
            let result = export_wav(
                state,
                &options,
                &d.path()
                    .join(if region { "region.wav" } else { "whole.wav" }),
                &mut |_| {},
                &cancel,
            )
            .unwrap();
            assert_eq!(result.frames, frames);
        }
    }
}
