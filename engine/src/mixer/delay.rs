use super::runtime::{bytes, reserved};
use super::{InsertId, LatencyPlan, MASTER, MixerTrackId, PdcDelay, PdcPoint, PrepareError, Tap};
use std::cmp::Ordering;
use std::num::NonZeroU32;

pub(super) type DelayIndex = Option<NonZeroU32>;

/// Destination (in the point), original tap, serial stage and absolute start time.
/// A send ID may survive a retarget, and a delay may keep its length as both ends shift.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Key {
    point: PdcPoint,
    from: Option<(MixerTrackId, Tap)>,
    predecessor: Option<InsertId>,
    start: u64,
    frames: usize,
}

pub(super) struct Ring {
    audio: Vec<[f32; 2]>,
    cursor: usize,
    unfilled: usize,
}

impl Ring {
    pub(super) fn allocate(frames: usize) -> Result<Self, PrepareError> {
        let mut audio = reserved(frames)?;
        audio.resize(frames, [0.0; 2]);
        Ok(Self {
            audio,
            cursor: 0,
            unfilled: 0,
        })
    }

    pub(super) fn bytes(&self) -> Result<u64, PrepareError> {
        bytes(&self.audio)
    }

    pub(super) fn frames(&self) -> usize {
        self.audio.len()
    }

    pub(super) fn same_storage(&self, old: &Self) -> bool {
        self.frames() == old.frames() && self.audio.capacity() == old.audio.capacity()
    }

    pub(super) fn swap_compatible(&mut self, old: &mut Self) -> bool {
        if self.audio.capacity() != old.audio.capacity() {
            return false;
        }
        std::mem::swap(self, old);
        true
    }

    pub(super) fn exchange(&mut self, l: f32, r: f32) -> [f32; 2] {
        let frame = std::mem::replace(&mut self.audio[self.cursor], [l, r]);
        self.cursor += 1;
        if self.cursor == self.audio.len() {
            self.cursor = 0;
        }
        if self.unfilled == 0 {
            frame
        } else {
            self.unfilled -= 1;
            [0.0; 2]
        }
    }

    pub(super) fn is_primed(&self) -> bool {
        self.unfilled == 0
    }

    pub(super) fn clear(&mut self) {
        // Long histories are made silent in constant time, including on the fault path.
        // Each slot is overwritten before it can be read again.
        self.unfilled = self.audio.len();
    }
}

#[derive(Default)]
pub(super) struct DelayBank {
    rings: Vec<Ring>,
    /// Sorted off-thread for a linear install-time merge; indices are in render order.
    keys: Vec<(Key, usize)>,
}

impl DelayBank {
    pub(super) fn reserve(plan: &LatencyPlan) -> Result<Self, PrepareError> {
        let count = plan.delays.iter().filter(|delay| delay.frames != 0).count();
        Ok(Self {
            rings: reserved(count)?,
            keys: reserved(count)?,
        })
    }

    pub(super) fn register(
        &mut self,
        delay: PdcDelay,
        end: u64,
        from: Option<(MixerTrackId, Tap)>,
        predecessor: Option<InsertId>,
    ) -> Result<DelayIndex, PrepareError> {
        if delay.frames == 0 {
            return Ok(None);
        }
        let index = self.rings.len();
        let slot = u32::try_from(index + 1).map_err(|_| PrepareError::Overflow)?;
        let frames = usize::try_from(delay.frames).map_err(|_| PrepareError::Overflow)?;
        self.keys.push((
            Key {
                point: delay.at,
                from,
                predecessor,
                start: end - delay.frames,
                frames,
            },
            index,
        ));
        self.rings.push(Ring {
            audio: Vec::new(),
            cursor: 0,
            unfilled: 0,
        });
        Ok(NonZeroU32::new(slot))
    }

    pub(super) fn table_bytes(&self) -> Result<u64, PrepareError> {
        bytes(&self.rings)?
            .checked_add(bytes(&self.keys)?)
            .ok_or(PrepareError::Overflow)
    }

    /// Called after checking the aggregate audio and table budget.
    pub(super) fn allocate(&mut self) -> Result<u64, PrepareError> {
        self.keys.sort_unstable();
        let mut total = 0u64;
        for &(key, index) in &self.keys {
            let ring = Ring::allocate(key.frames)?;
            total = total
                .checked_add(ring.bytes()?)
                .ok_or(PrepareError::Overflow)?;
            self.rings[index] = ring;
        }
        Ok(total)
    }

    pub(super) fn len(&self) -> usize {
        self.rings.len()
    }

