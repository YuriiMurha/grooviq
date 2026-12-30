//! A read-only view of the prepared mixer's delay compensation. All values are frames.
//! Critical means the stage or route lies on a path that sets the total. Tied
//! paths may leave that total unchanged if an effect is removed.
//! Inputs are parallel. Only the waits along one route can be added together.
use grooviq_engine::mixer::{InputId, MixerLatencySnapshot, PdcPoint, SourceId, Tap};
use serde::Serialize;
use std::collections::{HashMap, HashSet};

const INVALID: &str = "The mixer delay plan is unavailable.";

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct MixerDelay {
    pub master_frames: u32,
    pub tracks: Vec<TrackDelay>,
}

#[derive(Debug, Default, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TrackDelay {
    pub track: u32,
    pub input_frames: u32,
    pub output_frames: u32,
    pub effect_frames: u32,
    /// Waiting on the audio chain itself, after its inputs have been aligned.
    pub stage_wait_frames: u32,
    pub critical: bool,
    pub inputs: Vec<InputDelay>,
    pub stages: Vec<StageDelay>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct InputDelay {
    pub source: Input,
    pub arrival_frames: u32,
    pub wait_frames: u32,
    pub critical: bool,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum Input {
    Main(u32),
    Send { id: u32, from: u32 },
    Channel(u32),
    AudioTrack(u32),
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StageDelay {
    pub insert: u32,
    pub arrival_frames: u32,
    pub effect_frames: u32,
    pub wait_frames: u32,
    pub critical: bool,
    pub detectors: Vec<DetectorDelay>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DetectorDelay {
    pub from: u32,
    pub pre: bool,
    pub arrival_frames: u32,
    pub wait_frames: u32,
    pub critical: bool,
}

fn wire(n: u64) -> Result<u32, &'static str> {
    u32::try_from(n).map_err(|_| INVALID)
}

impl MixerDelay {
    /// A legacy direct project has only a dry Master. For a routed project the
    /// planner orders each track's inputs first, then each stage and its detectors.
    pub fn read(snapshot: Option<&MixerLatencySnapshot>) -> Result<Self, &'static str> {
        let Some(snapshot) = snapshot else {
            return Ok(Self {
                master_frames: 0,
                tracks: vec![TrackDelay::default()],
            });
        };
        let plan = snapshot.plan().map_err(|_| INVALID)?;
        let inserts: HashMap<_, _> = snapshot
            .inserts()
            .iter()
            .map(|i| (i.insert, i.frames))
            .collect();
        let sends: HashMap<_, _> = snapshot.sends().iter().map(|s| (s.id, s.from)).collect();
        let mut tracks = Vec::with_capacity(plan.tracks.len());
        let mut delays = plan.delays.into_iter().peekable();
        for arrival in plan.tracks {
            let mut row = TrackDelay {
                track: wire(arrival.track.0)?,
                input_frames: wire(arrival.gather)?,
                output_frames: wire(arrival.tap)?,
                ..Default::default()
            };
            let mut chain = row.input_frames;
            while let Some(delay) = delays.next_if(|d| match d.at {
                PdcPoint::Audible { track, .. }
                | PdcPoint::Stage { track, .. }
                | PdcPoint::Detector { track, .. } => track == arrival.track,
            }) {
                let wait_frames = wire(delay.frames)?;
                match delay.at {
                    PdcPoint::Audible { input, .. } => {
                        let source = match input {
                            InputId::Main(id) => Input::Main(wire(id.0)?),
                            InputId::Send(id) => Input::Send {
                                id: wire(id.0)?,
                                from: wire(sends.get(&id).ok_or(INVALID)?.0)?,
                            },
                            InputId::Source(SourceId::Channel(id)) => Input::Channel(wire(id)?),
                            InputId::Source(SourceId::AudioTrack(id)) => {
                                Input::AudioTrack(wire(id)?)
                            }
                            InputId::Source(SourceId::System(_) | SourceId::Instance(_)) => {
                                continue;
                            }
                            InputId::Sidechain { .. } => return Err(INVALID),
                        };
                        row.inputs.push(InputDelay {
                            source,
                            arrival_frames: row
                                .input_frames
                                .checked_sub(wait_frames)
                                .ok_or(INVALID)?,
                            wait_frames,
                            critical: false,
                        });
                    }
                    PdcPoint::Stage { insert, .. } => {
                        let effect_frames = *inserts.get(&insert).ok_or(INVALID)?;
                        row.stages.push(StageDelay {
                            insert: wire(insert.0)?,
                            arrival_frames: chain,
                            effect_frames,
                            wait_frames,
                            critical: false,
                            detectors: vec![],
                        });
                        // These nonnegative terms are bounded by the admitted track output.
                        chain += wait_frames + effect_frames;
                        row.effect_frames += effect_frames;
                        row.stage_wait_frames += wait_frames;
                    }
                    PdcPoint::Detector { insert, input, .. } => {
                        let InputId::Sidechain { from, tap, .. } = input else {
                            return Err(INVALID);
                        };
                        let stage = row.stages.last_mut().ok_or(INVALID)?;
                        if stage.insert != wire(insert.0)? {
                            return Err(INVALID);
                        }
                        let aligned = stage.arrival_frames + stage.wait_frames;
                        stage.detectors.push(DetectorDelay {
                            from: wire(from.0)?,
                            pre: tap == Tap::PreFader,
                            arrival_frames: aligned.checked_sub(wait_frames).ok_or(INVALID)?,
                            wait_frames,
                            critical: false,
                        });
                    }
                }
            }
            if chain != row.output_frames {
                return Err(INVALID);
            }
            tracks.push(row);
        }
        if delays.next().is_some() {
            return Err(INVALID);
        }
        let master_frames = wire(plan.master_frames)?;
        if master_frames > 0 {
            mark_critical(&mut tracks);
        }
        Ok(Self {
            master_frames,
            tracks,
        })
    }
}

/// Backtrack from Master once in reverse topological order, retaining every tie
/// without enumerating paths. At a late detector, the earlier audio chain stops
/// determining the total. Zero-time roots have no processing delay to explain.
fn mark_critical(tracks: &mut [TrackDelay]) {
    let mut pending = HashSet::from([crate::mixer::MASTER]);
    for track in tracks.iter_mut().rev() {
        if !pending.remove(&track.track) {
            continue;
        }
        track.critical = true;
        let mut audio = true;
        for stage in track.stages.iter_mut().rev() {
            if !audio {
                break;
            }
            stage.critical = true;
            for detector in &mut stage.detectors {
                if detector.wait_frames == 0 && detector.arrival_frames > 0 {
                    detector.critical = true;
                    pending.insert(detector.from);
                }
            }
            audio = stage.wait_frames == 0;
        }
        if audio {
            for input in &mut track.inputs {
                if input.wait_frames == 0
                    && input.arrival_frames > 0
                    && let Input::Main(from) | Input::Send { from, .. } = input.source
                {
                    input.critical = true;
                    pending.insert(from);
                }
            }
        }
    }
}
