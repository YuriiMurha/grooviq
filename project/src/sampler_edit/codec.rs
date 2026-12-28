use super::{Provenance, Slice, SliceMap};
use crate::{Project, ProjectKey, SCALES, SampleFile, SampleFiles, model::BPM, reading::Named};
use grooviq_dsp::sampler::{KeyMode, Region, RegionBank, SampleBuf};
use grooviq_engine::{InstrumentKind, MAX_CHANNELS};
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    ops::Range,
    sync::Arc,
};

const RECIPE_VERSION: u32 = 1;
const MAX_RECIPE_BYTES: usize = 32 * 1024;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SourceIdentity {
    pub sha256: [u8; 32],
    pub rate: u32,
    pub frames: u64,
    /// The decoder exposes two planes, including for a mono source.
    pub channels: u8,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SliceSettings {
    pub gain: f32,
    pub cents: i16,
    pub muted: bool,
    pub reverse: bool,
    pub fade_out: u64,
}

impl Default for SliceSettings {
    fn default() -> Self {
        Self {
            gain: 1.,
            cents: 0,
            muted: false,
            reverse: false,
            fade_out: 0,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Playback {
    Whole,
    Slices,
    One(u64),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Accepted<T> {
    pub value: T,
    pub provenance: Provenance,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SamplerEdit {
    version: u32,
    #[serde(deserialize_with = "crate::reading::named")]
    pub source: SourceIdentity,
    #[serde(deserialize_with = "restore_map")]
    pub map: SliceMap<SliceSettings>,
    pub mode: Playback,
    pub fade_in: u64,
    pub fade_out: u64,
    pub level: f32,
    #[serde(default, deserialize_with = "crate::reading::named_option")]
    pub tempo: Option<Accepted<f32>>,
    #[serde(default, deserialize_with = "crate::reading::named_option")]
    pub key: Option<Accepted<ProjectKey>>,
    /// Absolute Off-mode trigger frames. The original duration fixes the final edge.
    #[serde(deserialize_with = "bounded_list")]
    pub triggers: Vec<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditError {
    Source,
    Version,
    Bounds,
    Settings,
    Capacity,
}

fn bounded_list<'de, D: Deserializer<'de>, T: Deserialize<'de>>(d: D) -> Result<Vec<T>, D::Error> {
    struct Items<T>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>> Visitor<'de> for Items<T> {
        type Value = Vec<T>;
        fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
            f.write_str("at most 64 items")
        }
        fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            let mut out = Vec::new();
            while out.len() < 64 {
                let Some(item) = seq.next_element()? else {
                    return Ok(out);
                };
                out.push(item);
            }
            if seq.next_element::<de::IgnoredAny>()?.is_some() {
                return Err(de::Error::custom("too many slices"));
            }
            Ok(out)
        }
    }
    d.deserialize_seq(Items(std::marker::PhantomData))
}

fn restore_map<'de, D: Deserializer<'de>>(d: D) -> Result<SliceMap<SliceSettings>, D::Error> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Saved {
        frames: u64,
        #[serde(deserialize_with = "crate::reading::named")]
        trim: Range<u64>,
        next_id: u64,
        #[serde(deserialize_with = "bounded_list")]
        slices: Vec<Named<Slice<SliceSettings>>>,
    }
    let saved: Saved = crate::reading::named(d)?;
    SliceMap::restore(
        saved.frames,
        saved.trim,
        saved.slices.into_iter().map(|n| n.0).collect(),
        saved.next_id,
    )
    .map_err(|_| de::Error::custom("invalid slice map"))
}

impl SamplerEdit {
    pub fn new(file: &SampleFile, rate: u32, frames: u64) -> Result<Self, EditError> {
        if !(8000..=384000).contains(&rate) || frames == 0 || frames > u64::from(rate) * 600 {
            return Err(EditError::Source);
        }
        Ok(Self {
            version: RECIPE_VERSION,
            source: SourceIdentity {
                sha256: Sha256::digest(&*file.bytes).into(),
                rate,
                frames,
                channels: 2,
            },
            map: SliceMap::new(frames, SliceSettings::default()).map_err(|_| EditError::Bounds)?,
            mode: Playback::Whole,
            fade_in: 0,
            fade_out: 0,
            level: 1.,
            tempo: None,
            key: None,
            triggers: vec![0],
        })
    }

    /// Unchanged Whole joins and all triggered modes borrow the decoded PCM.
    pub(crate) fn buffer_bytes(&self) -> usize {
        if self.mode == Playback::Whole
            && self.map.slices().iter().enumerate().any(|(i, s)| {
                self.triggers.get(i) != Some(&s.start) || s.settings != SliceSettings::default()
            })
        {
            (self.map.frames() as usize).saturating_mul(size_of::<[f32; 2]>())
        } else {
            0
        }
    }

    fn validate(&self) -> Result<(), EditError> {
        if self.version != RECIPE_VERSION {
            return Err(EditError::Version);
        }
        let SourceIdentity {
            rate,
            frames,
            channels,
            ..
        } = self.source;
        if !(8000..=384000).contains(&rate)
            || channels != 2
            || frames == 0
            || frames > u64::from(rate) * 600
            || frames != self.map.frames()
        {
            return Err(EditError::Source);
        }
        if self.buffer_bytes() > grooviq_engine::media_budget::ORIGINAL_BYTES {
            return Err(EditError::Capacity);
        }
        let slots = self.map.slices();
        if self.triggers.len() != slots.len()
            || self.triggers.first() != Some(&0)
            || self.triggers.windows(2).any(|p| p[0] >= p[1])
            || self.triggers.last().is_none_or(|&n| n >= frames)
            || self.fade_in > frames
            || self.fade_out > frames
            || matches!(self.mode, Playback::One(id) if !slots.iter().any(|s| s.id == id))
        {
            return Err(EditError::Bounds);
        }
        if !self.level.is_finite()
            || self.level <= 0.
            || self
                .tempo
                .as_ref()
                .is_some_and(|t| !(BPM.0..=BPM.1).contains(&t.value))
            || self.key.as_ref().is_some_and(|k| {
                k.value.root >= 12 || !SCALES.iter().any(|(name, _)| *name == k.value.scale)
            })
        {
            return Err(EditError::Settings);
        }
        for (i, s) in slots.iter().enumerate() {
            let end = slots.get(i + 1).map_or(frames, |next| next.start);
            let v = &s.settings;
            if !(-1200..=1200).contains(&v.cents)
                || !(0.0..=grooviq_dsp::db_to_gain(6.)).contains(&v.gain)
                || !(v.gain * self.level).is_finite()
                || v.fade_out > end - s.start
            {
                return Err(EditError::Settings);
            }
        }
        Ok(())
    }

    fn matches_audio(&self, pcm: &SampleBuf) -> bool {
        pcm.rate == self.source.rate as f32
            && pcm.len() as u64 == self.source.frames
            && pcm.r.len() == pcm.len()
    }
}

pub fn compile_edit(edit: &SamplerEdit, source: Arc<SampleBuf>) -> Result<RegionBank, EditError> {
    edit.validate()?;
    if !edit.matches_audio(&source) {
        return Err(EditError::Source);
    }
    let mode = match edit.mode {
        Playback::Slices => KeyMode::Slices,
        Playback::One(id) => KeyMode::One(id),
        Playback::Whole => KeyMode::Whole,
    };
    let slots = edit.map.slices();
    let regions: Vec<_> = slots
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let end = slots.get(i + 1).map_or(edit.source.frames, |n| n.start);
            let next = edit
                .triggers
                .get(i + 1)
                .copied()
                .unwrap_or(edit.source.frames);
            let v = &s.settings;
            Region {
                slot_frames: (next - edit.triggers[i]) as usize,
                cents: v.cents,
                gain: v.gain,
                muted: v.muted,
                reverse: v.reverse,
                fade_out: v.fade_out as usize,
                ..Region::new(s.id, s.key, s.start as usize..end as usize)
            }
        })
        .collect();
    RegionBank::prepare(
        source,
        &regions,
        mode,
        edit.fade_in as usize,
        edit.fade_out as usize,
        edit.level,
    )
    .map_err(|_| EditError::Capacity)
}