    pub(super) fn render_span(&mut self, (start, end): (u32, u32)) -> DelaySpan<'_> {
        let start = start as usize;
        DelaySpan::new(start, &mut self.rings[start..end as usize])
    }

    pub(super) fn render_rings_ptr(&mut self) -> *mut Ring {
        self.rings.as_mut_ptr()
    }

    pub(super) fn frames(&self, index: DelayIndex) -> usize {
        index.map_or(0, |index| self.rings[index.get() as usize - 1].audio.len())
    }

    pub(super) fn clear(&mut self, index: DelayIndex) {
        if let Some(index) = index {
            self.rings[index.get() as usize - 1].clear();
        }
    }

    pub(super) fn reset(&mut self) {
        self.rings.iter_mut().for_each(Ring::clear);
    }

    pub(super) fn same_histories(&self, old: &Self) -> bool {
        self.keys.len() == old.keys.len()
            && self
                .keys
                .iter()
                .zip(&old.keys)
                .all(|(&(key, index), &(prior, other))| {
                    key == prior
                        && self.rings[index].audio.capacity() == old.rings[other].audio.capacity()
                })
    }

    /// Only audible Master rings may appear, disappear or change length. Equal lengths
    /// must keep the entire interval and allocation so their exchange can be shared.
    pub(super) fn terminal_histories(&self, old: &Self, new_end: u64, old_end: u64) -> bool {
        let master_audible = |key: Key, end| {
            matches!(key.point, PdcPoint::Audible { track: MASTER, .. })
                && key.start + key.frames as u64 == end
        };
        let mut next = self.keys.iter().peekable();
        let mut prior = old.keys.iter().peekable();
        loop {
            match (next.peek(), prior.peek()) {
                (Some(&&(key, index)), Some(&&(before, previous))) => {
                    match key.point.cmp(&before.point) {
                        Ordering::Less if master_audible(key, new_end) => {
                            next.next();
                        }
                        Ordering::Greater if master_audible(before, old_end) => {
                            prior.next();
                        }
                        Ordering::Equal => {
                            let compatible = if key.frames == before.frames {
                                key == before
                                    && self.rings[index].same_storage(&old.rings[previous])
                            } else {
                                master_audible(key, new_end)
                                    && master_audible(before, old_end)
                                    && key.from == before.from
                            };
                            if !compatible {
                                return false;
                            }
                            next.next();
                            prior.next();
                        }
                        _ => return false,
                    }
                }
                (Some(_), None) => return next.all(|&(key, _)| master_audible(key, new_end)),
                (None, Some(_)) => return prior.all(|&(key, _)| master_audible(key, old_end)),
                (None, None) => return true,
            }
        }
    }

    pub(super) fn transfer_from(&mut self, old: &mut Self) {
        let mut candidates = old.keys.iter().peekable();
        for &(key, index) in &self.keys {
            while candidates.peek().is_some_and(|(other, _)| *other < key) {
                candidates.next();
            }
            // The retained charges belong to their kernels, so allocations may only
            // trade places if their charged capacities agree.
            if let Some(&(_, other)) = candidates.next_if(|(other, _)| *other == key) {
                self.rings[index].swap_compatible(&mut old.rings[other]);
            }
        }
    }
}

/// A destination's contiguous render rings, addressed by the original bank indices.
pub(super) struct DelaySpan<'a> {
    start: usize,
    rings: &'a mut [Ring],
}

impl<'a> DelaySpan<'a> {
    pub(super) fn new(start: usize, rings: &'a mut [Ring]) -> Self {
        Self { start, rings }
    }

    pub(super) fn ring(&mut self, index: DelayIndex) -> Option<&mut Ring> {
        index.map(|index| &mut self.rings[index.get() as usize - 1 - self.start])
    }

    pub(super) fn apply(&mut self, index: DelayIndex, l: &mut [f32], r: &mut [f32]) {
        if let Some(ring) = self.ring(index) {
            for (l, r) in l.iter_mut().zip(r) {
                [*l, *r] = ring.exchange(*l, *r);
            }
        }
    }

    pub(super) fn clear(&mut self) {
        self.rings.iter_mut().for_each(Ring::clear);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mixer::{InputId, MASTER, SendId};

    fn two_rings(reverse: bool, from: MixerTrackId, delay_end: u64) -> DelayBank {
        let mut bank = DelayBank::default();
        for id in if reverse { [2, 1] } else { [1, 2] } {
            let original = id == 1;
            bank.register(
                PdcDelay {
                    at: PdcPoint::Audible {
                        track: MASTER,
                        input: InputId::Send(SendId(id)),
                    },
                    frames: 2,
                },
                if original { delay_end } else { 2 },
                Some((
                    if original { from } else { MixerTrackId(3) },
                    Tap::PostFader,
                )),
                None,
            )
            .unwrap();
        }
        bank.allocate().unwrap();
        bank
    }

    #[test]
    fn transition_compares_delay_key_interval_and_charge_independent_of_index() {
        let mut old = two_rings(false, MixerTrackId(1), 2);
        let mut candidate = two_rings(true, MixerTrackId(1), 2);
        assert!(candidate.same_histories(&old));
        let mut retargeted = two_rings(true, MixerTrackId(2), 2);
        assert!(
            !retargeted.same_histories(&old),
            "same SendId, different tap source"
        );
        let shifted = two_rings(true, MixerTrackId(1), 3);
        assert!(
            !shifted.same_histories(&old),
            "same length, shifted interval"
        );

        let (_, candidate_index) = candidate.keys[0];
        candidate.rings[candidate_index].audio.reserve_exact(4);
        assert!(!candidate.same_histories(&old), "ring charge differs");

        let (_, changed) = old.keys[0];
        let (_, stable) = old.keys[1];
        old.rings[changed].exchange(0.25, -0.5);
        old.rings[stable].exchange(0.5, -0.25);
        retargeted.transfer_from(&mut old);
        let (_, changed) = retargeted.keys[0];
        let (_, stable) = retargeted.keys[1];
        assert_eq!(retargeted.rings[changed].exchange(0.0, 0.0), [0.0; 2]);
        assert_eq!(retargeted.rings[stable].exchange(0.0, 0.0), [0.0; 2]);
        assert_eq!(retargeted.rings[changed].exchange(0.0, 0.0), [0.0; 2]);
        assert_eq!(retargeted.rings[stable].exchange(0.0, 0.0), [0.5, -0.25]);
    }
}
