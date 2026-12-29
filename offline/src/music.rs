use crate::warp::{Stereo, check, pitch};
use crate::{RenderError, StereoView};
use std::ops::Range;
use std::sync::atomic::AtomicBool;
use timestretch::{
    Backend, Parameters, PitchRatio, PreparedSession, ProcessStatus, RatioConstraint,
    SessionConfig, SessionError, SourceAccess, TempoRate,
};

impl From<SessionError> for RenderError {
    fn from(_: SessionError) -> Self {
        Self::Processor
    }
}

#[derive(Debug, Default)]
pub(crate) struct Section {
    pub source: Range<usize>,
    pub dest: Range<usize>,
    pub cents: i16,
    pub tempo: f64,
}

// Read the original planar channels on demand. No full-size interleaved
// copy or extra output allocation for a ten-minute source.
pub(crate) fn stretch(
    input: StereoView<'_>,
    section: &Section,
    overlap: usize,
    isolated: bool,
    cancel: &AtomicBool,
    mut write: impl FnMut(usize, [f32; 2]),
) -> Result<(), RenderError> {
    check(cancel)?;
    let period = if isolated {
        crate::drums::tail_period(input, &section.source, cancel)?
    } else {
        None
    };
    let tempo = section.tempo;
    let lead = 4096usize;
    let length = section.dest.len() + overlap;
    let total = lead + section.source.len() + (overlap as f64 * tempo).ceil() as usize + lead;
    let desired = pitch(section.cents);
    let mut config = SessionConfig {
        backend: Backend::Portable,
        channels: 2,
        source_sample_rate: input.rate,
        output_sample_rate: input.rate,
        source_access: SourceAccess::Seekable,
        source_frames: Some(total as u64),
        parameters: Parameters {
            tempo: TempoRate::new(tempo)?,
            pitch: PitchRatio::new(desired)?,
            constraint: RatioConstraint::PreserveDuration,
        },
        ..Default::default()
    };
    let mut session = PreparedSession::new(config.clone())?.activate();
    let initial = session.applied_parameters().achieved_pitch;
    if initial != desired {
        let corrected = (desired * desired / initial).max(0.25 * tempo);
        config.parameters.pitch = PitchRatio::new(corrected)?;
        check(cancel)?;
        drop(session);
        session = PreparedSession::new(config)?.activate();
    }
    let skip = (lead as f64 * session.applied_parameters().achieved_stretch).round() as usize;
    let mut buffer = vec![0.; 2048];
    let mut written = 0;
    while !session.finished() && written < length {
        check(cancel)?;
        match session.advance(32).status {
            ProcessStatus::Fault | ProcessStatus::Paused | ProcessStatus::NeedAcknowledgement => {
                return Err(RenderError::Processor);
            }
            ProcessStatus::NeedSource => {
                let request = session.source_request().ok_or(RenderError::Processor)?;
                let n = request.frames.min(buffer.len() / 2);
                for (j, pair) in buffer[..2 * n]
                    .as_chunks_mut::<2>()
                    .0
                    .iter_mut()
                    .enumerate()
                {
                    let pos = request.start_frame as usize + j;
                    let index = if isolated {
                        let n = section.source.len();
                        if (lead..lead + n).contains(&pos) {
                            Some(section.source.start + pos - lead)
                        } else if pos >= lead + n
                            && let Some(lag) = period
                        {
                            Some(section.source.end - lag + (pos - lead - n) % lag)
                        } else {
                            let k =
                                (pos as isize - lead as isize).rem_euclid(2 * n as isize) as usize;
                            Some(section.source.start + k.min(2 * n - 1 - k))
                        }
                    } else {
                        (section.source.start + pos)
                            .checked_sub(lead)
                            .filter(|&i| i < input.left.len())
                    };
                    if let Some(i) = index {
                        pair.copy_from_slice(&[input.left[i], input.right[i]]);
                    } else {
                        pair.fill(0.);
                    }
                }
                session.supply(request, &buffer[..2 * n])?;
            }
            _ => {}
        }
        let stamp = session.read_output(&mut buffer)?;
        for (i, pair) in buffer[..2 * stamp.frames]
            .as_chunks::<2>()
            .0
            .iter()
            .enumerate()
        {
            if stamp.start_frame as usize + i >= skip && written < length {
                write(written, *pair);
                written += 1;
            }
        }
        session.acknowledge(stamp.consumed(stamp.frames)?)?;
    }
    if written != length {
        return Err(RenderError::Processor);
    }
    Ok(())
}

pub(crate) fn fade(i: usize, frames: usize) -> f32 {
    if frames <= 1 {
        return 1.;
    }
    (0.5 - 0.5 * libm::cos(std::f64::consts::PI * i as f64 / (frames - 1) as f64)) as f32
}

pub(crate) fn music(
    input: StereoView<'_>,
    sections: &[Section],
    out: &mut Stereo,
    cancel: &AtomicBool,
) -> Result<(), RenderError> {
    for (i, section) in sections.iter().enumerate() {
        let previous = out.left.len() - section.dest.start;
        let overlap = sections.get(i + 1).map_or(0, |next| {
            (input.rate as usize / 200)
                .min(next.dest.len() / 2)
                .min(section.dest.len() / 2)
        });
        let write = |j: usize, [l, r]: [f32; 2]| {
            if j < previous {
                let k = section.dest.start + j;
                let mix = fade(j, previous);
                out.left[k] = out.left[k] * (1. - mix) + l * mix;
                out.right[k] = out.right[k] * (1. - mix) + r * mix;
            } else {
                out.left.push(l);
                out.right.push(r);
            }
        };
        stretch(input, section, overlap, false, cancel, write)?;
    }
    Ok(())
}