/// An absent key means legacy playback. A present but invalid recipe must
/// never silently turn into the original sound or replace the recoverable file.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(transparent)]
pub struct SamplerEdits(BTreeMap<u32, Option<Box<SamplerEdit>>>);

impl SamplerEdits {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn insert(&mut self, channel: u32, edit: SamplerEdit) {
        self.0.insert(channel, Some(Box::new(edit)));
    }
    pub fn get(&self, channel: u32) -> Option<&SamplerEdit> {
        self.0.get(&channel)?.as_deref()
    }
    pub fn quarantined(&self, channel: u32) -> bool {
        matches!(self.0.get(&channel), Some(None))
    }
    pub fn has_quarantine(&self) -> bool {
        self.0.values().any(Option::is_none)
    }
    pub fn remove(&mut self, channel: u32) {
        self.0.remove(&channel);
    }
    pub(crate) fn quarantine_all(channels: impl Iterator<Item = u32>) -> Self {
        Self(channels.map(|id| (id, None)).collect())
    }

    pub(crate) fn check_decoded(
        &mut self,
        decoded: &HashMap<u32, Arc<SampleBuf>>,
        warnings: &mut Vec<String>,
    ) {
        for (&id, entry) in &mut self.0 {
            if let Some(edit) = entry
                && decoded.get(&id).is_none_or(|pcm| !edit.matches_audio(pcm))
            {
                *entry = None;
                warnings.push(format!(
                    "Sampler {id} is silent because its audio does not match the saved edit."
                ));
            }
        }
    }
}

