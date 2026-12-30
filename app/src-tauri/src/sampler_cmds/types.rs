//! Only bounded frame numbers cross as JSON numbers. Slice IDs, revisions
//! and tokens are decimal strings so the webview cannot round a u64.
use grooviq_project::{
    ProjectKey,
    sampler_edit::{
        Accepted, Confidence, KeyHint, Playback, Provenance, SamplerEdit, SliceSettings,
        Suggestions,
    },
    session::{SamplerChange, sampler_trim::TrimView},
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SamplerTarget {
    pub channel: u32,
    pub stamp: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum SamplerMode {
    Whole,
    Slices,
    One { slice: String },
}

impl SamplerMode {
    fn playback(self) -> Result<Playback, String> {
        Ok(match self {
            Self::Whole => Playback::Whole,
            Self::Slices => Playback::Slices,
            Self::One { slice } => Playback::One(number(&slice)?),
        })
    }
}

pub(super) fn number(s: &str) -> Result<u64, String> {
    s.parse::<u64>()
        .ok()
        .filter(|n| n.to_string() == s)
        .ok_or_else(|| "Invalid sampler identifier.".into())
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SamplerSettings {
    slice: String,
    gain: f32,
    cents: i16,
    muted: bool,
    reverse: bool,
    fade_out: u32,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SamplerSlice {
    start: u32,
    trigger: u32,
    key: u8,
    settings: SamplerSettings,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SamplerRecipe {
    mode: SamplerMode,
    start: u32,
    end: u32,
    fade_in: u32,
    fade_out: u32,
    level: f32,
    tempo: Option<SamplerTempo>,
    key: Option<SamplerKey>,
    slices: Vec<SamplerSlice>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum SamplerOrigin {
    LoopTag,
    Filename,
    WholeBars,
    Signal,
    Manual,
}
impl From<Provenance> for SamplerOrigin {
    fn from(value: Provenance) -> Self {
        match value {
            Provenance::LoopTag => Self::LoopTag,
            Provenance::Filename => Self::Filename,
            Provenance::WholeBars => Self::WholeBars,
            Provenance::Signal => Self::Signal,
            Provenance::Manual => Self::Manual,
        }
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum SamplerConfidence {
    High,
    Medium,
    Low,
}
impl From<Confidence> for SamplerConfidence {
    fn from(value: Confidence) -> Self {
        match value {
            Confidence::High => Self::High,
            Confidence::Medium => Self::Medium,
            Confidence::Low => Self::Low,
        }
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SamplerTempo {
    bpm: f32,
    origin: SamplerOrigin,
    confidence: Option<SamplerConfidence>,
}
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SamplerKey {
    root: u8,
    scale: Option<String>,
    origin: SamplerOrigin,
    confidence: Option<SamplerConfidence>,
}

impl From<&SamplerEdit> for SamplerRecipe {
    fn from(edit: &SamplerEdit) -> Self {
        let trim = edit.map.trim_range();
        Self {
            mode: match edit.mode {
                Playback::Whole => SamplerMode::Whole,
                Playback::Slices => SamplerMode::Slices,
                Playback::One(id) => SamplerMode::One {
                    slice: id.to_string(),
                },
            },
            start: trim.start as u32,
            end: trim.end as u32,
            fade_in: edit.fade_in as u32,
            fade_out: edit.fade_out as u32,
            level: edit.level,
            tempo: edit.tempo.as_ref().map(|t| SamplerTempo {
                bpm: t.value,
                origin: t.provenance.into(),
                confidence: None,
            }),
            key: edit.key.as_ref().map(|k| SamplerKey {
                root: k.value.root,
                scale: Some(k.value.scale.clone()),
                origin: k.provenance.into(),
                confidence: None,
            }),
            slices: edit
                .map
                .slices()
                .iter()
                .map(|s| SamplerSlice {
                    start: s.start as u32,
                    trigger: s.trigger().expect("verified trigger") as u32,
                    key: s.key,
                    settings: SamplerSettings {
                        slice: s.id.to_string(),
                        gain: s.settings.gain,
                        cents: s.settings.cents,
                        muted: s.settings.muted,
                        reverse: s.settings.reverse,
                        fade_out: s.settings.fade_out as u32,
                    },
                })
                .collect(),
        }
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SamplerView {
    pub channel: u32,
    pub bpm: f32,
    pub beats: u8,
    pub unit: u8,
    pub name: String,
    pub trim: TrimView,
    pub rate: Option<u32>,
    pub quarantined: bool,
    pub recipe: Option<SamplerRecipe>,
    pub pattern: u32,
    pub revision: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SamplerHit {
    frame: u32,
    strength: f32,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SamplerSuggestions {
    hits: Vec<SamplerHit>,
    omitted: u32,
    tempo: Option<SamplerTempo>,
    key: Option<SamplerKey>,
    shift: Option<i8>,
}

impl SamplerSuggestions {
    pub(super) fn new(s: &Suggestions, project_key: Option<&ProjectKey>) -> Self {
        Self {
            hits: s
                .cuts
                .hits
                .iter()
                .map(|h| SamplerHit {
                    frame: h.frame as u32,
                    strength: h.strength,
                })
                .collect(),
            omitted: s.cuts.omitted as u32,
            tempo: s.tempo.as_ref().map(|t| SamplerTempo {
                bpm: t.value,
                origin: t.provenance.into(),
                confidence: Some(t.confidence.into()),
            }),
            key: s.key.as_ref().map(|k| {
                let (root, scale) = match &k.value {
                    KeyHint::Root(r) => (*r, None),
                    KeyHint::Scale(k) => (k.root, Some(k.scale.clone())),
                };
                SamplerKey {
                    root,
                    scale,
                    origin: k.provenance.into(),
                    confidence: Some(k.confidence.into()),
                }
            }),
            shift: s.key.as_ref().and_then(|k| k.value.shift_to(project_key)),
        }
    }
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum SamplerProposal {
    Cuts,
    Tempo,
    Key,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SamplerAction {
    Recut {
        starts: Vec<u32>,
    },
    RecutAs {
        starts: Vec<u32>,
        mode: SamplerMode,
    },
    MoveCut {
        slice: String,
        frame: u32,
    },
    Triggers {
        frames: Vec<u32>,
    },
    Settings {
        values: Vec<SamplerSettings>,
    },
    Trim {
        start: u32,
        end: u32,
    },
    Playback {
        mode: SamplerMode,
    },
    Fades {
        fade_in: u32,
        fade_out: u32,
    },
    Level {
        gain: f32,
    },
    Tempo {
        bpm: f32,
    },
    ClearTempo,
    Key {
        root: u8,
        scale: String,
    },
    ClearKey,
    Original,
    Accept {
        ticket: String,
        proposal: SamplerProposal,
    },
}

fn frames(values: Vec<u32>) -> Result<Vec<u64>, String> {
    if values.is_empty() || values.len() > 64 {
        return Err("Choose between one and 64 slices.".into());
    }
    Ok(values.into_iter().map(u64::from).collect())
}

impl SamplerAction {
    pub(super) fn change(self, proposal: Option<&Suggestions>) -> Result<SamplerChange, String> {
        use SamplerChange as C;
        Ok(match self {
            Self::Recut { starts } => C::Recut {
                starts: frames(starts)?,
                mode: None,
            },
            Self::RecutAs { starts, mode } => C::Recut {
                starts: frames(starts)?,
                mode: Some(mode.playback()?),
            },
            Self::MoveCut { slice, frame } => C::MoveCut {
                slice: number(&slice)?,
                frame: frame.into(),
            },
            Self::Triggers { frames: values } => C::Triggers(frames(values)?),
            Self::Settings { values } => {
                if values.is_empty() || values.len() > 64 {
                    return Err("Choose between one and 64 slices.".into());
                }
                C::Settings(
                    values
                        .into_iter()
                        .map(|v| {
                            Ok((
                                number(&v.slice)?,
                                SliceSettings {
                                    gain: v.gain,
                                    cents: v.cents,
                                    muted: v.muted,
                                    reverse: v.reverse,
                                    fade_out: v.fade_out.into(),
                                },
                            ))
                        })
                        .collect::<Result<_, String>>()?,
                )
            }
            Self::Trim { start, end } => C::Trim(u64::from(start)..u64::from(end)),
            Self::Playback { mode } => C::Playback(mode.playback()?),
            Self::Fades { fade_in, fade_out } => C::Fades {
                fade_in: fade_in.into(),
                fade_out: fade_out.into(),
            },
            Self::Level { gain } => C::Level(gain),
            Self::Tempo { bpm } => C::Tempo(Some(Accepted {
                value: bpm,
                provenance: Provenance::Manual,
            })),
            Self::ClearTempo => C::Tempo(None),
            Self::Key { root, scale } => C::Key(Some(Accepted {
                value: ProjectKey { root, scale },
                provenance: Provenance::Manual,
            })),
            Self::ClearKey => C::Key(None),
            Self::Original => C::Original,
            Self::Accept {
                proposal: field, ..
            } => {
                let s = proposal.ok_or("Analyse the sound again.")?;
                match field {
                    SamplerProposal::Cuts => {
                        if s.cuts.hits.is_empty() {
                            return Err("No cuts were detected.".into());
                        }
                        C::Recut {
                            starts: s.cuts.starts().collect(),
                            mode: None,
                        }
                    }
                    SamplerProposal::Tempo => {
                        let t = s.tempo.as_ref().ok_or("No tempo was detected.")?;
                        C::Tempo(Some(Accepted {
                            value: t.value,
                            provenance: t.provenance,
                        }))
                    }
                    SamplerProposal::Key => {
                        let k = s.key.as_ref().ok_or("No key was detected.")?;
                        let KeyHint::Scale(value) = &k.value else {
                            return Err("Choose a scale for the detected root.".into());
                        };
                        C::Key(Some(Accepted {
                            value: value.clone(),
                            provenance: k.provenance,
                        }))
                    }
                }
            }
        })
    }
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum SamplerWriteMode {
    Notes,
    Steps,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum SamplerChoice {
    Apply,
    Confirm,
    Discard,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum SamplerAudition {
    Edited,
    Original,
    OriginalKey { key: u8 },
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SamplerRequest {
    View {
        channel: u32,
        /// JSON range: 0 through 2^53 - 1 project replacements.
        #[cfg_attr(feature = "ipc-contract", ts(type = "number"))]
        generation: u64,
    },
    Peaks {
        target: SamplerTarget,
        start: u32,
        end: u32,
        bins: u32,
    },
    Analyse {
        target: SamplerTarget,
        ticket: String,
    },
    PrepareAnalysis {
        target: SamplerTarget,
        one_shot: bool,
    },
    CancelAnalysis {
        target: SamplerTarget,
        ticket: String,
    },
    Plan {
        target: SamplerTarget,
        action: SamplerAction,
    },
    PlanWrite {
        target: SamplerTarget,
        revision: String,
        mode: SamplerWriteMode,
    },
    Apply {
        target: SamplerTarget,
        ticket: String,
        decision: SamplerChoice,
    },
    Write {
        target: SamplerTarget,
        ticket: String,
        decision: SamplerChoice,
    },
    Preview {
        target: SamplerTarget,
        sound: SamplerAudition,
        repeat: bool,
    },
    Stop {
        token: String,
    },
    Progress {
        token: String,
    },
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SamplerResult {
    Current,
    Refused {
        message: String,
    },
    AnalysisReady {
        ticket: String,
    },
    Analysed {
        ticket: String,
        suggestions: SamplerSuggestions,
    },
    Peaks {
        pairs: Vec<[f32; 2]>,
    },
    Planned {
        ticket: String,
        affected_notes: u32,
        recipe: Option<SamplerRecipe>,
    },
    WritePlanned {
        ticket: String,
        replaced_notes: u32,
        added_notes: u32,
        new_channels: u32,
        existing_channels: u32,
        confirmation: Option<String>,
    },
    Applied {
        view: Box<grooviq_project::session::ProjectView>,
    },
    Preview {
        token: String,
        position: Option<f32>,
    },
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SamplerReply {
    pub state: Option<SamplerView>,
    pub result: SamplerResult,
}
