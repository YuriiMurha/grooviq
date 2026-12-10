use super::runtime::{RouteMove, bytes, reserved};
use super::{
    InputId, InsertId, LatencyPlan, MASTER, MixerTrackId, PdcDelay, PdcPoint, PrepareError, Tap,
};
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

    pub(super) fn same_histories_except(
        &self,
        old: &Self,
        next: [DelayIndex; 3],
        prior: [DelayIndex; 3],
    ) -> bool {
        let next = next.map(|i| i.map(|i| i.get() as usize - 1));
        let prior = prior.map(|i| i.map(|i| i.get() as usize - 1));
        self.keys
            .iter()
            .filter(|(_, i)| !next.contains(&Some(*i)))
            .map(|(key, i)| (key, self.rings[*i].audio.capacity()))
            .eq(old
                .keys
                .iter()
                .filter(|(_, i)| !prior.contains(&Some(*i)))
                .map(|(key, i)| (key, old.rings[*i].audio.capacity())))
    }

    pub(super) fn matches_interval(
        &self,
        index: DelayIndex,
        point: PdcPoint,
        from: Option<(MixerTrackId, Tap)>,
        start: u64,
        end: u64,
    ) -> bool {
        let Some(index) = index else {
            return start == end;
        };
        let Ok(at) = self.keys.binary_search_by_key(&point, |(key, _)| key.point) else {
            return false;
        };
        let (key, slot) = self.keys[at];
        slot == index.get() as usize - 1
            && key.from == from
            && key.predecessor.is_none()
            && key.start == start
            && start + key.frames as u64 == end
    }

    /// The caller bounds the ring length and proves future writes are silent.
    pub(super) fn silent_history(&self, index: DelayIndex) -> bool {
        index.is_none_or(|index| {
            let ring = &self.rings[index.get() as usize - 1];
            let (tail, head) = ring.audio.split_at(ring.cursor);
            head.iter()
                .chain(tail)
                .skip(ring.unfilled)
                .all(|&[left, right]| left == 0.0 && right == 0.0)
        })
    }

    /// A reroute keeps the old moved ring in its outgoing owner. Both moved
    /// rings must cover the same producer and absolute interval, and every other
    /// ring must retain its exact key and charged storage.
    pub(super) fn reroute_histories(
        &self,
        old: &Self,
        arriving: DelayIndex,
        departing: DelayIndex,
        site: RouteMove,
    ) -> bool {
        let (Some(arriving), Some(departing)) = (arriving, departing) else {
            return arriving.is_none() && departing.is_none() && self.same_histories(old);
        };
        let arriving = arriving.get() as usize - 1;
        let departing = departing.get() as usize - 1;
        if self.keys.len() != old.keys.len() {
            return false;
        }
        let Some(&(key, _)) = self.keys.iter().find(|(_, i)| *i == arriving) else {
            return false;
        };
        let Some(&(prior, _)) = old.keys.iter().find(|(_, i)| *i == departing) else {
            return false;
        };
        let point = |track| PdcPoint::Audible {
            track,
            input: InputId::Main(site.source),
        };
        key.point == point(site.to)
            && key.from == Some((site.source, Tap::PostFader))
            && key.predecessor.is_none()
            && prior
                == Key {
                    point: point(site.from),
                    ..key
                }
            && self.rings[arriving].same_storage(&old.rings[departing])
            && self
                .keys
                .iter()
                .filter(|(_, i)| *i != arriving)
                .zip(old.keys.iter().filter(|(_, i)| *i != departing))
                .all(|(&(key, index), &(prior, other))| {
                    key == prior && self.rings[index].same_storage(&old.rings[other])
                })
    }

    pub(super) fn ring(&mut self, index: DelayIndex) -> Option<&mut Ring> {
        index.map(|index| &mut self.rings[index.get() as usize - 1])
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

    #[test]
    fn keyed_exclusions_keep_other_ring_provenance_and_cardinality() {
        let old = two_rings(false, MixerTrackId(1), 2);
        let stable = two_rings(true, MixerTrackId(1), 2);
        let changed_source = two_rings(true, MixerTrackId(2), 2);
        let changed_age = two_rings(true, MixerTrackId(1), 3);
        let new_scope = [NonZeroU32::new(1), None, None];
        let old_scope = [NonZeroU32::new(2), None, None];
        assert!(stable.same_histories_except(&old, new_scope, old_scope));
        assert!(!changed_source.same_histories_except(&old, new_scope, old_scope));
        assert!(!changed_age.same_histories_except(&old, new_scope, old_scope));
        assert!(!stable.same_histories_except(&old, new_scope, [None; 3]));
    }

    #[test]
    fn key_history_silence_uses_valid_samples_in_ring_order() {
        let mut bank = two_rings(false, MixerTrackId(1), 2);
        let index = NonZeroU32::new(1);
        assert!(bank.silent_history(index));
        bank.ring(index).unwrap().exchange(0.0, 0.5);
        assert!(!bank.silent_history(index));
        bank.clear(index);
        assert!(bank.silent_history(index));
        bank.ring(index).unwrap().exchange(0.5, 0.0);
        assert!(!bank.silent_history(index));
        bank.ring(index).unwrap().exchange(0.0, 0.0);
        bank.ring(index).unwrap().exchange(-0.0, 0.0);
        assert!(bank.silent_history(index));
    }

    #[test]
    fn reroute_matches_only_the_moved_main_interval_and_exact_other_histories() {
        let site = RouteMove {
            source: MixerTrackId(1),
            from: MixerTrackId(2),
            to: MixerTrackId(3),
        };
        let bank = |destination, reverse| {
            let mut bank = two_rings(reverse, site.source, 2);
            let (key, index) = &mut bank.keys[0];
            key.point = PdcPoint::Audible {
                track: destination,
                input: InputId::Main(site.source),
            };
            let moved = NonZeroU32::new(*index as u32 + 1);
            bank.keys.sort_unstable();
            (bank, moved)
        };
        let (mut old, departing) = bank(site.from, false);
        let (mut candidate, arriving) = bank(site.to, true);
        assert!(candidate.reroute_histories(&old, arriving, departing, site));
        assert!(!candidate.reroute_histories(&old, None, departing, site));
        assert!(!candidate.reroute_histories(&old, arriving, None, site));
        for change in 0..5 {
            let (mut different, arriving) = bank(site.to, true);
            match change {
                0 => different.keys[1].0.start += 1,
                1 => different.keys[1].0.from = Some((site.source, Tap::PreFader)),
                2 => different.ring(arriving).unwrap().audio.reserve_exact(4),
                3 => different.keys[0].0.from = Some((site.source, Tap::PostFader)),
                _ => different.rings[different.keys[0].1].audio.reserve_exact(4),
            };
            assert!(
                !different.reroute_histories(&old, arriving, departing, site),
                "changed history {change}"
            );
        }
        let mut only_moved = DelayBank::default();
        let only = only_moved
            .register(
                PdcDelay {
                    at: PdcPoint::Audible {
                        track: site.from,
                        input: InputId::Main(site.source),
                    },
                    frames: 2,
                },
                2,
                Some((site.source, Tap::PostFader)),
                None,
            )
            .unwrap();
        only_moved.allocate().unwrap();
        assert!(!candidate.reroute_histories(&only_moved, arriving, only, site));

        old.ring(departing).unwrap().exchange(0.25, -0.5);
        let stable = NonZeroU32::new(old.keys[0].1 as u32 + 1);
        old.ring(stable).unwrap().exchange(0.5, -0.25);
        candidate.transfer_from(&mut old);
        let stable = NonZeroU32::new(candidate.keys[0].1 as u32 + 1);
        let outgoing = old.ring(departing).unwrap();
        let incoming = candidate.ring(arriving).unwrap();
        assert_eq!(outgoing.exchange(0.0, 0.0), [0.0; 2]);
        assert_eq!(incoming.exchange(0.0, 0.0), [0.0; 2]);
        assert_eq!(outgoing.exchange(0.0, 0.0), [0.25, -0.5]);
        assert_eq!(incoming.exchange(0.0, 0.0), [0.0; 2]);
        let stable = candidate.ring(stable).unwrap();
        assert_eq!(stable.exchange(0.0, 0.0), [0.0; 2]);
        assert_eq!(stable.exchange(0.0, 0.0), [0.5, -0.25]);
    }
}