impl Project {
    fn invalid_sampler_edits(&self, files: &SampleFiles) -> Vec<u32> {
        let mut bad = Vec::new();
        let mut remaining = grooviq_engine::media_budget::MEDIA_BYTES;
        let mut hashes = HashMap::new();
        for (&id, entry) in &self.sampler_edits.0 {
            let valid = entry.as_ref().is_some_and(|edit| {
                edit.validate().is_ok()
                    && edit.buffer_bytes() <= remaining
                    && self.channels.iter().any(|c| {
                        c.id == id && c.instrument == InstrumentKind::Sampler && c.sample.is_some()
                    })
                    && files.get(&id).is_some_and(|file| {
                        let digest = hashes
                            .entry(Arc::as_ptr(&file.bytes))
                            .or_insert_with(|| <[u8; 32]>::from(Sha256::digest(&*file.bytes)));
                        *digest == edit.source.sha256
                    })
            });
            if !valid {
                bad.push(id);
            } else if let Some(edit) = entry {
                remaining -= edit.buffer_bytes();
            }
        }
        bad
    }

    pub(crate) fn quarantine_sampler_edits(
        &mut self,
        files: &SampleFiles,
        warnings: &mut Vec<String>,
    ) {
        for id in self.invalid_sampler_edits(files) {
            self.sampler_edits.0.insert(id, None);
            warnings.push(format!("Sampler {id} is silent. Its edit could not be verified. Notes and any available original audio have been retained."));
        }
    }

    pub(crate) fn validate_sampler_edits(&self, files: &SampleFiles) -> std::io::Result<()> {
        if !self.invalid_sampler_edits(files).is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Resolve invalid sampler edits before saving.",
            ));
        }
        Ok(())
    }
}

impl<'de> Deserialize<'de> for SamplerEdits {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Edits;
        impl<'de> Visitor<'de> for Edits {
            type Value = SamplerEdits;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("sampler edits by channel")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = SamplerEdits::default();
                while let Some(id) = map.next_key::<u32>()? {
                    if out.0.len() >= MAX_CHANNELS {
                        return Err(de::Error::custom("too many edits"));
                    }
                    let raw = map.next_value::<&serde_json::value::RawValue>()?.get();
                    let edit = (raw.len() <= MAX_RECIPE_BYTES)
                        .then(|| serde_json::from_str::<Named<SamplerEdit>>(raw).ok())
                        .flatten();
                    if out.0.insert(id, edit.map(|v| Box::new(v.0))).is_some() {
                        out.0.insert(id, None);
                    }
                }
                Ok(out)
            }
        }
        d.deserialize_map(Edits)
    }
}
