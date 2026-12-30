//! Arrangement command behavior shared by Tauri and the offline media replay.
use crate::lock;
use grooviq_project::{
    AudioAsset, AutomationTarget, Clip, ClipContent, LoopRegion, PlayMode, PlaylistTrack,
    arrangement::CurvePoints,
    arrangement_edit::{self, ArrangementAck, HistoryEffect},
    audio_assets::{AssetError, AudioAssets},
    session::{MediaTarget, Session},
};
use serde::Serialize;
use std::{path::PathBuf, sync::Mutex, time::Instant};

#[derive(Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum ArrangementStatus {
    Applied,
    Refused,
}

#[derive(Serialize)]
#[cfg_attr(
    feature = "ipc-contract",
    derive(ts_rs::TS),
    ts(rename = "ArrangementReply")
)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    patch: Option<Box<ClipPatch>>,
    pub(crate) status: ArrangementStatus,
    /// JSON range: 0 through 2^53 - 1 project replacements in a JS session.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    pub(crate) generation: u64,
    /// JSON range: 0 through 2^53 - 1 arrangement changes.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    pub(crate) revision: u64,
    /// JSON range: null or an issued request in 1 through 2^53 - 1.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number | null"))]
    pub(crate) request: Option<u64>,
    pub(crate) created_ids: Vec<u32>,
    pub(crate) changed: bool,
    pub(crate) reload: bool,
    pub(crate) message: Option<String>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
