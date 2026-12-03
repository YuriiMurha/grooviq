//! Source records describe the audio entering the mixer, before any compensation.
use super::memory::{MixerMemory, Reservation};
use super::{PrepareError, bytes, reserved};
use crate::{BLOCK, ControlError};
use grooviq_dsp::HostTransport;

pub(super) const LIVE_MAX_ARRIVAL: u64 = 1_048_576;
const LIVE_RECORDS: usize = LIVE_MAX_ARRIVAL.div_ceil(BLOCK as u64) as usize + 2;

pub(crate) struct LiveClock {
    history: ClockHistory,
    _charge: Reservation,
}

impl LiveClock {
    pub(crate) fn prepare(memory: &mut MixerMemory) -> Result<Self, ControlError> {
        let history = ClockHistory::reserve(LIVE_RECORDS, BLOCK as u32)
            .map_err(|_| ControlError::BuildFailed)?;
        let charge =
            memory.reserve_fixed(history.bytes().map_err(|_| ControlError::BuildFailed)?)?;
        Ok(Self {
            history,
            _charge: charge,
        })
    }

    pub(crate) fn record(&mut self, transport: HostTransport) {
        self.history.push(transport);
    }

    pub(crate) fn history(&self) -> &ClockHistory {
        &self.history
    }
}

#[derive(Default)]
pub(crate) struct ClockHistory {
    records: Vec<Option<HostTransport>>,
    first: usize,
    len: usize,
    // Zero for a renderer accepting arbitrary nonempty block lengths.
    block: u32,
}

impl ClockHistory {
    pub(super) fn capacity(arrival: u64) -> Result<usize, PrepareError> {
        if arrival == 0 {
            return Ok(0);
        }
        let frames = arrival.checked_add(1).ok_or(PrepareError::Overflow)?;
        usize::try_from(frames).map_err(|_| PrepareError::Overflow)
    }

    pub(super) fn reserve(capacity: usize, block: u32) -> Result<Self, PrepareError> {
        let mut records = reserved(capacity)?;
        records.resize(capacity, None);
        Ok(Self {
            records,
            block,
            ..Self::default()
        })
    }

    pub(super) fn bytes(&self) -> Result<u64, PrepareError> {
        bytes(&self.records)
    }

    pub(super) fn clear(&mut self) {
        self.first = 0;
        self.len = 0;
    }

    pub(super) fn push(&mut self, host: HostTransport) {
        let capacity = self.records.len();
        if capacity == 0 || host.frames == 0 {
            return;
        }
        if end(&host).is_none() || (self.block != 0 && host.frames != self.block) {
            self.clear();
            return;
        }
        if self.len != 0 {
            let last = self.record(self.len - 1);
            if end(last) != Some(host.frame)
                || last.sample_rate.to_bits() != host.sample_rate.to_bits()
                || last.stream_generation != host.stream_generation
            {
                self.clear();
            }
        }
        let index = (self.first + self.len) % capacity;
        self.records[index] = Some(host);
        if self.len == capacity {
            self.first = (self.first + 1) % capacity;
        } else {
            self.len += 1;
        }
    }

    fn record(&self, index: usize) -> &HostTransport {
        self.records[(self.first + index) % self.records.len()]
            .as_ref()
            .expect("retained source record")
    }

    /// The containing record, or the first retained record if `frame` is too early.
    fn at_or_after(&self, frame: u64) -> Option<&HostTransport> {
        if self.len == 0 {
            return None;
        }
        let index = if self.block != 0 {
            let elapsed = frame.saturating_sub(self.record(0).frame);
            usize::try_from(elapsed / u64::from(self.block)).ok()?
        } else {
            let (mut lo, mut hi) = (0, self.len);
            while lo < hi {
                let mid = lo + (hi - lo) / 2;
                if end(self.record(mid))? <= frame {
                    lo = mid + 1;
                } else {
                    hi = mid;
                }
            }
            lo
        };
        (index < self.len).then(|| self.record(index))
    }
}

fn end(transport: &HostTransport) -> Option<u64> {
    transport.frame.checked_add(u64::from(transport.frames))
}

#[derive(Clone, Copy)]
pub(super) enum StageSources<'a> {
    History(&'a ClockHistory),
    Projected(&'a Projection),
}

impl StageSources<'_> {
    pub(super) fn at_or_after(self, index: usize, frame: u64) -> Option<HostTransport> {
        match self {
            Self::History(history) => history.at_or_after(frame).copied(),
            Self::Projected(projection) => projection.at_or_after(index, frame),
        }
    }
}

/// A worker claim reads only these owned values. Fixed live blocks need at most two
/// records per distinct arrival; a variable block can intersect one per sample.
pub(super) struct Projection {
    stride: usize,
    spans: Vec<Option<HostTransport>>,
    lengths: Vec<usize>,
}

impl Projection {
    pub(super) fn estimate(arrivals: usize, stride: usize) -> Result<u64, PrepareError> {
        let item = stride
            .checked_mul(size_of::<Option<HostTransport>>())
            .and_then(|bytes| bytes.checked_add(size_of::<usize>()))
            .ok_or(PrepareError::Overflow)?;
        arrivals
            .checked_mul(item)
            .map(|bytes| bytes as u64)
            .ok_or(PrepareError::Overflow)
    }

    pub(super) fn reserve(arrivals: usize, stride: usize) -> Result<Self, PrepareError> {
        let count = arrivals.checked_mul(stride).ok_or(PrepareError::Overflow)?;
        let mut spans = reserved(count)?;
        spans.resize(count, None);
        let mut lengths = reserved(arrivals)?;
        lengths.resize(arrivals, 0);
        Ok(Self {
            stride,
            spans,
            lengths,
        })
    }

