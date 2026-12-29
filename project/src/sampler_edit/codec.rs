use super::{Provenance, Slice, SliceMap};
use crate::{Project, ProjectKey, SCALES, SampleFile, SampleFiles, model::BPM, reading::Named};
use grooviq_dsp::sampler::{KeyMode, MAX_LEVEL, Region, RegionBank, RegionError, SampleBuf};
use grooviq_engine::InstrumentKind;
use serde::de::{self, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fmt,
    ops::Range,
    path::Path,
    sync::{Arc, Weak},
};

const RECIPE_VERSION: u32 = 1;
const MAX_RECIPE_BYTES: usize = 32 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct Original {
    bytes: Weak<Vec<u8>>,
    sha256: [u8; 32],
    channels: u8,
}

#[cfg(any(test, feature = "test-hooks"))]
thread_local! {
    static INSPECTIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(feature = "test-hooks")]
pub fn source_inspections() -> usize {
    INSPECTIONS.get()
}

impl Original {
    fn inspect(file: &SampleFile) -> Result<Self, EditError> {
        Self::inspect_cancellable(file, &|| false)
    }

    fn inspect_cancellable(
        file: &SampleFile,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Self, EditError> {
        #[cfg(any(test, feature = "test-hooks"))]
        INSPECTIONS.set(INSPECTIONS.get() + 1);
        let ext = Path::new(&file.name).extension().and_then(|s| s.to_str());
        let channels =
            grooviq_engine::source_channel_count(&file.bytes, ext).ok_or(EditError::Source)?;
        let mut hash = Sha256::new();
        for chunk in file.bytes.chunks(1024 * 1024) {
            if cancelled() {
                return Err(EditError::Source);
            }
            hash.update(chunk);
        }
        Ok(Self {
            bytes: Arc::downgrade(&file.bytes),
            sha256: hash.finalize().into(),
            channels,
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SourceIdentity {
    #[serde(with = "digest_text")]
    pub sha256: [u8; 32],
    pub rate: u32,
    pub frames: u64,
    pub channels: u8,
    // A weak identity never pins audio. Arc::make_mut detaches it on any write.
    #[serde(skip)]
    verified: Option<Original>,
}

mod digest_text {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};
    use std::fmt::Write;

    pub fn serialize<S: Serializer>(bytes: &[u8; 32], s: S) -> Result<S::Ok, S::Error> {
        let mut text = String::with_capacity(64);
        for b in bytes {
            write!(&mut text, "{b:02x}").unwrap();
        }
        s.serialize_str(&text)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; 32], D::Error> {
        let text = String::deserialize(d)?;
        if text.len() != 64 || !text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Err(D::Error::custom("expected 64 lowercase hexadecimal digits"));
        }
        let mut bytes = [0; 32];
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = u8::from_str_radix(&text[2 * i..2 * i + 2], 16).map_err(D::Error::custom)?;
        }
        Ok(bytes)
    }
}

impl PartialEq for SourceIdentity {
    fn eq(&self, other: &Self) -> bool {
        self.sha256 == other.sha256
            && self.rate == other.rate
            && self.frames == other.frames
            && self.channels == other.channels
    }
}

impl SourceIdentity {
    fn matches(&self, original: &Original) -> bool {
        self.sha256 == original.sha256 && self.channels == original.channels
    }

    fn verified_file(&self, file: &SampleFile) -> bool {
        if let Some(original) = &self.verified
            && Weak::ptr_eq(&original.bytes, &Arc::downgrade(&file.bytes))
        {
            return self.matches(original);
        }
        Original::inspect(file).is_ok_and(|original| self.matches(&original))
    }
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

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SamplerEdit {
    version: u32,
    pub source: SourceIdentity,
    pub map: SliceMap<SliceSettings>,
    pub mode: Playback,
    // Whole fades use rendered frames. Trim and each slice fade use source frames.
    pub fade_in: u64,
    pub fade_out: u64,
    pub level: f32,
    pub tempo: Option<Accepted<f32>>,
    pub key: Option<Accepted<ProjectKey>>,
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SavedMap {
    #[serde(deserialize_with = "crate::reading::named")]
    trim: Range<u64>,
    next_id: u64,
    #[serde(deserialize_with = "bounded_list")]
    slices: Vec<Named<Slice<SliceSettings>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Recipe {
    version: u32,
    #[serde(deserialize_with = "crate::reading::named")]
    source: SourceIdentity,
    #[serde(deserialize_with = "crate::reading::named")]
    map: SavedMap,
    mode: Playback,
    fade_in: u64,
    fade_out: u64,
    level: f32,
    #[serde(default, deserialize_with = "crate::reading::named_option")]
    tempo: Option<Accepted<f32>>,
    #[serde(default, deserialize_with = "crate::reading::named_option")]
    key: Option<Accepted<ProjectKey>>,
}

impl Recipe {
    fn restore(self) -> Option<SamplerEdit> {
        let map = SliceMap::restore(
            self.source.frames,
            self.map.trim,
            self.map.slices.into_iter().map(|n| n.0).collect(),
            self.map.next_id,
        )
        .ok()?;
        let edit = SamplerEdit {
            version: self.version,
            source: self.source,
            map,
            mode: self.mode,
            fade_in: self.fade_in,
            fade_out: self.fade_out,
            level: self.level,
            tempo: self.tempo,
            key: self.key,
        };
        edit.validate().ok()?;
        Some(edit)
    }
}

impl SamplerEdit {
    pub fn new(file: &SampleFile, rate: u32, frames: u64) -> Result<Self, EditError> {
        Self::new_cancellable(file, rate, frames, &|| false)
    }

    pub(crate) fn new_cancellable(
        file: &SampleFile,
        rate: u32,
        frames: u64,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Self, EditError> {
        if !(8000..=384000).contains(&rate) || frames == 0 || frames > u64::from(rate) * 600 {
            return Err(EditError::Source);
        }
        let original = Original::inspect_cancellable(file, cancelled)?;
        Ok(Self {
            version: RECIPE_VERSION,
            source: SourceIdentity {
                sha256: original.sha256,
                rate,
                frames,
                channels: original.channels,
                verified: Some(original),
            },
            map: SliceMap::new(frames, SliceSettings::default()).map_err(|_| EditError::Bounds)?,
            mode: Playback::Whole,
            fade_in: 0,
            fade_out: 0,
            level: 1.,
            tempo: None,
            key: None,
        })
    }

    /// Unchanged Whole joins and all triggered modes borrow the decoded PCM.
    pub(crate) fn buffer_bytes(&self) -> usize {
        if self.mode == Playback::Whole
            && self
                .map
                .slices()
                .iter()
                .any(|s| s.trigger_offset != 0 || s.settings != SliceSettings::default())
        {
            (self.map.frames() as usize).saturating_mul(size_of::<[f32; 2]>())
        } else {
            0
        }
    }

    pub(crate) fn validate(&self) -> Result<(), EditError> {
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
            || channels == 0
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
        if self.map.triggers().is_err()
            || self.fade_in > frames
            || self.fade_out > frames
            || matches!(self.mode, Playback::One(id) if !slots.iter().any(|s| s.id == id))
        {
            return Err(EditError::Bounds);
        }
        if !self.level.is_finite()
            || self.level <= 0.
            || self.level > MAX_LEVEL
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
                || v.fade_out > end - s.start
            {
                return Err(EditError::Settings);
            }
        }
        Ok(())
    }

    pub(crate) fn matches_audio(&self, pcm: &SampleBuf) -> bool {
        pcm.rate == self.source.rate as f32
            && pcm.len() as u64 == self.source.frames
            && pcm.r.len() == pcm.len()
    }
}

pub fn compile_edit(edit: &SamplerEdit, source: Arc<SampleBuf>) -> Result<RegionBank, EditError> {
    compile_edit_cancellable(edit, source, &|| false)
}

pub(crate) fn compile_edit_cancellable(
    edit: &SamplerEdit,
    source: Arc<SampleBuf>,
    cancelled: &dyn Fn() -> bool,
) -> Result<RegionBank, EditError> {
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
    let triggers = edit.map.triggers().map_err(|_| EditError::Bounds)?;
    let regions: Vec<_> = slots
        .iter()
        .enumerate()
        .map(|(i, s)| {
            let end = slots.get(i + 1).map_or(edit.source.frames, |n| n.start);
            let next = triggers.get(i + 1).copied().unwrap_or(edit.source.frames);
            let v = &s.settings;
            Region {
                slot_frames: (next - triggers[i]) as usize,
                cents: v.cents,
                gain: v.gain,
                muted: v.muted,
                reverse: v.reverse,
                fade_out: v.fade_out as usize,
                ..Region::new(s.id, s.key, s.start as usize..end as usize)
            }
        })
        .collect();
    let trim = edit.map.trim_range();
    RegionBank::prepare_trimmed_cancellable(
        source,
        &regions,
        mode,
        edit.fade_in as usize,
        edit.fade_out as usize,
        edit.level,
        Some(trim.start as usize..trim.end as usize),
        cancelled,
    )
    .and_then(|bank| match &edit.tempo {
        Some(accepted) => bank.with_preview_bpm(accepted.value),
        None => Ok(bank),
    })
    .map_err(|error| match error {
        RegionError::Capacity => EditError::Capacity,
        RegionError::Source => EditError::Source,
        RegionError::Settings => EditError::Settings,
        _ => EditError::Bounds,
    })
}

/// A loaded recipe stays available verbatim until its source has been verified.
/// Damaged recipes round-trip without ever selecting dry playback.
#[derive(Clone, Debug)]
pub enum ChannelEdit {
    Verified(Box<SamplerEdit>),
    Kept(Arc<RawValue>),
}

impl From<SamplerEdit> for ChannelEdit {
    fn from(edit: SamplerEdit) -> Self {
        Self::Verified(Box::new(edit))
    }
}

impl PartialEq for ChannelEdit {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Verified(a), Self::Verified(b)) => a == b,
            (Self::Kept(a), Self::Kept(b)) => a.get() == b.get(),
            _ => false,
        }
    }
}

impl Serialize for ChannelEdit {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Verified(recipe) => recipe.serialize(s),
            Self::Kept(raw) => raw.serialize(s),
        }
    }
}

