//! Stage a pattern write without changing the open project. Media, history,
//! revision checks and publication belong to the session.
use crate::{
    DEFAULT_KEY, DEFAULT_VELOCITY, MAX_NOTES_PER_PATTERN, MAX_STEPS, Note, Project,
    mixer::SourceKey,
    model::MAX_TICKS,
    sampler_edit::{ChannelEdit, Playback, SamplerEdit, TimingError},
};
use grooviq_engine::{InstrumentKind, MAX_CHANNELS, STEP_TICKS};

const MAX_ROWS: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteMode {
    Notes,
    Steps,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteError {
    MissingEdit,
    MissingPattern,
    NeedsSlices,
    NoCuts,
    NoPlayableSlices,
    Timing(TimingError),
    TooLong,
    TooManyRows,
    TooManyChannels { requested: usize, available: usize },
    TooManyNotes,
    ChannelIdsExhausted,
    NoteIdsExhausted,
}

#[derive(Debug)]
pub struct SliceWrite {
    pub project: Project,
    pub replaced_notes: usize,
    pub added_notes: usize,
    pub new_channels: Vec<u32>,
    pub existing_channels: usize,
}

struct Hit {
    slice: u64,
    key: u8,
    tick: u32,
    length: u32,
}

fn hits(edit: &SamplerEdit, bpm: f32, mode: WriteMode) -> Result<Vec<Hit>, WriteError> {
    if mode == WriteMode::Notes && edit.mode != Playback::Slices {
        return Err(WriteError::NeedsSlices);
    }
    let slices = edit.map.slices();
    if slices.len() < 2 {
        return Err(WriteError::NoCuts);
    }
    let tempo = edit.tempo.as_ref().map_or(bpm, |t| t.value);
    let timing = edit.off_timing(tempo).map_err(WriteError::Timing)?;
    let trim = timing.trim();
    let frames = trim.end - trim.start;
    let extent = timing.pattern_tick(frames, false);
    if extent > u64::from(MAX_TICKS) {
        return Err(WriteError::TooLong);
    }
    // A hit near the loop boundary belongs to its last cell, even when
    // the whole sound is shorter than half a sixteenth.
    let last_step = timing
        .pattern_tick(frames, true)
        .saturating_sub(u64::from(STEP_TICKS));
    let mut hits = Vec::new();
    for (i, (slice, slot)) in slices
        .iter()
        .zip(timing.boundaries().windows(2))
        .enumerate()
    {
        let start = slot[0].max(trim.start);
        let end = slot[1].min(trim.end);
        if start >= end || slice.settings.muted || slice.settings.gain == 0. {
            continue;
        }
        // Keep silent gaps. The trim, not the first unmuted hit, is tick zero.
        let frame = start - trim.start;
        let tick = timing.pattern_tick(frame, false);
        let until = timing.pattern_tick(end - trim.start, false);
        // Trim remnants can be shorter than half a tick or quantize
        // to the same endpoint. Interior collisions still refuse the write.
        if (start > slot[0] || end < slot[1])
            && (tick == until || timing.pattern_tick(end - start, false) == 0)
        {
            continue;
        }
        if tick == until {
            return Err(WriteError::Timing(TimingError::Collision { interval: i }));
        }
        let (tick, length) = match mode {
            WriteMode::Notes => (tick, until - tick),
            WriteMode::Steps => (
                timing.pattern_tick(frame, true).min(last_step),
                u64::from(STEP_TICKS),
            ),
        };
        hits.push(Hit {
            slice: slice.id,
            key: slice.key,
            tick: tick as u32,
            length: length as u32,
        });
    }
    Ok(hits)
}

/// Build the same candidate for a preview and a confirmed write. The caller
/// must still admit its media, mixer, history and archive before committing it.
pub fn plan(project: &Project, source: u32, mode: WriteMode) -> Result<SliceWrite, WriteError> {
    let channel = project
        .channels
        .iter()
        .find(|c| c.id == source && c.instrument == InstrumentKind::Sampler)
        .ok_or(WriteError::MissingEdit)?;
    let edit = channel.recipe().ok_or(WriteError::MissingEdit)?;
    let sig = project.time_signature;
    let bar = u32::from(sig.beats) * 3840 / u32::from(sig.unit.max(1));
    let mut hits = hits(edit, project.bpm, mode)?;
    let rows = if mode == WriteMode::Steps {
        hits.len()
    } else {
        0
    };
    if rows > MAX_ROWS {
        return Err(WriteError::TooManyRows);
    }
    if project.channels.len() + rows > MAX_CHANNELS {
        return Err(WriteError::TooManyChannels {
            requested: rows,
            available: MAX_CHANNELS.saturating_sub(project.channels.len()),
        });
    }
    let index = project
        .patterns
        .iter()
        .position(|p| p.id == project.current_pattern)
        .ok_or(WriteError::MissingPattern)?;
    let pattern = &project.patterns[index];
    let last = hits.last_mut().ok_or(WriteError::NoPlayableSlices)?;
    // A small overrun shouldn't add a whole bar. Never extend a shorter
    // note through silence, or cut off a new hit on or beyond the line.
    if mode == WriteMode::Notes && bar != 0 && last.tick + last.length > pattern.steps * STEP_TICKS
    {
        let end = last.tick + last.length;
        let over = end % bar;
        let line = end - over;
        if over < STEP_TICKS / 2 && last.tick < line {
            last.length = last.length.min(line - last.tick);
        }
    }
    let replaced_notes = pattern.notes.iter().filter(|n| n.channel == source).count();
    if pattern.notes.len() - replaced_notes + hits.len() > MAX_NOTES_PER_PATTERN {
        return Err(WriteError::TooManyNotes);
    }
    let end = hits.iter().map(|h| h.tick + h.length).max().unwrap();
    let steps = super::required_steps(pattern.steps, end, bar);
    if steps > MAX_STEPS {
        return Err(WriteError::TooLong);
    }

    // Independent One rows stay recognizable across trims, renames and reopens.
    let existing_channels = if mode == WriteMode::Steps {
        project
            .channels
            .iter()
            .filter(|row| row.id != source && row.instrument == InstrumentKind::Sampler)
            .filter_map(|row| row.recipe())
            .filter(|other| {
                matches!(other.mode, Playback::One(_)) && other.source.sha256 == edit.source.sha256
            })
            .count()
    } else {
        0
    };
    let mut candidate = project.clone();
    let mut new_channels = Vec::with_capacity(rows);
    if mode == WriteMode::Steps {
        let route = project
            .mixer
            .sources
            .iter()
            .find(|r| r.source == SourceKey::Channel(source));
        let name = if channel.name.trim().is_empty() {
            "Slice"
        } else {
            &channel.name
        };
        for hit in &hits {
            let id = candidate.take_id().ok_or(WriteError::ChannelIdsExhausted)?;
            let mut row = channel.clone();
            row.id = id;
            row.name = format!("{name} {}", hit.key - DEFAULT_KEY + 1);
            row.mute = false;
            row.choke = 0;
            row.sampler.insert("root".into(), f32::from(DEFAULT_KEY));
            let Some(ChannelEdit::Verified(recipe)) = row.sampler_edit.as_deref_mut() else {
                return Err(WriteError::MissingEdit);
            };
            recipe.mode = Playback::One(hit.slice);
            candidate.channels.push(row);
            if let Some(route) = route {
                let mut copy = route.clone();
                copy.source = SourceKey::Channel(id);
                candidate.mixer.sources.push(copy);
            }
            new_channels.push(id);
        }
    }

    let pattern = &mut candidate.patterns[index];
    pattern.notes.retain(|n| n.channel != source);
    pattern.steps = steps;
    for (i, hit) in hits.iter().enumerate() {
        let id = pattern.take_note_id().ok_or(WriteError::NoteIdsExhausted)?;
        let (channel, key) = match mode {
            WriteMode::Notes => (source, hit.key),
            WriteMode::Steps => (new_channels[i], DEFAULT_KEY),
        };
        pattern.notes.push(Note {
            id,
            channel,
            tick: hit.tick,
            length: hit.length,
            key,
            velocity: DEFAULT_VELOCITY,
            slide: false,
        });
    }
    Ok(SliceWrite {
        project: candidate,
        replaced_notes,
        added_notes: hits.len(),
        new_channels,
        existing_channels,
    })
}