struct MediaRequestId(
    /// JSON range: 1 through 2^53 - 1 for an issued request.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    u64,
);

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ArrangementPage {
    /// JSON range: 0 through 2^53 - 1 project replacements in a JS session.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    generation: u64,
    /// JSON range: 0 through 2^53 - 1 arrangement changes.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    revision: u64,
    /// JSON range: 0 through 2^53 - 1 for a caller's page offset, echoed even past the end.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    offset: usize,
    /// JSON range: 0 through MAX_CLIPS (100,000).
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    total: usize,
    clips: Vec<ClipSummary>,
    tracks: Vec<PlaylistTrack>,
    #[serde(serialize_with = "serialize_json_numbers")]
    audio_assets: Vec<AudioAssetView>,
    loop_region: Option<LoopRegion>,
    play_mode: PlayMode,
    song_error: Option<String>,
    pending_requests: Vec<MediaRequestId>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
struct AudioAssetView {
    #[serde(flatten)]
    asset: AudioAsset,
    /// True when this session has no decoded buffer for the asset.
    missing: bool,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ClipSummary {
    id: u32,
    track: u32,
    name: String,
    /// JSON range: 0 through MAX_SONG_TICKS - 1.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    start_tick: u64,
    muted: bool,
    content: ClipSummaryContent,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum ClipSummaryContent {
    Pattern {
        pattern: u32,
        offset_tick: u32,
        /// JSON range: 1 through MAX_SONG_TICKS.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        length_ticks: u64,
    },
    Audio {
        asset: u32,
        /// JSON range: 0 through the asset frame count (at most 230,400,000).
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        source_start: u64,
        /// JSON range: 1 through the asset frame count (at most 230,400,000).
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        source_end: u64,
        gain: f64,
        reverse: bool,
        /// JSON range: 0 through the trimmed frame count.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        fade_in: u64,
        /// JSON range: 0 through the trimmed frame count.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        fade_out: u64,
    },
    Automation {
        target: AutomationTarget,
        priority: u32,
        offset_tick: u32,
        /// JSON range: 1 through MAX_SONG_TICKS.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        length_ticks: u64,
        /// JSON range: 0 through MAX_AUTOMATION_POINTS (16,384).
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        point_count: usize,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        source_id: Option<u32>,
    },
}

impl From<&Clip> for ClipSummary {
    fn from(clip: &Clip) -> Self {
        let content = match &clip.content {
            ClipContent::Pattern {
                pattern,
                offset_tick,
                length_ticks,
            } => ClipSummaryContent::Pattern {
                pattern: *pattern,
                offset_tick: *offset_tick,
                length_ticks: *length_ticks,
            },
            ClipContent::Audio {
                asset,
                source_start,
                source_end,
                gain,
                reverse,
                fade_in,
                fade_out,
            } => ClipSummaryContent::Audio {
                asset: *asset,
                source_start: *source_start,
                source_end: *source_end,
                gain: f64::from(*gain),
                reverse: *reverse,
                fade_in: *fade_in,
                fade_out: *fade_out,
            },
            ClipContent::Automation {
                target,
                priority,
                offset_tick,
                length_ticks,
                points,
            } => ClipSummaryContent::Automation {
                target: target.clone(),
                priority: *priority,
                offset_tick: *offset_tick,
                length_ticks: *length_ticks,
                point_count: points.len(),
                source_id: points.source_id(),
            },
        };
        Self {
            id: clip.id,
            track: clip.track,
            name: clip.name.clone(),
            start_tick: clip.start_tick,
            muted: clip.muted,
            content,
        }
    }
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ArrangementCurve {
    /// JSON range: 0 through 2^53 - 1 project replacements in a JS session.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    generation: u64,
    /// JSON range: 0 through 2^53 - 1 arrangement changes.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    revision: u64,
    clip: u32,
    #[serde(serialize_with = "serialize_json_numbers")]
    points: CurvePoints,
}

// The former Value replies widened f32 data to f64 before writing JSON.
fn serialize_json_numbers<S: serde::Serializer>(
    value: &impl Serialize,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    serde_json::to_value(value)
        .map_err(serde::ser::Error::custom)?
        .serialize(serializer)
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ProjectHistoryReply {
    Applied {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        applied_token: Option<String>,
        /// JSON range: 0 through 2^53 - 1 project replacements in a JS session.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        generation: u64,
        /// JSON range: 0 through 2^53 - 1 arrangement changes.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        revision: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        pattern: Option<u32>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        channel: Option<u32>,
        effect: HistoryEffect,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        patch: Option<Box<ClipPatch>>,
    },
    Refused {
        /// JSON range: 0 through 2^53 - 1 project replacements in a JS session.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        generation: u64,
        /// JSON range: 0 through 2^53 - 1 arrangement changes.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        revision: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        reason: Option<HistoryRefusalReason>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ipc-contract", ts(optional))]
        token: Option<String>,
        message: String,
        #[cfg_attr(feature = "ipc-contract", ts(type = "true"))]
        reload: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum HistoryRefusalReason {
    RecordingSettling,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ClipPatchRow {
    index: u32,
    previous_id: Option<u32>,
    replacement: Option<ClipSummary>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ClipPatch {
    /// JSON range: 0 through 2^53 - 1 project replacements.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    base_generation: u64,
    /// JSON range: 0 through 2^53 - 1 arrangement changes.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    base_revision: u64,
    previous_total: u32,
    total: u32,
    rows: Vec<ClipPatchRow>,
    view: grooviq_project::session::ProjectView,
    song_error: Option<String>,
    pending_requests: Vec<MediaRequestId>,
    warnings: Vec<String>,
}

fn clip_patch(
    s: &Session,
    change: Option<arrangement_edit::ClipRowChange>,
) -> Option<Box<ClipPatch>> {
    let change = change?;
    let stamp = s.arrangement_version();
    if stamp.generation != change.base.generation
        || stamp.revision != change.base.revision.checked_add(1)?
    {
        return None;
    }
    let clips = &s.project().arrangement.clips;
    let replacement = match change.replacement_id {
        Some(id) => Some(ClipSummary::from(
            clips.get(change.index).filter(|c| c.id == id)?,
        )),
        None => None,
    };
    Some(Box::new(ClipPatch {
        base_generation: change.base.generation,
        base_revision: change.base.revision,
        previous_total: change.previous_total.try_into().ok()?,
        total: clips.len().try_into().ok()?,
        rows: vec![ClipPatchRow {
            index: change.index.try_into().ok()?,
            previous_id: change.previous_id,
            replacement,
        }],
        view: s.view(),
        song_error: s.song_error().map(str::to_owned),
        pending_requests: s
            .pending_media_requests()
            .into_iter()
            .map(MediaRequestId)
            .collect(),
        warnings: s.media_warnings(),
    }))
}

pub(crate) fn reply(
    s: &Session,
    result: Result<ArrangementAck, String>,
    request: Option<u64>,
) -> Reply {
    let stamp = s.arrangement_version();
    match result {
        Ok(ack) => Reply {
            patch: clip_patch(s, ack.clip_change),
            status: ArrangementStatus::Applied,
            generation: stamp.generation,
            revision: stamp.revision,
            request,
            created_ids: ack.created_ids,
            changed: ack.changed,
            reload: false,
            message: None,
            warnings: s.media_warnings(),
        },
        Err(message) => Reply {
            patch: None,
            status: ArrangementStatus::Refused,
            generation: stamp.generation,
            revision: stamp.revision,
            request,
            created_ids: vec![],
            changed: false,
            reload: true,
            message: Some(message),
            warnings: s.media_warnings(),
        },
    }
}
/// No curve arrays in paginated summaries or mutation replies.
pub fn arrangement_view(
    session: &Mutex<Session>,
    offset: usize,
    limit: usize,
) -> Result<ArrangementPage, String> {
    if limit == 0 || limit > 1024 {
        return Err("Read 1..1024 clips per page".into());
    }
    let s = lock(session);
    let p = s.project();
    let arrangement = &p.arrangement;
    let stamp = s.arrangement_version();
    Ok(ArrangementPage {
        generation: stamp.generation,
        revision: stamp.revision,
        offset,
        total: arrangement.clips.len(),
        clips: arrangement
            .clips
            .iter()
            .skip(offset)
            .take(limit)
            .map(ClipSummary::from)
            .collect(),
        tracks: arrangement.tracks.clone(),
        audio_assets: arrangement
            .audio_assets
            .iter()
            .map(|asset| AudioAssetView {
                asset: asset.clone(),
                missing: !s.has_decoded_audio_asset(asset.id),
            })
            .collect(),
        loop_region: arrangement.loop_region.clone(),
        play_mode: p.play_mode,
        song_error: s.song_error().map(str::to_owned),
        pending_requests: s
            .pending_media_requests()
            .into_iter()
            .map(MediaRequestId)
            .collect(),
        warnings: s.media_warnings(),
    })
}

pub fn arrangement_curve(
    session: &Mutex<Session>,
    generation: u64,
    revision: u64,
    clip: u32,
) -> Result<ArrangementCurve, String> {
    let s = lock(session);
    let stamp = s.arrangement_version();
    if (generation, revision) != (stamp.generation, stamp.revision) {
        return Err("Stale curve request; reload".into());
    }
    let c = s
        .project()
        .arrangement
        .clips
        .iter()
        .find(|c| c.id == clip)
        .ok_or("Unknown clip")?;
    if let ClipContent::Automation { points, .. } = &c.content {
        Ok(ArrangementCurve {
            generation,
            revision,
            clip,
            points: points.clone(),
        })
    } else {
        Err("Not an automation clip".into())
    }
}
pub fn arrangement_edit(
    session: &Mutex<Session>,
    generation: u64,
    revision: u64,
    edits_json: &str,
) -> Reply {
    let ops = arrangement_edit::parse_batch(edits_json);
    let mut s = lock(session);
    let result = ops.and_then(|ops| {
        s.edit_arrangement(generation, revision, ops, Instant::now())
            .map_err(|e| e.message)
    });
    reply(&s, result, None)
}
pub fn arrangement_history(
    session: &Mutex<Session>,
    generation: u64,
    revision: u64,
    undo: bool,
) -> ProjectHistoryReply {
    let mut s = lock(session);
    let result = s.step_project_history(generation, revision, undo, Instant::now());
    history_reply(&s, undo, result)
}

pub fn step_history_head(
    session: &Mutex<Session>,
    generation: u64,
    undo: bool,
    token: &str,
) -> ProjectHistoryReply {
    let mut s = lock(session);
    let result = s.step_history_head(generation, undo, token, Instant::now());
    history_reply(&s, undo, result)
}

fn history_reply(
    s: &Session,
    undo: bool,
    result: Result<arrangement_edit::HistoryAck, arrangement_edit::ArrangementRefusal>,
) -> ProjectHistoryReply {
    match result {
        Ok(ack) => ProjectHistoryReply::Applied {
            applied_token: ack.applied_token,
            patch: clip_patch(s, ack.clip_change),
            generation: ack.state.generation,
            revision: ack.state.revision,
            effect: ack.effect,
            pattern: ack.pattern,
            channel: ack.channel,
        },
        Err(e) => {
            // The session has already disarmed recording, but its final poll cannot
            // run until we release this lock. Pin the action before that poll.
            let token = (e.message
                == grooviq_project::session::SessionError::RecordingSettling.to_string())
            .then(|| s.history_head(undo))
            .flatten()
            .map(|head| head.token);
            ProjectHistoryReply::Refused {
                generation: e.state.generation,
                revision: e.state.revision,
                reason: token
                    .as_ref()
                    .map(|_| HistoryRefusalReason::RecordingSettling),
                token,
                message: e.message,
                reload: true,
            }
        }
    }
}

pub(crate) fn submit_media(
    session: &std::sync::Mutex<Session>,
    assets: &grooviq_project::audio_assets::AudioAssets,
    intent: &grooviq_project::session::MediaIntent,
    file: grooviq_project::SampleFile,
) -> Result<grooviq_project::audio_assets::AssetRequest, String> {
    let mut s = lock(session);
    s.check_media_intent(intent)?;
    let request = assets
        .submit_cancellable(
            0,
            intent.key(),
            intent.request(),
            file,
            intent.cancellation(),
        )
        .map_err(|e| match e {
            AssetError::WorkerFailed => {
                "Couldn't read audio files. Save and restart Grooviq. Nothing was changed.".into()
            }
            _ => format!("Media preparation refused: {e:?}"),
        })?;
    if let Err(e) = s.accept_media_request(intent) {
        request.cancel();
        return Err(e);
    }
    Ok(request)
}
pub(crate) fn publish_received(
    s: &mut Session,
    intent: &grooviq_project::session::MediaIntent,
    prepared: std::sync::Arc<grooviq_project::audio_assets::PreparedAudio>,
) -> Result<ArrangementAck, String> {
    s.publish_media(intent, prepared, Instant::now())
}
pub async fn prepare_media(
    session: &Mutex<Session>,
    assets: &AudioAssets,
    generation: u64,
    revision: u64,
    target: MediaTarget,
    path: String,
    ticket: u64,
) -> Reply {
    let (intent, budget) = {
        let mut s = lock(session);
        let intent = match s.media_intent(generation, revision, target) {
            Ok(intent) => intent,
            Err(e) => return reply(&s, Err(e), None),
        };
        if let Err(e) = s.register_media_ticket(ticket, &intent) {
            return reply(&s, Err(e), None);
        }
        (intent, s.media_budget())
    };
    #[cfg(test)]
    let (read_gate, admission_gate) = media_test_gate::take();
    let prepared = async {
        let path = PathBuf::from(path);
        let file = tauri::async_runtime::spawn_blocking(move || {
            #[cfg(test)]
            media_test_gate::hold(read_gate);
            grooviq_project::read_sample_file_budgeted(&path, &budget).map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())??;
        let name = file.name.clone();
        let request = submit_media(session, assets, &intent, file)?;
        tauri::async_runtime::spawn_blocking(move || {
            #[cfg(test)]
            media_test_gate::hold(admission_gate);
            request.receive()
        })
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| match e {
            AssetError::WorkerFailed => format!(
                "Couldn't read {}. Nothing was changed.",
                crate::library::display(&name)
            ),
            _ => format!("Media preparation failed: {e:?}"),
        })
    }
    .await;
    let mut s = lock(session);
    let result = prepared.and_then(|prepared| publish_received(&mut s, &intent, prepared));
    if result.is_err() {
        s.cancel_media_request(intent.request());
    }
    // Identity-checked: a replacement may have cleared this ticket and a new import reused it.
    s.release_media_ticket(ticket, &intent);
    reply(&s, result, Some(intent.request()))
}

pub fn audio_cancel(session: &Mutex<Session>, request: u64) -> bool {
    lock(session).cancel_media_request(request)
}

pub fn audio_cancel_ticket(session: &Mutex<Session>, ticket: u64) -> bool {
    lock(session).cancel_media_ticket(ticket)
}

pub async fn arrangement_waveform(
    session: &Mutex<Session>,
    generation: u64,
    asset: u32,
    request: u64,
    start: usize,
    end: usize,
    bins: usize,
) -> Result<Vec<u8>, String> {
    let (sample, peaks) = lock(session).waveform_source(generation, asset)?;
    if start >= end || end > sample.len() || bins == 0 || bins > 16384 || bins > end - start {
        return Err("Invalid waveform range or bin count".into());
    }
    if generation > 9_007_199_254_740_991 || request > 9_007_199_254_740_991 {
        return Err("Invalid waveform identity".into());
    }
    let budget = lock(session).media_budget();
    let identity = sample.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let peaks = if let Some(peaks) = peaks {
            peaks
        } else {
            grooviq_engine::waveform::PeakPyramid::budgeted(sample, &budget)?
        };
        peaks
            .encode(generation, request, asset, start, end, bins)
            .map_err(|_| "Invalid waveform range or bins".to_string())
    })
    .await
    .map_err(|e| e.to_string())??;
    let current = lock(session).waveform_source(generation, asset)?.0;
    if !std::sync::Arc::ptr_eq(&identity, &current) {
        return Err("Waveform source replaced; reload".into());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_project::SampleRef;

    #[test]
    fn arrangement_page_widens_audio_numbers_before_serializing() {
        let clip = Clip {
            id: 3,
            track: 1,
            name: "Audio".into(),
            start_tick: 0,
            muted: false,
            content: ClipContent::Audio {
                asset: 2,
                source_start: 0,
                source_end: 48_000,
                gain: 0.1,
                reverse: false,
                fade_in: 0,
                fade_out: 0,
            },
        };
        let page = ArrangementPage {
            generation: 1,
            revision: 1,
            offset: 0,
            total: 1,
            clips: vec![ClipSummary::from(&clip)],
            tracks: vec![],
            audio_assets: vec![AudioAssetView {
                asset: AudioAsset {
                    id: 2,
                    sample: SampleRef {
                        path: "audio.wav".into(),
                        file: None,
                    },
                    source_rate: 48_000,
                    source_frames: 48_000,
                    original_tempo: Some(0.1),
                    original_key: None,
                },
                missing: false,
            }],
            loop_region: None,
            play_mode: PlayMode::Song,
            song_error: None,
            pending_requests: vec![],
            warnings: vec![],
        };
        let wire = serde_json::to_string(&page).unwrap();
        let widened = serde_json::to_string(&f64::from(0.1_f32)).unwrap();
        for field in ["gain", "originalTempo"] {
            assert!(wire.contains(&format!("\"{field}\":{widened},")), "{wire}");
        }
    }
}

#[cfg(test)]
pub(crate) mod media_test_gate {
    use std::{cell::Cell, sync::mpsc, time::Duration};

    pub const TIMEOUT: Duration = Duration::from_secs(30);

    #[derive(Clone, Copy, PartialEq, Eq)]
    pub enum Stage {
        Read,
        Admitted,
    }

    pub struct Gate {
        pub stage: Stage,
        pub arrived: mpsc::Sender<()>,
        pub proceed: mpsc::Receiver<()>,
    }

    thread_local! {
        // The caller installs a one-shot gate before polling prepare_media on its own thread.
        pub static GATE: Cell<Option<Gate>> = const { Cell::new(None) };
    }

    pub(super) fn take() -> (Option<Gate>, Option<Gate>) {
        let gate = GATE.take();
        match gate.as_ref().map(|gate| gate.stage) {
            Some(Stage::Read) => (gate, None),
            Some(Stage::Admitted) => (None, gate),
            None => (None, None),
        }
    }

    pub(super) fn hold(gate: Option<Gate>) {
        if let Some(gate) = gate {
            gate.arrived.send(()).expect("test stopped before gate");
            gate.proceed
                .recv_timeout(TIMEOUT)
                .expect("test did not resume import");
        }
    }
}