impl ChannelEdit {
    pub(crate) fn read(raw: Box<RawValue>) -> Self {
        Self::Kept(Arc::from(raw))
    }

    pub fn recipe(&self) -> Option<&SamplerEdit> {
        match self {
            Self::Verified(recipe) => Some(recipe),
            Self::Kept(_) => None,
        }
    }

    pub fn quarantined(&self) -> bool {
        matches!(self, Self::Kept(_))
    }

    pub(crate) fn retained_bytes(&self) -> usize {
        size_of::<Self>()
            + match self {
                Self::Kept(raw) => raw.get().len(),
                Self::Verified(recipe) => {
                    size_of::<SamplerEdit>()
                        + std::mem::size_of_val(recipe.map.slices())
                        + recipe.key.as_ref().map_or(0, |k| k.value.scale.capacity())
                }
            }
    }

    fn parse(&self) -> Option<SamplerEdit> {
        let raw = match self {
            Self::Verified(recipe) => return Some((**recipe).clone()),
            Self::Kept(raw) => raw.get(),
        };
        if raw.len() > MAX_RECIPE_BYTES {
            return None;
        }
        serde_json::from_str::<Named<Recipe>>(raw).ok()?.0.restore()
    }
}

/// Relinking preserves the recipe. Only the identity of the verified bytes
/// changes, except that a missing sound may have kept its exact original text.
#[derive(Debug)]
pub(crate) enum SampleEdit {
    // Removing a recipe is an explicit action. Plain relinks never authorize it.
    Clear,
    Snapshot(Box<ChannelEdit>),
    Plain,
    Kept(Arc<RawValue>),
    Verified(Original),
}

