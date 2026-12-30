//! Retained changed entities only; immutable curves share allocation ownership with live data.
use crate::mixer::{Assignment, Mixer, Mode, Send, Sidechain, SourceKey, Track};
use crate::*;
use std::{collections::HashMap, sync::Arc};

#[derive(Clone, Debug)]
pub(crate) struct Delta<T> {
    pub before: Option<(usize, T)>,
    pub after: Option<(usize, T)>,
}
#[derive(Clone)]
pub(crate) struct MediaVersion {
    pub id: u32,
    pub file: Option<SampleFile>,
    pub decoded: Option<std::sync::Arc<grooviq_engine::SampleBuf>>,
    pub peaks: Option<std::sync::Arc<grooviq_engine::waveform::PeakPyramid>>,
}
impl std::fmt::Debug for MediaVersion {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MediaVersion")
            .field("id", &self.id)
            .finish()
    }
}

#[derive(Clone, Debug)]
struct RemovedNotes {
    pattern: u32,
    indexed: Vec<(usize, Note)>,
}

/// A removal owns one row and only the notes that left with it. Note indices
/// preserve the authored order, including for projects loaded from disk.
#[derive(Clone, Debug)]
pub(crate) struct ChannelSnapshot {
    row: usize,
    channel: Channel,
    sampler: Vec<(String, f32)>,
    synth: Vec<(String, f32)>,
    notes: Vec<RemovedNotes>,
    route: Option<(usize, Assignment)>,
    strip: Option<ChannelStrip>,
}

#[derive(Clone, Debug)]
enum ChannelStrip {
    Removed(usize, Track),
    // Keep only the old identity. The strip and all of its effects remain in the project.
    Detached(u32, String, Option<u8>),
}

impl ChannelSnapshot {
    pub fn take(project: &mut Project, row: usize) -> Result<Self, String> {
        let channel = project.channels.remove(row);
        let key = SourceKey::Channel(channel.id);
        let sources = &mut project.mixer.sources;
        let route = sources
            .iter()
            .position(|a| a.source == key)
            .map(|i| (i, sources.remove(i)));
        let mixer = &mut project.mixer;
        let strip = mixer
            .tracks
            .iter()
            .position(|t| t.auto_channel == Some(channel.id))
            .map(|i| {
                if mixer.unused_strip(&mixer.tracks[i]) {
                    ChannelStrip::Removed(i, mixer.tracks.remove(i))
                } else {
                    let t = &mut mixer.tracks[i];
                    let detached =
                        ChannelStrip::Detached(t.id, std::mem::take(&mut t.name), t.color);
                    t.follow(&channel);
                    t.auto_channel = None;
                    detached
                }
            });
        project.mixer.refresh_mode();
        let mut notes = Vec::new();
        for pattern in &mut project.patterns {
            let removed: Vec<_> = pattern
                .notes
                .iter()
                .copied()
                .enumerate()
                .filter(|(_, note)| note.channel == channel.id)
                .collect();
            if !removed.is_empty() {
                pattern.notes.retain(|note| note.channel != channel.id);
                bump_pattern_revision(pattern)?;
                notes.push(RemovedNotes {
                    pattern: pattern.id,
                    indexed: removed,
                });
            }
        }
        Ok(Self {
            notes,
            route,
            strip,
            ..Self::added(row, channel)
        })
    }

    // A group of new rows shares one pattern and mixer delta, so its row
    // snapshots retain just the instrument settings.
    pub fn added(row: usize, mut channel: Channel) -> Self {
        // Contiguous retained param entries give the byte budget their actual allocation sizes.
        let sampler = std::mem::take(&mut channel.sampler).into_iter().collect();
        let synth = std::mem::take(&mut channel.synth).into_iter().collect();
        Self {
            row,
            channel,
            sampler,
            synth,
            notes: Vec::new(),
            route: None,
            strip: None,
        }
    }

    fn insert_row(&self, project: &mut Project) {
        let mut channel = self.channel.clone();
        channel.sampler.extend(self.sampler.iter().cloned());
        channel.synth.extend(self.synth.iter().cloned());
        project
            .channels
            .insert(self.row.min(project.channels.len()), channel);
    }

    pub fn restore(&self, project: &mut Project) -> Result<(), String> {
        self.insert_row(project);
        let tracks = &mut project.mixer.tracks;
        match &self.strip {
            Some(ChannelStrip::Removed(at, strip)) => {
                tracks.insert((*at).min(tracks.len()), strip.clone());
            }
            Some(ChannelStrip::Detached(id, name, color)) => {
                if let Some(t) = tracks.iter_mut().find(|t| t.id == *id) {
                    t.auto_channel = Some(self.channel.id);
                    t.name.clone_from(name);
                    t.color = *color;
                }
            }
            None => {}
        }
        // Pattern deletion can prune the inverse of a later mixer edit. If
        // that left the destination deleted, restore the channel to Master.
        if let Some((row, route)) = &self.route
            && project
                .mixer
                .tracks
                .iter()
                .any(|track| track.id == route.destination)
        {
            let sources = &mut project.mixer.sources;
            sources.insert((*row).min(sources.len()), route.clone());
        }
        project.mixer.refresh_mode();
        for removed in &self.notes {
            let Some(pattern) = project
                .patterns
                .iter_mut()
                .find(|p| p.id == removed.pattern)
            else {
                continue;
            };
            let total = pattern.notes.len() + removed.indexed.len();
            if total > MAX_NOTES_PER_PATTERN {
                return Err(crate::session::SessionError::TooManyNotes.to_string());
            }
            let mut kept = std::mem::take(&mut pattern.notes).into_iter();
            let mut notes = Vec::with_capacity(total);
            for &(row, note) in &removed.indexed {
                let preceding = row.saturating_sub(notes.len());
                notes.extend(kept.by_ref().take(preceding));
                notes.push(note);
            }
            notes.extend(kept);
            pattern.notes = notes;
            bump_pattern_revision(pattern)?;
        }
        Ok(())
    }