    pub(super) fn bytes(&self) -> Result<u64, PrepareError> {
        bytes(&self.spans)?
            .checked_add(bytes(&self.lengths)?)
            .ok_or(PrepareError::Overflow)
    }

    pub(super) fn bind(
        &mut self,
        history: &ClockHistory,
        arrivals: &[u64],
        transport: &HostTransport,
    ) {
        debug_assert_eq!(arrivals.len(), self.lengths.len());
        for ((slots, used), &arrival) in self
            .spans
            .chunks_exact_mut(self.stride)
            .zip(&mut self.lengths)
            .zip(arrivals)
        {
            *used = 0;
            let Some(limit) = end(transport).and_then(|frame| frame.checked_sub(arrival)) else {
                continue;
            };
            let mut cursor = transport.frame.saturating_sub(arrival);
            for slot in slots {
                let Some(span) = history.at_or_after(cursor) else {
                    break;
                };
                if span.frame >= limit || cursor >= limit {
                    break;
                }
                *slot = Some(*span);
                *used += 1;
                cursor = end(span).expect("recorded frames are representable");
            }
            debug_assert!(
                cursor >= limit || history.at_or_after(cursor).is_none_or(|s| s.frame >= limit)
            );
        }
    }

    fn at_or_after(&self, index: usize, frame: u64) -> Option<HostTransport> {
        let start = index * self.stride;
        let spans = &self.spans[start..start + self.lengths[index]];
        spans
            .get(spans.partition_point(|span| {
                span.as_ref().and_then(end).is_some_and(|end| end <= frame)
            }))
            .copied()
            .flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grooviq_dsp::HostDomain;

    fn epoch(frame: u64, frames: u32) -> HostTransport {
        HostTransport {
            frame,
            frames,
            sample_rate: 48_000.0,
            domain: HostDomain::Song,
            bpm: 107.0,
            playing: true,
            anchor_frame: frame,
            anchor_tick: 317.0,
            shift: 2,
            loop_start: 15,
            loop_end: 960,
            stream_generation: 1,
            discontinuity: 1,
            changed: true,
        }
    }

    #[test]
    fn published_spans_own_the_clock_after_source_records_are_overwritten() {
        let mut history = ClockHistory::reserve(2, 4).unwrap();
        let prior = epoch(0, 4);
        let current = HostTransport {
            bpm: 89.0,
            discontinuity: 2,
            ..epoch(4, 4)
        };
        history.push(prior);
        history.push(current);
        let mut projection = Projection::reserve(1, 2).unwrap();
        projection.bind(&history, &[1], &current);
        history.push(epoch(8, 4));
        history.push(epoch(12, 4));
        assert_eq!(history.at_or_after(3), Some(&epoch(8, 4)));
        assert_eq!(projection.at_or_after(0, 3), Some(prior));
        assert_eq!(projection.at_or_after(0, 4), Some(current));
    }

    #[test]
    fn fixed_history_projects_the_maximum_delay_after_ring_wrap() {
        let mut history = ClockHistory::reserve(LIVE_RECORDS, BLOCK as u32).unwrap();
        let stride = BLOCK as u64;
        for i in 0..LIVE_RECORDS + 7 {
            history.push(epoch(i as u64 * stride, BLOCK as u32));
        }
        let current = *history.record(history.len - 1);
        let arrival = LIVE_MAX_ARRIVAL - 1;
        let before = current.frame - LIVE_MAX_ARRIVAL;
        let mut projection = Projection::reserve(1, 2).unwrap();
        projection.bind(&history, &[arrival], &current);
        assert!(history.at_or_after(before - 2 * stride).unwrap().frame > before - 2 * stride);
        assert_eq!(
            projection.at_or_after(0, before + 1),
            Some(epoch(before, BLOCK as u32))
        );
        assert_eq!(
            projection.at_or_after(0, before + stride),
            Some(epoch(before + stride, BLOCK as u32))
        );
        assert_eq!(projection.at_or_after(0, before + 2 * stride), None);
    }

    #[test]
    fn variable_history_retains_one_frame_records_and_drops_incompatible_provenance() {
        let mut history = ClockHistory::reserve(ClockHistory::capacity(3).unwrap(), 0).unwrap();
        for frame in 7..14 {
            history.push(epoch(frame, 1));
        }
        history.push(epoch(9_000, 0));
        assert_eq!(history.at_or_after(10), Some(&epoch(10, 1)));
        assert_eq!(history.at_or_after(11), Some(&epoch(11, 1)));
        assert_eq!(history.at_or_after(14), None);

        let tempo = HostTransport {
            bpm: 89.0,
            discontinuity: 3,
            ..epoch(14, 3)
        };
        history.push(tempo);
        assert_eq!(history.at_or_after(13), Some(&epoch(13, 1)));
        assert_eq!(
            history.at_or_after(15).and_then(|host| host.span(1, 1)),
            tempo.span(1, 1)
        );
        assert!(!tempo.span(1, 1).unwrap().changed);

        let gap = epoch(20, 1);
        history.push(gap);
        assert_eq!(history.at_or_after(16), Some(&gap));
        let generation = HostTransport {
            stream_generation: 2,
            ..epoch(21, 1)
        };
        history.push(generation);
        assert_eq!(history.at_or_after(20), Some(&generation));
        let rate = HostTransport {
            sample_rate: 44_100.0,
            ..generation.span(1, 0).unwrap()
        };
        history.push(HostTransport { frames: 1, ..rate });
        assert_eq!(history.at_or_after(21).unwrap().frame, 22);
        assert_eq!(history.at_or_after(21).unwrap().sample_rate, 44_100.0);
        history.push(epoch(u64::MAX, 1));
        assert_eq!(history.at_or_after(22), None);
    }
}