impl SampleEdit {
    pub(crate) fn relink_sides(
        channel: &crate::Channel,
        file: &SampleFile,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<[Self; 2], EditError> {
        let before = match channel.sampler_edit.as_deref() {
            None => return Ok([Self::Plain, Self::Plain]),
            Some(ChannelEdit::Kept(raw)) => Self::Kept(Arc::clone(raw)),
            Some(ChannelEdit::Verified(recipe)) => {
                Self::Verified(recipe.source.verified.clone().ok_or(EditError::Source)?)
            }
        };
        Ok([
            before,
            Self::Verified(Original::inspect_cancellable(file, cancelled)?),
        ])
    }

    pub(crate) fn snapshot(channel: &crate::Channel) -> Self {
        channel
            .sampler_edit
            .clone()
            .map_or(Self::Clear, Self::Snapshot)
    }

    pub(crate) fn retained_bytes(&self) -> usize {
        match self {
            Self::Snapshot(entry) => entry.retained_bytes(),
            Self::Kept(raw) => raw.get().len(),
            _ => 0,
        }
    }

    pub(crate) fn restore(
        &self,
        channel: &mut crate::Channel,
        file: Option<&SampleFile>,
        pcm: Option<&SampleBuf>,
    ) -> Result<(), EditError> {
        match self {
            Self::Clear => channel.sampler_edit = None,
            Self::Snapshot(entry) => channel.sampler_edit = Some(entry.clone()),
            Self::Plain if channel.sampler_edit.is_some() => return Err(EditError::Settings),
            Self::Plain => {}
            Self::Kept(raw) => {
                channel.sampler_edit = Some(Box::new(ChannelEdit::Kept(raw.clone())))
            }
            Self::Verified(original) => {
                let entry = channel
                    .sampler_edit
                    .as_deref_mut()
                    .ok_or(EditError::Settings)?;
                if entry.quarantined() {
                    *entry = entry.parse().ok_or(EditError::Settings)?.into();
                }
                let ChannelEdit::Verified(recipe) = entry else {
                    return Err(EditError::Settings);
                };
                if file.is_none_or(|f| !Weak::ptr_eq(&original.bytes, &Arc::downgrade(&f.bytes)))
                    || !recipe.source.matches(original)
                    || pcm.is_none_or(|sample| !recipe.matches_audio(sample))
                {
                    return Err(EditError::Source);
                }
                recipe.source.verified = Some(original.clone());
            }
        }
        Ok(())
    }
}

impl crate::Channel {
    pub fn recipe(&self) -> Option<&SamplerEdit> {
        self.sampler_edit.as_deref()?.recipe()
    }
    pub fn sampler_quarantined(&self) -> bool {
        self.instrument == InstrumentKind::Sampler
            && self
                .sampler_edit
                .as_deref()
                .is_some_and(ChannelEdit::quarantined)
    }
    pub(crate) fn sampler_warning(&self) -> String {
        format!(
            "Channel \"{}\": its sampler edit could not be verified. The channel is silent, and the edit is kept for recovery.",
            crate::model::warning_label(&self.name)
        )
    }
}

impl Project {
    pub(crate) fn quarantine_sampler_edits(
        &mut self,
        files: &SampleFiles,
        warnings: &mut Vec<String>,
    ) {
        let mut seen = HashMap::new();
        for c in &mut self.channels {
            if c.instrument != InstrumentKind::Sampler {
                continue;
            }
            let Some(entry) = c.sampler_edit.as_deref_mut() else {
                continue;
            };
            let verified = entry.parse().and_then(|mut recipe| {
                let file = files.get(&c.id)?;
                let original = seen
                    .entry(Arc::as_ptr(&file.bytes))
                    .or_insert_with(|| Original::inspect(file).ok())
                    .as_ref()?;
                if !recipe.source.matches(original) {
                    return None;
                }
                recipe.source.verified = Some(original.clone());
                Some(recipe)
            });
            if let Some(recipe) = verified {
                *entry = recipe.into();
            } else {
                warnings.push(c.sampler_warning());
            }
        }
    }