    pub fn name(&self) -> &str {
        &self.channel.name
    }

    pub fn channel(&self) -> u32 {
        self.channel.id
    }

    fn note_count(&self) -> usize {
        self.notes.iter().map(|notes| notes.indexed.len()).sum()
    }

    fn bytes(&self) -> usize {
        let params = |pairs: &Vec<(String, f32)>| {
            pairs.capacity() * std::mem::size_of::<(String, f32)>()
                + pairs.iter().map(|(key, _)| key.capacity()).sum::<usize>()
        };
        std::mem::size_of::<Self>()
            + match &self.strip {
                Some(ChannelStrip::Removed(_, strip)) => {
                    strip.name.capacity()
                        + strip.inserts.capacity() * std::mem::size_of::<crate::mixer::Insert>()
                }
                Some(ChannelStrip::Detached(_, name, _)) => name.capacity(),
                None => 0,
            }
            + self
                .channel
                .sampler_edit
                .as_ref()
                .map_or(0, |edit| edit.retained_bytes())
            + self.channel.name.capacity()
            + self.channel.preset.as_ref().map_or(0, String::capacity)
            + self.channel.sample.as_ref().map_or(0, |sample| {
                sample.path.capacity() + sample.file.as_ref().map_or(0, String::capacity)
            })
            + params(&self.sampler)
            + params(&self.synth)
            + self.notes.capacity() * std::mem::size_of::<RemovedNotes>()
            + self
                .notes
                .iter()
                .map(|notes| notes.indexed.capacity() * std::mem::size_of::<(usize, Note)>())
                .sum::<usize>()
    }
}

#[derive(Clone, Debug)]
pub(crate) enum ChannelChange {
    Added(u32),
    UndoneAdd(Arc<ChannelSnapshot>),
    Removed(Arc<ChannelSnapshot>),
}

impl ChannelChange {
    fn snapshot(&self) -> Option<&ChannelSnapshot> {
        match self {
            Self::Added(_) => None,
            Self::UndoneAdd(snapshot) | Self::Removed(snapshot) => Some(snapshot),
        }
    }
}

