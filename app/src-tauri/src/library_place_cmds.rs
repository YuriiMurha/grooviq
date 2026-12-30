//! Preparation owns file work. Only a native ticket crosses the project edit queue.
use crate::{
    arrangement_core::{self, Reply},
    library::{
        Error, Library,
        place::{Preparations, Prepared, Refusal, Target, Ticket},
    },
    library_cmds::{LibraryState, source},
    lock,
    notes_cmds::notes_changed,
};
use grooviq_engine::{MAX_CHANNELS, SampleError};
use grooviq_project::{
    arrangement_edit::ArrangementAck,
    pattern_edit::PatternError,
    session::{
        HistoryHead, PatternSummary, ProjectView, SamplerDecision, Session, SessionError,
        placement::SamplerPlacement,
    },
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, State};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PlacementRequest {
    /// JSON range: 0 through 2^53 - 1 project replacements.
    #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
    generation: u64,
    root: u32,
    revision: String,
    id: String,
    destination: PlacementDestination,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
enum PlacementDestination {
    Append {},
    Swap {
        channel: u32,
        sample_revision: String,
        confirmed: u32,
    },
    Hit {
        pattern: u32,
        step: u32,
    },
    Clip {
        track: u32,
        start_tick: u32,
    },
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum PlacementFailure {
    Library { reason: Error },
    ProjectChanged,
    SamplerChanged,
    ConfirmSwap { notes: u32 },
    PatternChanged,
    TrackChanged,
    RackFull,
    PatternFull,
    TooLarge,
    TooLong { message: String },
    DriveUnresponsive,
    Cancelled,
    Expired,
    InvalidTicket,
    Refused { message: String },
}

impl From<Refusal> for PlacementFailure {
    fn from(reason: Refusal) -> Self {
        match reason {
            Refusal::Library(reason) => Self::Library { reason },
            Refusal::ProjectChanged => Self::ProjectChanged,
            Refusal::PatternChanged => Self::PatternChanged,
            Refusal::TrackChanged => Self::TrackChanged,
            Refusal::TooLarge => Self::TooLarge,
            Refusal::TooLong { seconds, limit } => Self::TooLong {
                message: SampleError::TooLong { seconds, limit }.to_string(),
            },
            Refusal::DriveUnresponsive => Self::DriveUnresponsive,
            Refusal::Cancelled => Self::Cancelled,
            Refusal::Expired => Self::Expired,
            Refusal::InvalidTicket => Self::InvalidTicket,
        }
    }
}

impl From<SessionError> for PlacementFailure {
    fn from(reason: SessionError) -> Self {
        match reason {
            SessionError::ProjectReplaced => Self::ProjectChanged,
            SessionError::StepOutOfRange { .. }
            | SessionError::Pattern(PatternError::UnknownPattern(_)) => Self::PatternChanged,
            SessionError::TooManyChannels => Self::RackFull,
            SessionError::TooManyNotes => Self::PatternFull,
            _ => Self::Refused {
                message: reason.to_string(),
            },
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum PlacementReply {
    Sampler {
        view: Box<ProjectView>,
        pattern: Option<PatternSummary>,
        undo: Option<HistoryHead>,
    },
    Clip {
        arrangement: Box<Reply>,
        undo: Option<HistoryHead>,
    },
}

pub struct PlacementState {
    session: Arc<Mutex<Session>>,
    preparations: Preparations,
}

impl PlacementState {
    pub fn new(session: Arc<Mutex<Session>>) -> Self {
        let preparations = Preparations::new(&lock(&session));
        Self {
            session,
            preparations,
        }
    }

    #[cfg(test)]
    pub(crate) fn preparations(&self) -> &Preparations {
        &self.preparations
    }

    pub fn forget_folder(&self, root: u32) {
        self.preparations.forget_folder(root);
    }

    pub fn clear(&self, ticket: Option<u32>) {
        if let Some(ticket) = ticket {
            self.preparations.cancel(Ticket(ticket));
        } else {
            self.preparations.clear();
        }
    }

    pub(crate) async fn prepare(
        &self,
        library: &Library,
        request: PlacementRequest,
    ) -> Result<u32, PlacementFailure> {
        let source = source(request.root, &request.revision, &request.id).map_err(Refusal::from)?;
        let job = {
            let session = lock(&self.session);
            if request.generation != session.generation() {
                return Err(PlacementFailure::ProjectChanged);
            }
            if matches!(
                request.destination,
                PlacementDestination::Append {} | PlacementDestination::Hit { .. }
            ) && session.project().channels.len() >= MAX_CHANNELS
            {
                return Err(PlacementFailure::RackFull);
            }
            let target = match request.destination {
                PlacementDestination::Append {} => Target::Append,
                PlacementDestination::Swap {
                    channel,
                    sample_revision,
                    confirmed,
                } => {
                    if session.sample_revision(channel) != sample_revision {
                        return Err(PlacementFailure::SamplerChanged);
                    }
                    let stamp = session
                        .sampler_stamp(channel)
                        .map_err(|_| PlacementFailure::SamplerChanged)?;
                    let plan = session.plan_sampler_replacement(&stamp)?;
                    let notes = u32::try_from(plan.affected_notes())
                        .map_err(|_| PlacementFailure::TooLarge)?;
                    if notes != 0 && confirmed == 0 {
                        return Err(PlacementFailure::ConfirmSwap { notes });
                    }
                    if confirmed != notes {
                        return Err(PlacementFailure::SamplerChanged);
                    }
                    Target::Swap {
                        channel,
                        stamp,
                        confirmed,
                    }
                }
                PlacementDestination::Hit { pattern, step } => {
                    if !session
                        .project()
                        .patterns
                        .iter()
                        .any(|p| p.id == pattern && step < p.steps)
                    {
                        return Err(PlacementFailure::PatternChanged);
                    }
                    Target::Hit { pattern, step }
                }
                PlacementDestination::Clip { track, start_tick } => {
                    if !has_track(&session, track) {
                        return Err(PlacementFailure::TrackChanged);
                    }
                    Target::Clip {
                        track,
                        start_tick: start_tick.into(),
                    }
                }
            };
            self.preparations
                .begin(library, request.generation, source, target)?
        };
        Ok(job.prepare().await?.0)
    }

    pub(crate) fn commit(
        &self,
        library: &Library,
        ticket: u32,
        notify: impl FnOnce(u32, u32),
    ) -> Result<PlacementReply, PlacementFailure> {
        let mut session = lock(&self.session);
        let before = session.notes_revision();
        let generation = session.generation();
        let applied = self.preparations.publish(
            library,
            generation,
            Ticket(ticket),
            |target, media| apply(&mut session, target, media),
        )??;
        // Capture the same history entry before another edit can take its place.
        // Reply construction and notification never hold the library grant lock.
        let undo = session.history_head(true);
        let reply = match applied {
            Applied::Sampler(SamplerPlacement { view, pattern }) => PlacementReply::Sampler {
                view: Box::new(view),
                pattern,
                undo,
            },
            Applied::Clip(ack) => PlacementReply::Clip {
                arrangement: Box::new(arrangement_core::reply(&session, Ok(ack), None)),
                undo,
            },
        };
        let after = session.notes_revision();
        drop(session);
        if before != after {
            notify(before, after);
        }
        Ok(reply)
    }
}

fn has_track(session: &Session, track: u32) -> bool {
    session
        .project()
        .arrangement
        .tracks
        .iter()
        .any(|t| t.id == track)
}

enum Applied {
    Sampler(SamplerPlacement),
    Clip(ArrangementAck),
}

fn apply(
    session: &mut Session,
    target: Target,
    media: Prepared,
) -> Result<Applied, PlacementFailure> {
    let generation = session.generation();
    let now = Instant::now();
    match (target, media) {
        (Target::Clip { track, start_tick }, Prepared::Clip(clip)) => {
            if !has_track(session, track) {
                return Err(PlacementFailure::TrackChanged);
            }
            session
                .place_clip(generation, track, start_tick, clip, now)
                .map(Applied::Clip)
                .map_err(|message| PlacementFailure::Refused { message })
        }
        (target, Prepared::Sampler { file, sample }) => {
            let hit = match target {
                Target::Swap {
                    channel,
                    stamp,
                    confirmed,
                } => {
                    if session.sampler_stamp(channel).as_ref().ok() != Some(&stamp) {
                        return Err(PlacementFailure::SamplerChanged);
                    }
                    let plan = session.plan_sampler_replacement(&stamp)?;
                    if plan.affected_notes() != confirmed as usize {
                        return Err(PlacementFailure::SamplerChanged);
                    }
                    let decision = if confirmed == 0 {
                        SamplerDecision::Apply
                    } else {
                        SamplerDecision::Confirm
                    };
                    let path = std::path::PathBuf::from(&file.name);
                    let view =
                        session.replace_sampler_sound(plan, decision, &path, file, sample, now)?;
                    return Ok(Applied::Sampler(SamplerPlacement {
                        view,
                        pattern: None,
                    }));
                }
                Target::Append => None,
                Target::Hit { pattern, step } => Some((pattern, step)),
                Target::Clip { .. } => return Err(PlacementFailure::InvalidTicket),
            };
            Ok(Applied::Sampler(
                session.place_sampler(generation, file, sample, hit, now)?,
            ))
        }
        _ => Err(PlacementFailure::InvalidTicket),
    }
}

#[tauri::command]
pub async fn library_prepare_placement(
    state: State<'_, PlacementState>,
    folders: State<'_, Arc<LibraryState>>,
    request: PlacementRequest,
) -> Result<u32, PlacementFailure> {
    state
        .prepare(folders.loaded().map_err(Refusal::from)?, request)
        .await
}

#[tauri::command]
pub async fn library_commit_placement(
    app: AppHandle,
    state: State<'_, PlacementState>,
    folders: State<'_, Arc<LibraryState>>,
    ticket: u32,
) -> Result<PlacementReply, PlacementFailure> {
    state.commit(
        folders.loaded().map_err(Refusal::from)?,
        ticket,
        |before, after| notes_changed(&app, before, after),
    )
}

#[tauri::command]
pub async fn library_clear_placement(
    state: State<'_, PlacementState>,
    ticket: Option<u32>,
) -> Result<(), String> {
    state.clear(ticket);
    Ok(())
}