    pub(crate) fn finish_sampler_load(
        &mut self,
        failed: &[u32],
        warnings: &mut Vec<String>,
    ) -> Result<(), serde_json::Error> {
        for c in &mut self.channels {
            if failed.contains(&c.id)
                && let Some(entry) = c.sampler_edit.as_deref_mut()
                && let ChannelEdit::Verified(recipe) = entry
            {
                *entry = ChannelEdit::read(serde_json::value::to_raw_value(recipe)?);
                warnings.push(c.sampler_warning());
            }
        }
        Ok(())
    }

    pub(crate) fn validate_sampler_edits(&self, files: &SampleFiles) -> std::io::Result<()> {
        let mut remaining = grooviq_engine::media_budget::MEDIA_BYTES;
        for c in &self.channels {
            let Some(edit) = c.recipe() else { continue };
            if c.instrument != InstrumentKind::Sampler
                || c.sample.is_none()
                || edit.validate().is_err()
                || files
                    .get(&c.id)
                    .is_none_or(|file| !edit.source.verified_file(file))
                || edit.buffer_bytes() > remaining
            {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!(
                        "Channel \"{}\": invalid sampler edit.",
                        crate::model::warning_label(&c.name)
                    ),
                ));
            }
            remaining -= edit.buffer_bytes();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        decode_samples, load, save,
        session::{Edit, Session},
    };
    use grooviq_engine::{EngineConfig, engine};
    use std::{sync::Mutex, time::Instant};