fn bump_pattern_revision(pattern: &mut Pattern) -> Result<(), String> {
    pattern.revision = pattern
        .revision
        .checked_add(1)
        .ok_or("Pattern revisions exhausted")?;
    Ok(())
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Change {
    pub action: Option<String>,
    pub single_clip_edit: bool,
    pub pattern_action: Option<&'static str>,
    pub control: Option<Arc<crate::session::control_history::Control>>,
    pub channel: Option<ChannelChange>,
    pub added_rows: Arc<[ChannelSnapshot]>,
    pub clips: Vec<Delta<Clip>>,
    pub tracks: Vec<Delta<PlaylistTrack>>,
    pub patterns: Vec<Delta<Pattern>>,
    pub assets: Vec<Delta<AudioAsset>>,
    pub media: Vec<(MediaVersion, MediaVersion)>,
    pub region: Option<(Option<LoopRegion>, Option<LoopRegion>)>,
    pub mixer: Option<Box<MixerChange>>,
    pub time_signature: Option<(TimeSignature, TimeSignature)>,
    pub order: u64,
}
fn diff<T: Clone + PartialEq, K: Copy + Ord + std::hash::Hash>(
    a: &[T],
    b: &[T],
    id: impl Fn(&T) -> K,
) -> Vec<Delta<T>> {
    let old: HashMap<_, _> = a.iter().enumerate().map(|(i, x)| (id(x), (i, x))).collect();
    let new: HashMap<_, _> = b.iter().enumerate().map(|(i, x)| (id(x), (i, x))).collect();
    let mut keys: Vec<_> = old.keys().chain(new.keys()).copied().collect();
    keys.sort_unstable();
    keys.dedup();
    keys.into_iter()
        .filter_map(|k| {
            let before = old.get(&k);
            let after = new.get(&k);
            if before.map(|(_, x)| *x) == after.map(|(_, x)| *x) {
                None
            } else {
                Some(Delta {
                    before: before.map(|(i, x)| (*i, (*x).clone())),
                    after: after.map(|(i, x)| (*i, (*x).clone())),
                })
            }
        })
        .collect()
}

// Compare the unchanged prefix and suffix instead of indexing and sorting every
// clip id. A replacement must keep its id. clip_change checks the content kind
// separately before allowing a one-row publication.
fn single_clip_delta(before: &[Clip], after: &[Clip]) -> Option<Delta<Clip>> {
    let index = before.iter().zip(after).take_while(|(a, b)| a == b).count();
    let (old, new) = match (&before[index..], &after[index..]) {
        ([old, left @ ..], [new, right @ ..]) if old.id == new.id && left == right => {
            (Some(old), Some(new))
        }
        (left, [new, right @ ..]) if left == right => (None, Some(new)),
        ([old, left @ ..], right) if left == right => (Some(old), None),
        _ => return None,
    };
    Some(Delta {
        before: old.map(|c| (index, c.clone())),
        after: new.map(|c| (index, c.clone())),
    })
}

fn apply<T: Clone, K: PartialEq>(
    list: &mut Vec<T>,
    deltas: &[Delta<T>],
    undo: bool,
    id: impl Fn(&T) -> K,
) {
    let mut insert = Vec::new();
    for d in deltas {
        let (take, put) = if undo {
            (&d.after, &d.before)
        } else {
            (&d.before, &d.after)
        };
        if let Some((_, x)) = take {
            list.retain(|c| id(c) != id(x));
        }
        if let Some((i, x)) = put {
            insert.push((*i, x.clone()));
        }
    }
    insert.sort_by_key(|(i, _)| *i);
    for (i, x) in insert {
        list.insert(i.min(list.len()), x);
    }
}
#[derive(Clone, Debug)]
pub(crate) struct MixerChange {
    tracks: Vec<Delta<Track>>,
    sends: Vec<Delta<Send>>,
    sidechains: Vec<Delta<Sidechain>>,
    sources: Vec<Delta<Assignment>>,
    mode: Option<(Mode, Mode)>,
}

fn sidechain_id(s: &Sidechain) -> (u32, u32, bool) {
    (s.from, s.to, s.tap == crate::mixer::Tap::Post)
}

impl MixerChange {
    fn between(before: &Mixer, after: &Mixer) -> Option<Box<Self>> {
        if before == after {
            return None;
        }
        let change = Self {
            tracks: diff(&before.tracks, &after.tracks, |t| t.id),
            sends: diff(&before.sends, &after.sends, |s| s.id),
            sidechains: diff(&before.sidechains, &after.sidechains, sidechain_id),
            sources: diff(&before.sources, &after.sources, |a| a.source),
            mode: (before.mode != after.mode).then_some((before.mode, after.mode)),
        };
        (!change.is_empty()).then(|| Box::new(change))
    }

    fn is_empty(&self) -> bool {
        self.tracks.is_empty()
            && self.sends.is_empty()
            && self.sidechains.is_empty()
            && self.sources.is_empty()
            && self.mode.is_none()
    }

    fn apply(&self, mixer: &mut Mixer, undo: bool) {
        apply(&mut mixer.tracks, &self.tracks, undo, |t| t.id);
        apply(&mut mixer.sends, &self.sends, undo, |s| s.id);
        apply(&mut mixer.sidechains, &self.sidechains, undo, sidechain_id);
        apply(&mut mixer.sources, &self.sources, undo, |a| a.source);
        if let Some((before, after)) = self.mode {
            mixer.mode = if undo { before } else { after };
        }
        // Allocation counters are taken from the current project and never part of an inverse.
    }

    fn bytes(&self) -> usize {
        let mut bytes = std::mem::size_of::<Self>()
            + self.tracks.capacity() * std::mem::size_of::<Delta<Track>>()
            + self.sends.capacity() * std::mem::size_of::<Delta<Send>>()
            + self.sidechains.capacity() * std::mem::size_of::<Delta<Sidechain>>()
            + self.sources.capacity() * std::mem::size_of::<Delta<Assignment>>();
        for (_, track) in self
            .tracks
            .iter()
            .flat_map(|d| [&d.before, &d.after])
            .flatten()
        {
            bytes += track.name.capacity()
                + track.inserts.capacity() * std::mem::size_of::<crate::mixer::Insert>();
            for insert in &track.inserts {
                bytes += insert.device.capacity()
                    + insert.params.capacity() * std::mem::size_of::<f32>()
                    + insert.preset.as_ref().map_or(0, String::capacity);
            }
        }
        bytes
    }
}

impl Change {
    pub(crate) fn label(&self) -> String {
        if let Some(action) = &self.action {
            return action.clone();
        }
        if let Some(action) = self.pattern_action {
            return action.into();
        }
        if let Some((_, after)) = self.time_signature {
            return format!("Time signature {}/{}", after.beats, after.unit);
        }
        if let [clip] = self.clips.as_slice() {
            match (&clip.before, &clip.after) {
                (None, Some((_, c))) => return format!("Place {}", c.name),
                (Some((_, c)), None) => return format!("Remove {}", c.name),
                (Some((_, a)), Some((_, b)))
                    if a.track != b.track || a.start_tick != b.start_tick =>
                {
                    return format!("Move {}", b.name);
                }
                _ => {}
            }
        }
        if !self.clips.is_empty() {
            return "Edit Playlist clips".into();
        }
        if !self.tracks.is_empty() {
            return "Edit Playlist tracks".into();
        }
        if self.region.is_some() {
            return "Change loop region".into();
        }
        if let Some(mixer) = &self.mixer {
            if !mixer.sources.is_empty() {
                return "Change mixer assignment".into();
            }
            if !mixer.sends.is_empty() {
                return "Change send".into();
            }
            if !mixer.sidechains.is_empty() {
                return "Change sidechain".into();
            }
            if let [track] = mixer.tracks.as_slice() {
                match (&track.before, &track.after) {
                    (None, Some((_, t))) => return format!("Add mixer track {}", t.name),
                    (Some((_, t)), None) => return format!("Remove mixer track {}", t.name),
                    (_, Some((_, t))) => return format!("Change mixer track {}", t.name),
                    _ => {}
                }
            }
            return "Change mixer routing".into();
        }
        if !self.patterns.is_empty() {
            return "Change patterns".into();
        }
        "Change Playlist audio".into()
    }

    pub fn clip_change(
        &self,
        base: crate::arrangement_edit::ArrangementStamp,
        before: &Project,
        after: &Project,
        undo: bool,
    ) -> Option<crate::arrangement_edit::ClipRowChange> {
        if !self.single_clip_edit
            || self.channel.is_some()
            || !self.tracks.is_empty()
            || !self.patterns.is_empty()
            || !self.assets.is_empty()
            || !self.media.is_empty()
            || self.region.is_some()
            || self.mixer.is_some()
            || self.time_signature.is_some()
            || before.current_pattern != after.current_pattern
        {
            return None;
        }
        let [delta] = self.clips.as_slice() else {
            return None;
        };
        let (old, new) = if undo {
            (&delta.after, &delta.before)
        } else {
            (&delta.before, &delta.after)
        };
        let index = old.as_ref().or(new.as_ref())?.0;
        let previous = &before.arrangement.clips;
        let next = &after.arrangement.clips;
        if previous.len() + usize::from(new.is_some()) != next.len() + usize::from(old.is_some()) {
            return None;
        }
        for (row, clips) in [(old, previous), (new, next)] {
            if let Some((at, clip)) = row
                && (*at != index
                    || clips.get(index) != Some(clip)
                    || !matches!(clip.content, ClipContent::Pattern { .. }))
            {
                return None;
            }
        }
        Some(crate::arrangement_edit::ClipRowChange {
            base,
            index,
            previous_id: old.as_ref().map(|(_, c)| c.id),
            replacement_id: new.as_ref().map(|(_, c)| c.id),
            previous_total: previous.len(),
        })
    }

    pub fn time_signature(before: TimeSignature, after: TimeSignature) -> Self {
        Self {
            time_signature: Some((before, after)),
            order: crate::undo::next_order(),
            ..Self::default()
        }
    }

    pub fn between(a: &Project, b: &Project) -> Self {
        Self::for_edit(a, b, false)
    }

    pub fn for_edit(a: &Project, b: &Project, single_clip_edit: bool) -> Self {
        let before = &a.arrangement.clips;
        let after = &b.arrangement.clips;
        let mut clips = Vec::new();
        if single_clip_edit && let Some(delta) = single_clip_delta(before, after) {
            clips.push(delta);
        } else {
            clips = diff(before, after, |c| c.id);
        }
        Self {
            single_clip_edit,
            action: None,
            pattern_action: None,
            control: None,
            channel: None,
            added_rows: Arc::default(),
            assets: diff(
                &a.arrangement.audio_assets,
                &b.arrangement.audio_assets,
                |a| a.id,
            ),
            media: Vec::new(),
            clips,
            tracks: diff(&a.arrangement.tracks, &b.arrangement.tracks, |c| c.id),
            patterns: diff(&a.patterns, &b.patterns, |p| p.id),
            region: (a.arrangement.loop_region != b.arrangement.loop_region).then(|| {
                (
                    a.arrangement.loop_region.clone(),
                    b.arrangement.loop_region.clone(),
                )
            }),
            mixer: MixerChange::between(&a.mixer, &b.mixer),
            time_signature: None,
            order: crate::undo::next_order(),
        }
    }
    pub fn apply(&self, p: &mut Project, undo: bool) {
        if let Some((before, after)) = self.time_signature {
            p.time_signature = if undo { before } else { after };
            return;
        }
        apply(&mut p.arrangement.audio_assets, &self.assets, undo, |a| {
            a.id
        });
        apply(&mut p.arrangement.clips, &self.clips, undo, |c| c.id);
        apply(&mut p.arrangement.tracks, &self.tracks, undo, |c| c.id);
        apply(&mut p.patterns, &self.patterns, undo, |p| p.id);
        for row in self.added_rows.iter() {
            if undo {
                p.channels.retain(|c| c.id != row.channel());
            } else {
                row.insert_row(p);
            }
        }
        if let Some(mixer) = &self.mixer {
            mixer.apply(&mut p.mixer, undo);
        }
        if let Some((a, b)) = &self.region {
            p.arrangement.loop_region = if undo { a.clone() } else { b.clone() };
        }
    }
    fn touches_pattern(&self, pattern: u32, deleted_index: Option<usize>) -> bool {
        self.clips
            .iter()
            .flat_map(|d| d.before.iter().chain(&d.after))
            .any(|(_, clip)| {
                matches!(clip.content, ClipContent::Pattern { pattern: id, .. } if id == pattern)
            })
            || self
                .patterns
                .iter()
                .flat_map(|d| d.before.iter().chain(&d.after))
                .any(|(index, p)| p.id == pattern || deleted_index.is_some_and(|i| *index >= i))
    }

    fn effects(&self) -> HistoryEffects {
        if self.channel.is_some() {
            // A channel snapshot owns channel-local notes, media and routing. It does not
            // replace any Playlist entity snapshots when it crosses history.
            return HistoryEffects::default();
        }
        HistoryEffects {
            playlist: !self.clips.is_empty()
                || !self.tracks.is_empty()
                || !self.patterns.is_empty()
                || !self.assets.is_empty()
                || !self.media.is_empty(),
            // Mixer source assignments can depend on playlist track membership.
            mixer: self.mixer.is_some()
                || self
                    .tracks
                    .iter()
                    .any(|d| d.before.is_none() || d.after.is_none()),
            region: self.region.is_some(),
        }
    }

    pub fn notes(&self) -> usize {
        self.channel
            .as_ref()
            .and_then(ChannelChange::snapshot)
            .map_or(0, ChannelSnapshot::note_count)
            + self
                .patterns
                .iter()
                .flat_map(|d| [&d.before, &d.after])
                .flatten()
                .map(|(_, p)| p.notes.len())
                .sum::<usize>()
    }
    pub fn bytes(&self, curves: &mut HashMap<usize, usize>) -> usize {
        let mut n = std::mem::size_of::<Self>()
            + self.action.as_ref().map_or(0, String::capacity)
            + self.control.as_deref().map_or(0, |control| control.bytes())
            + self.mixer.as_deref().map_or(0, MixerChange::bytes)
            + self
                .channel
                .as_ref()
                .and_then(ChannelChange::snapshot)
                .map_or(0, ChannelSnapshot::bytes)
            + self
                .added_rows
                .iter()
                .map(ChannelSnapshot::bytes)
                .sum::<usize>()
            + self.assets.capacity() * std::mem::size_of::<Delta<AudioAsset>>()
            + self.media.capacity() * std::mem::size_of::<(MediaVersion, MediaVersion)>();
        for (_, a) in self
            .assets
            .iter()
            .flat_map(|d| [&d.before, &d.after])
            .flatten()
        {
            n += a.sample.path.as_os_str().len()
                + a.sample.file.as_ref().map_or(0, |s| s.capacity());
        }
        for (a, b) in &self.media {
            for v in [a, b] {
                if let Some(file) = &v.file {
                    n += file.name.capacity();
                }
            }
        }
        n += self.clips.capacity() * std::mem::size_of::<Delta<Clip>>()
            + self.tracks.capacity() * std::mem::size_of::<Delta<PlaylistTrack>>()
            + self.patterns.capacity() * std::mem::size_of::<Delta<Pattern>>();
        for (_, c) in self
            .clips
            .iter()
            .flat_map(|d| [&d.before, &d.after])
            .flatten()
        {
            n += c.name.capacity();
            if let ClipContent::Automation { points, target, .. } = &c.content {
                let (id, bytes) = points.allocation();
                curves.entry(id).or_insert(bytes);
                if let AutomationTarget::InstrumentParam {
                    instrument, param, ..
                } = target
                {
                    n += instrument.capacity() + param.capacity();
                }
            }
        }
        for (_, t) in self
            .tracks
            .iter()
            .flat_map(|d| [&d.before, &d.after])
            .flatten()
        {
            n += t.name.capacity();
        }
        for (_, p) in self
            .patterns
            .iter()
            .flat_map(|d| [&d.before, &d.after])
            .flatten()
        {
            n += p.name.capacity() + p.notes.capacity() * std::mem::size_of::<Note>();
        }
        n
    }
}
#[derive(Default)]
struct HistoryEffects {
    playlist: bool,
    mixer: bool,
    region: bool,
}
impl HistoryEffects {
    fn overlaps(&self, other: &Self) -> bool {
        (self.playlist && other.playlist)
            || (self.mixer && other.mixer)
            || (self.region && other.region)
    }

    fn include(&mut self, other: &Self) {
        self.playlist |= other.playlist;
        self.mixer |= other.mixer;
        self.region |= other.region;
    }
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ArrangementHistory {
    pub undo: Vec<Change>,
    pub redo: Vec<Change>,
}
impl ArrangementHistory {
    pub fn forget_pattern(
        &mut self,
        pattern: u32,
        deleted_index: Option<usize>,
        floors: &mut HashMap<u32, (u32, u32)>,
    ) {
        for stack in [&mut self.undo, &mut self.redo] {
            // Pending applications run from the top of each stack. An omitted
            // step freezes its applied state on undo and skips it on redo.
            // Whole-entity snapshots farther away can depend on that step.
            let mut blocked = HistoryEffects::default();
            stack.reverse();
            stack.retain_mut(|step| {
                // A channel snapshot retains only its own notes; deleting a pattern permanently
                // drops that portion of the inverse without discarding the channel.
                if let Some(ChannelChange::UndoneAdd(snapshot) | ChannelChange::Removed(snapshot)) =
                    &mut step.channel
                    && deleted_index.is_some()
                    && snapshot.notes.iter().any(|notes| notes.pattern == pattern)
                {
                    let snapshot = Arc::make_mut(snapshot);
                    snapshot.notes.retain(|notes| notes.pattern != pattern);
                    snapshot.notes.shrink_to_fit();
                }
                let effects = step.effects();
                if step.touches_pattern(pattern, deleted_index) || blocked.overlaps(&effects) {
                    blocked.include(&effects);
                    false
                } else {
                    true
                }
            });
            stack.reverse();
            stack.shrink_to_fit();
        }
        self.prune_floors(floors);
    }

    fn prune_floors(&self, floors: &mut HashMap<u32, (u32, u32)>) {
        let ids: std::collections::HashSet<_> = self
            .undo
            .iter()
            .chain(&self.redo)
            .flat_map(|c| &c.patterns)
            .flat_map(|d| d.before.iter().chain(&d.after))
            .map(|(_, p)| p.id)
            .collect();
        floors.retain(|id, _| ids.contains(id));
        floors.shrink_to_fit();
    }

    pub fn clear(&mut self) {
        // Project replacement also retires the stack storage charged to the old project.
        *self = Self::default();
    }
}
#[derive(Clone, Copy, Debug)]
pub struct HistoryLimits {
    pub steps: usize,
    pub notes: usize,
    pub bytes: usize,
}
impl Default for HistoryLimits {
    fn default() -> Self {
        Self {
            steps: 200,
            notes: 2_000_000,
            bytes: 64 * 1024 * 1024,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct Histories {
    pub current: crate::undo::NoteHistory,
    pub patterns: HashMap<u32, crate::undo::NoteHistory>,
    pub arrangement: ArrangementHistory,
    pub trim: crate::session::sampler_trim::TrimHistory,
    pub floors: HashMap<u32, (u32, u32)>,
    pub protected: std::collections::HashSet<u64>,
}
impl Histories {
    pub fn clear_redo(&mut self) {
        self.clear_redo_preserving_takes();
        self.current.close();
        for h in self.patterns.values_mut() {
            h.close();
        }
    }
    pub fn clear_redo_preserving_takes(&mut self) {
        self.current.clear_redo_preserving_takes();
        for h in self.patterns.values_mut() {
            h.clear_redo_preserving_takes();
        }
        self.arrangement.redo.clear();
        self.trim.redo.clear();
    }
    fn discard_redo_from(&mut self, order: u64) -> Result<(), String> {
        if self
            .arrangement
            .redo
            .iter()
            .map(|step| step.order)
            .chain(self.trim.redo.iter().map(|step| step.order))
            .any(|step| step >= order && self.protected.contains(&step))
        {
            return Err("A protected redo step depends on an evicted instrument addition".into());
        }
        self.current.discard_redo_from(order, &self.protected)?;
        for history in self.patterns.values_mut() {
            history.discard_redo_from(order, &self.protected)?;
        }
        self.arrangement.redo.retain(|step| step.order < order);
        self.arrangement.redo.shrink_to_fit();
        self.trim.redo.retain(|step| step.order < order);
        self.trim.redo.shrink_to_fit();
        Ok(())
    }
    pub fn usage(&self) -> (usize, usize, usize) {
        Self::usage_of(
            &self.current,
            &self.patterns,
            &self.arrangement,
            &self.floors,
            &self.trim,
        )
    }
    pub fn usage_of(
        current: &crate::undo::NoteHistory,
        patterns: &HashMap<u32, crate::undo::NoteHistory>,
        arrangement: &ArrangementHistory,
        floors: &HashMap<u32, (u32, u32)>,
        trim: &crate::session::sampler_trim::TrimHistory,
    ) -> (usize, usize, usize) {
        let (mut steps, mut notes) = current.retained();
        let mut bytes = current.bytes()
            + std::mem::size_of_val(floors)
            + floors.capacity()
                * (std::mem::size_of::<(u32, (u32, u32))>() + std::mem::size_of::<usize>())
            + std::mem::size_of_val(patterns)
            + patterns.capacity()
                * (std::mem::size_of::<(u32, crate::undo::NoteHistory)>()
                    + std::mem::size_of::<usize>());
        for h in patterns.values() {
            let (s, n) = h.retained();
            steps += s;
            notes += n;
            bytes += h.bytes();
        }
        bytes += (arrangement.undo.capacity() + arrangement.redo.capacity())
            * std::mem::size_of::<Change>();
        let mut curves = HashMap::new();
        for c in arrangement.undo.iter().chain(&arrangement.redo) {
            steps += 1;
            notes += c.notes();
            bytes += c.bytes(&mut curves);
        }
        bytes += curves.values().sum::<usize>();
        steps += trim.undo.len() + trim.redo.len();
        bytes += trim.bytes();
        (steps, notes, bytes)
    }
    pub fn admit(&mut self, limits: HistoryLimits, current: u32) -> Result<(), String> {
        self.arrangement.prune_floors(&mut self.floors);
        for h in std::iter::once(&self.current).chain(self.patterns.values()) {
            let (n, b) = h.largest(&self.protected);
            if n > limits.notes || b > limits.bytes {
                return Err("One undo step exceeds the shared history budget".into());
            }
        }
        for c in self
            .arrangement
            .undo
            .iter()
            .chain(&self.arrangement.redo)
            .filter(|c| self.protected.contains(&c.order))
        {
            let mut curves = HashMap::new();
            let b = c.bytes(&mut curves) + curves.values().sum::<usize>();
            if c.notes() > limits.notes || b > limits.bytes {
                return Err("One arrangement gesture exceeds the shared history budget".into());
            }
        }
        if self
            .trim
            .undo
            .iter()
            .chain(&self.trim.redo)
            .any(|c| self.protected.contains(&c.order) && std::mem::size_of_val(c) > limits.bytes)
        {
            return Err("One trim step exceeds shared history budget".into());
        }
        if limits.steps == 0 && self.usage().0 > 0 {
            return Err("History step budget exhausted".into());
        }
        loop {
            let (s, n, b) = self.usage();
            if s <= limits.steps && n <= limits.notes && b <= limits.bytes {
                break;
            }
            if s <= 1 {
                return Err("One undo step including metadata exceeds history budget".into());
            }
            let oldest = std::iter::once((current, &self.current))
                .chain(self.patterns.iter().map(|(id, h)| (*id, h)))
                .filter_map(|(id, h)| h.oldest_excluding(&self.protected).map(|o| (o, Some(id))))
                .chain(
                    self.arrangement
                        .undo
                        .iter()
                        .chain(&self.arrangement.redo)
                        .map(|s| s.order)
                        .filter(|o| !self.protected.contains(o))
                        .min()
                        .map(|o| (o, None)),
                )
                .chain(
                    self.trim
                        .undo
                        .iter()
                        .chain(&self.trim.redo)
                        .filter(|c| !self.protected.contains(&c.order))
                        .map(|c| (c.order, None)),
                )
                .min_by_key(|(o, _)| *o);
            match oldest {
                Some((order, None))
                    if self.arrangement.redo.iter().any(|step| {
                        step.order == order
                            && (matches!(step.channel, Some(ChannelChange::UndoneAdd(_)))
                                || !step.added_rows.is_empty()
                                || step.patterns.iter().any(|d| d.before.is_none()))
                    }) =>
                {
                    // Later redo steps may require the instrument or pattern that was added here.
                    self.discard_redo_from(order)?;
                }
                Some((order, None)) => {
                    // Once the last inverse of a deletion leaves the budget, the
                    // pattern is permanently absent. Retire only dependent snapshots.
                    let removed = self
                        .arrangement
                        .undo
                        .iter()
                        .find(|step| step.order == order)
                        .and_then(|step| step.patterns.iter().find(|delta| delta.after.is_none()))
                        .and_then(|delta| delta.before.as_ref())
                        .map(|(_, p)| p.id);
                    if let Some(id) = removed {
                        self.patterns.remove(&id);
                        self.arrangement.forget_pattern(id, None, &mut self.floors);
                    }
                    self.trim.undo.retain(|c| c.order != order);
                    self.trim.redo.retain(|c| c.order != order);
                    self.trim.undo.shrink_to_fit();
                    self.trim.redo.shrink_to_fit();
                    self.arrangement.undo.retain(|s| s.order != order);
                    self.arrangement.redo.retain(|s| s.order != order);
                    self.arrangement.undo.shrink_to_fit();
                    self.arrangement.redo.shrink_to_fit();
                }
                Some((order, Some(id))) if id == current => self.current.evict_order(order),
                Some((order, Some(id))) => self.patterns.get_mut(&id).unwrap().evict_order(order),
                None => return Err("History metadata exceeds the control-byte budget".into()),
            }
            self.patterns.retain(|_, h| h.retained().0 > 0);
            self.arrangement.prune_floors(&mut self.floors);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pattern_clip(id: u32, pattern: u32) -> Clip {
        Clip {
            id,
            track: 1,
            name: String::new(),
            start_tick: 0,
            muted: false,
            content: ClipContent::Pattern {
                pattern,
                offset_tick: 0,
                length_ticks: 1,
            },
        }
    }

    #[test]
    fn one_pattern_row_matches_full_history_in_both_directions_and_budget() {
        for size in [1, 2, 9, 64] {
            let mut before = Project::new();
            before.arrangement.clips = (0..size)
                .rev()
                .map(|n| {
                    let mut clip = pattern_clip(n + 10, 0);
                    clip.name = format!("Clip {n}");
                    clip.start_tick = u64::from(n) * 960;
                    clip
                })
                .collect();
            let check = |after: Project| {
                let full = Change::between(&before, &after);
                let one = Change::for_edit(&before, &after, true);
                assert!(
                    single_clip_delta(&before.arrangement.clips, &after.arrangement.clips)
                        .is_some()
                );
                assert_eq!(
                    one.bytes(&mut HashMap::new()),
                    full.bytes(&mut HashMap::new())
                );
                assert_eq!(one.clips[0].before, full.clips[0].before);
                assert_eq!(one.clips[0].after, full.clips[0].after);
                let mut restored = after.clone();
                one.apply(&mut restored, true);
                assert_eq!(restored, before);
                one.apply(&mut restored, false);
                assert_eq!(restored, after);
            };
            for index in 0..before.arrangement.clips.len() {
                let mut moved = before.clone();
                moved.arrangement.clips[index].start_tick += 240;
                check(moved);
                let mut resized = before.clone();
                let ClipContent::Pattern { length_ticks, .. } =
                    &mut resized.arrangement.clips[index].content
                else {
                    unreachable!()
                };
                *length_ticks += 960;
                check(resized);
                let mut removed = before.clone();
                removed.arrangement.clips.remove(index);
                check(removed);
            }
            for index in 0..=before.arrangement.clips.len() {
                let mut inserted = before.clone();
                inserted
                    .arrangement
                    .clips
                    .insert(index, pattern_clip(size + 10, 0));
                check(inserted);
            }
        }
    }

    #[test]
    fn wider_changes_and_replaced_ids_use_the_full_diff() {
        let mut before = Project::new();
        before.arrangement.clips = vec![pattern_clip(2, 0), pattern_clip(3, 0)];
        for replace_id in [false, true] {
            let mut after = before.clone();
            if replace_id {
                after.arrangement.clips[0].id = 4;
            } else {
                after.arrangement.clips[0].muted = true;
                after.arrangement.clips[1].muted = true;
            }
            assert!(
                single_clip_delta(&before.arrangement.clips, &after.arrangement.clips).is_none()
            );
            assert_eq!(Change::for_edit(&before, &after, true).clips.len(), 2);
        }
    }

    #[test]
    fn evicting_a_deletion_retires_dependent_history_even_if_other_steps_are_pinned() {
        let mut project = Project::new();
        project.patterns.push(Pattern::new(2, "Old pattern"));
        let mut notes = crate::undo::NoteHistory::default();
        notes.push(crate::undo::NoteChange::none(), 16, 32);
        let before = project.clone();
        project.arrangement.clips.push(pattern_clip(3, 2));
        let clip = Change::between(&before, &project);
        // Force the deletion to be the oldest eviction candidate so the normal
        // chronological evictions cannot clear its dependencies for us.
        let protected = [notes.next_order(true).unwrap(), clip.order].into();
        let before = project.clone();
        project.patterns.pop();
        project.arrangement.clips.clear();
        let deletion = Change::between(&before, &project);
        let before = project.clone();
        project.mixer.tracks[0].pan = 0.5;
        let independent = Change::between(&before, &project);
        let order = independent.order;
        let mut histories = Histories {
            current: Default::default(),
            patterns: [(2, notes)].into(),
            arrangement: ArrangementHistory {
                undo: vec![clip, deletion, independent],
                redo: vec![],
            },
            trim: Default::default(),
            floors: [(2, (10, 4))].into(),
            protected,
        };
        histories
            .admit(
                HistoryLimits {
                    steps: 3,
                    ..Default::default()
                },
                0,
            )
            .unwrap();
        assert_eq!(histories.usage().0, 1);
        assert!(histories.patterns.is_empty());
        assert!(histories.floors.is_empty());
        assert_eq!(histories.arrangement.undo[0].order, order);
    }

    #[test]
    fn forgotten_mixed_step_blocks_dependent_mixer_history_on_both_stacks() {
        for undo in [true, false] {
            let mut p = Project::new();
            let mut before = p.clone();
            p.mixer.tracks[0].pan = -0.5;
            let first = Change::between(&before, &p);
            before = p.clone();
            p.mixer.tracks[0].name = "Mixed edit".into();
            p.arrangement.clips.push(pattern_clip(2, 0));
            let mixed = Change::between(&before, &p);
            before = p.clone();
            p.mixer.tracks[0].pan = 0.5;
            let last = Change::between(&before, &p);
            let usable_order = if undo { last.order } else { first.order };
            let mut history = ArrangementHistory::default();
            if undo {
                history.undo = vec![first, mixed, last];
            } else {
                history.redo = vec![last, mixed, first];
            }

            history.forget_pattern(0, None, &mut HashMap::new());
            let stack = if undo { &history.undo } else { &history.redo };
            assert_eq!(
                stack.iter().map(|step| step.order).collect::<Vec<_>>(),
                [usable_order]
            );
        }
    }

    #[test]
    fn forgotten_pattern_step_blocks_dependent_loop_edits_on_both_stacks() {
        let remaining = [true, false].map(|undo| {
            let mut p = Project::new();
            p.arrangement.tracks.push(PlaylistTrack {
                id: 1,
                name: "Playlist".into(),
                color: 0,
                mute: false,
            });
            p.patterns.push(Pattern::new(2, "P"));
            let clip = pattern_clip(3, 2);
            let region = |end_tick| {
                Some(LoopRegion {
                    start_tick: 0,
                    end_tick,
                    enabled: true,
                })
            };
            p.arrangement.loop_region = region(960);
            if undo {
                p.arrangement.clips.push(clip.clone());
            }
            let mut middle = p.clone();
            middle.arrangement.loop_region = region(1920);
            let mut last = middle.clone();
            last.arrangement.loop_region = region(2880);
            if undo {
                // Undo encounters the combined clip deletion and loop edit first.
                last.arrangement.clips.clear();
            } else {
                // Redo encounters the combined clip creation and loop edit first.
                middle.arrangement.clips.push(clip.clone());
                last.arrangement.clips.push(clip);
            }
            let first = Change::between(&p, &middle);
            let second = Change::between(&middle, &last);
            let mut history = if undo {
                ArrangementHistory {
                    undo: vec![first, second],
                    ..Default::default()
                }
            } else {
                ArrangementHistory {
                    redo: vec![second, first],
                    ..Default::default()
                }
            };
            history.forget_pattern(2, Some(1), &mut HashMap::new());
            (history.undo.len(), history.redo.len())
        });
        assert_eq!(remaining, [(0, 0), (0, 0)], "undo case, then redo case");
    }

    #[test]
    fn deleting_pattern_drops_shifted_slots_and_releases_history_bytes() {
        let mut p = Project::new();
        p.arrangement.tracks.push(PlaylistTrack {
            id: 1,
            name: "Playlist".into(),
            color: 0,
            mute: false,
        });
        p.patterns.push(Pattern::new(2, "Deleted"));
        let mut before = p.clone();
        p.patterns.push(Pattern::new(3, "Shifted"));
        let shifted = Change::between(&before, &p);
        before = p.clone();
        p.arrangement.clips.push(pattern_clip(4, 0));
        let other_clip = Change::between(&before, &p);
        let other_order = other_clip.order;
        let mut histories = Histories {
            current: Default::default(),
            patterns: Default::default(),
            arrangement: ArrangementHistory {
                undo: vec![shifted, other_clip],
                ..Default::default()
            },
            trim: Default::default(),
            floors: HashMap::from([(3, (17, 4))]),
            protected: Default::default(),
        };
        let base = Histories::usage_of(
            &histories.current,
            &histories.patterns,
            &ArrangementHistory::default(),
            &HashMap::new(),
            &histories.trim,
        )
        .2;

        histories
            .arrangement
            .forget_pattern(2, Some(1), &mut histories.floors);

        assert!(histories.floors.is_empty());
        assert_eq!(histories.arrangement.undo.len(), 1);
        assert!(histories.arrangement.redo.is_empty());
        let retained = &histories.arrangement.undo[0];
        assert_eq!(retained.order, other_order);
        assert_eq!(
            histories.usage(),
            (
                1,
                0,
                base + std::mem::size_of::<Change>() + retained.bytes(&mut HashMap::new())
            )
        );
        p.patterns.remove(1);
        retained.apply(&mut p, true);
        assert!(p.arrangement.clips.is_empty());
        retained.apply(&mut p, false);
        assert_eq!(p.arrangement.clips[0].content, pattern_clip(4, 0).content);
        assert_eq!(p.patterns[1].id, 3);
    }

    #[test]
    fn maximum_shape_geometry_delta_shares_curve_payloads_and_has_bounded_retention() {
        let mut p = Project::new();
        p.arrangement.tracks.push(PlaylistTrack {
            id: 1,
            name: "T".into(),
            color: 0,
            mute: false,
        });
        let points: CurvePoints = (0..16000)
            .map(|n| AutomationPoint {
                tick: n,
                value: 0.5,
                mode: SegmentMode::Hold,
            })
            .collect::<Vec<_>>()
            .into();
        for i in 0..100000 {
            p.arrangement.clips.push(Clip {
                id: i + 2,
                track: 1,
                name: String::new(),
                start_tick: i as u64,
                muted: true,
                content: if i < 62 {
                    ClipContent::Automation {
                        target: AutomationTarget::ChannelPan { channel: 500000 },
                        priority: i + 200000,
                        offset_tick: 0,
                        length_ticks: 1,
                        points: points.clone(),
                    }
                } else {
                    ClipContent::Pattern {
                        pattern: 0,
                        offset_tick: 0,
                        length_ticks: 1,
                    }
                },
            });
        }
        let began = std::time::Instant::now();
        let mut candidate = p.clone();
        candidate.arrangement.clips[0].start_tick += 1;
        let change = Change::between(&p, &candidate);
        assert_eq!(change.clips.len(), 1);
        let mut allocations = HashMap::new();
        let bytes = change.bytes(&mut allocations) + allocations.values().sum::<usize>();
        assert_eq!(allocations.len(), 1);
        assert!(bytes < 400000);
        let ClipContent::Automation { points: after, .. } = &candidate.arrangement.clips[0].content
        else {
            panic!()
        };
        assert!(points.shares_allocation(after));
        eprintln!(
            "scale probe: 100000 clips, 992000 supplied points, one geometry candidate/delta {:?}, retained {} bytes",
            began.elapsed(),
            bytes
        );
    }
}