    #[test]
    fn plain_history_cannot_discard_a_kept_edit() {
        let mut channel: crate::Channel =
            serde_json::from_str(r#"{"id":1,"name":"Loop","samplerEdit":{"version":99}}"#).unwrap();
        assert!(channel.sampler_quarantined());
        let before = channel.clone();
        assert_eq!(
            SampleEdit::Plain.restore(&mut channel, None, None),
            Err(EditError::Settings)
        );
        assert_eq!(channel, before);
    }

    #[test]
    fn verified_relink_undo_and_redo_reuse_each_original_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("verified.grooviq");
        let file = SampleFile {
            name: "blip.flac".into(),
            bytes: Arc::new(include_bytes!("../../../engine/tests/data/blip.flac").to_vec()),
        };
        let pcm = grooviq_engine::decode_sample(&file.bytes, Some("flac"), 600.).unwrap();
        let edit = SamplerEdit::new(&file, pcm.rate as u32, pcm.len() as u64).unwrap();
        let mut project = Project::new();
        let mut channel: crate::Channel =
            serde_json::from_str(r#"{"id":1,"name":"Loop","sample":{"path":"blip.flac"}}"#)
                .unwrap();
        channel.sampler_edit = Some(Box::new(edit.into()));
        project.channels.push(channel);
        project.next_id = 2;
        save(&project, &SampleFiles::from([(1, file.clone())]), &path).unwrap();
        let loaded = load(&path).unwrap();
        let old = loaded.samples[&1].bytes.clone();
        let decoded = decode_samples(&loaded);
        let (c, _p) = engine(EngineConfig {
            sample_rate: 48000.,
        });
        let mut s = Session::new(Arc::new(Mutex::new(c)));
        s.open(&path, loaded, decoded).unwrap();
        assert!(!Arc::ptr_eq(&old, &file.bytes));
        let baseline = INSPECTIONS.get();
        let new = file.bytes.clone();
        let snapshot = s
            .sampler_relink_snapshot(&s.sampler_stamp(1).unwrap())
            .unwrap();
        let prepared = std::thread::spawn(move || {
            let prepared = snapshot.prepare(file, Arc::new(pcm), &|| false).unwrap();
            assert_eq!(INSPECTIONS.get(), 1);
            prepared
        })
        .join()
        .unwrap();
        s.apply_sampler_relink(prepared, Path::new("other/blip.flac"), Instant::now())
            .unwrap();
        assert_eq!(INSPECTIONS.get(), baseline);
        for undo in [true, false, true, false] {
            let (g, r) = s.mixer_stamp();
            s.step_project_history(g, r, undo, Instant::now()).unwrap();
            let current = &s.project().channels[0];
            let expected = if undo { &old } else { &new };
            let identity = current.recipe().unwrap().source.verified.as_ref().unwrap();
            assert!(Weak::ptr_eq(&identity.bytes, &Arc::downgrade(expected)));
            let reference = &current.sample.as_ref().unwrap().path;
            assert_eq!(
                reference,
                Path::new(if undo { "blip.flac" } else { "other/blip.flac" })
            );
            assert_eq!(INSPECTIONS.get(), baseline);
        }
        s.apply(
            Edit::ToggleStep {
                channel: 1,
                step: 2,
            },
            Instant::now(),
        )
        .unwrap();
        assert_eq!(INSPECTIONS.get(), baseline);
    }
}
