//! Undo and redo of note changes to the current pattern.
//!
//! Every note change (a [`crate::notes::NotesEdit`], one step edit, one recorded take) is kept
//! as a [`NoteChange`]: the changed notes as they were and as they became, by id. A recorded
//! take is committed poll by poll; its commits join its step (see [`NoteHistory::record`]).
//! Undo puts the old notes back under their own ids; redo puts the new ones back. Ids are
//! never handed out twice (`Pattern::take_note_id` only moves forward), so a note brought back
//! can never meet another note with its id. The history is per project and never saved.
//!
//! Each step carries its own before and after lengths. A late note joins its open take
//! and extends every subsequent snapshot that would contain that note. A manual resize
//! closes the take, so a late note can never reach back across the resize.

use crate::model::{MAX_NOTES_PER_PATTERN, Note, Pattern};
use crate::session::SessionError;
use std::collections::{HashMap, HashSet, VecDeque};

/// The most note changes undo goes back through; the oldest drops past it.
pub const MAX_UNDO: usize = 200;
/// The most notes the history keeps over all its changes (about 48 MB): 200 moves of a full
/// pattern would hold 40 million. The oldest changes drop past it; the newest always stays.
pub const MAX_UNDO_NOTES: usize = 2_000_000;

/// One note change to a pattern, and so its exact inverse.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct NoteChange {
    /// The changed notes as they were: deleted ones in full, and updated ones' old values.
    before: Vec<Note>,
    /// The changed notes as they became: added ones in full, and updated ones' new values.
    after: Vec<Note>,
}

impl NoteChange {
    pub(crate) fn single_channel(&self) -> Option<u32> {
        let mut notes = self.before.iter().chain(&self.after);
        let id = notes.next()?.channel;
        notes.all(|n| n.channel == id).then_some(id)
    }

    pub(crate) fn notes(&self) -> (&[Note], &[Note]) {
        (&self.before, &self.after)
    }

    pub(crate) fn added(mut notes: Vec<Note>) -> Self {
        notes.shrink_to_fit();
        Self {
            before: Vec::new(),
            after: notes,
        }
    }
    /// A change of no notes: an edit that only grew the pattern (it resubmitted notes as they
    /// were, after the length was shortened by hand). Its growth is its whole effect.
    pub(crate) fn none() -> Self {
        Self {
            before: Vec::new(),
            after: Vec::new(),
        }
    }

    /// What changed from `old` to `new`, or `None` if their notes are the same.
    pub(crate) fn between(old: &Pattern, new: &Pattern) -> Option<Self> {
        // Edits keep the order of the notes they leave and add at the end: skip the common
        // start, then match the rest by id.
        let same = old
            .notes
            .iter()
            .zip(&new.notes)
            .take_while(|(a, b)| a == b)
            .count();
        let (old_rest, new_rest) = (&old.notes[same..], &new.notes[same..]);
        if old_rest.is_empty() && new_rest.is_empty() {
            return None;
        }
        let mut was: HashMap<u32, &Note> = old_rest.iter().map(|n| (n.id, n)).collect();
        let mut before = Vec::new();
        let mut after = Vec::new();
        for n in new_rest {
            match was.remove(&n.id) {
                Some(o) if o == n => {}
                Some(o) => {
                    before.push(*o);
                    after.push(*n);
                }
                None => after.push(*n),
            }
        }
        before.extend(was.into_values().copied());
        if before.is_empty() && after.is_empty() {
            // Only the order changed.
            return None;
        }
        before.sort_unstable_by_key(|n| n.id);
        after.sort_unstable_by_key(|n| n.id);
        before.shrink_to_fit();
        after.shrink_to_fit();
        Some(Self { before, after })
    }

    /// Folds `next`, a later note change, into this one if `next` only adds notes newer than
    /// every note this change touched (what a recording commit does): the added notes join
    /// `after`. Otherwise changes nothing and gives `next` back.
    fn absorb(&mut self, next: Self) -> Result<(), Self> {
        let newest = self.before.iter().chain(&self.after).map(|n| n.id).max();
        let fresh = next
            .after
            .iter()
            .all(|n| newest.is_none_or(|newest| n.id > newest));
        if !next.before.is_empty() || !fresh {
            return Err(next);
        }
        // Ids rise as notes are added: `after` stays sorted.
        self.after.extend(next.after);
        self.after.shrink_to_fit();
        Ok(())
    }

    pub(crate) fn channels_exist(&self, mut exists: impl FnMut(u32) -> bool) -> bool {
        self.before
            .iter()
            .chain(&self.after)
            .all(|n| exists(n.channel))
    }

    /// Notes held, for the history's budget.
    fn size(&self) -> usize {
        self.before.len() + self.after.len()
    }

    /// Takes `p`'s notes back to before the change (`undo`), or forward to after it; the
    /// length is stored on the step. The notes it takes out are found by id, and
    /// the ones it puts back keep theirs. Refused, with `p` half changed (callers work on a
    /// copy), if the notes would pass [`MAX_NOTES_PER_PATTERN`] (they cannot: the history is
    /// cleared by every change it does not hold).
    pub(crate) fn apply(&self, p: &mut Pattern, undo: bool) -> Result<(), SessionError> {
        let (take, put) = if undo {
            (&self.after, &self.before)
        } else {
            (&self.before, &self.after)
        };
        let ids: HashSet<u32> = take.iter().chain(put).map(|n| n.id).collect();
        p.notes.retain(|n| !ids.contains(&n.id));
        if p.notes.len() + put.len() > MAX_NOTES_PER_PATTERN {
            return Err(SessionError::TooManyNotes);
        }
        debug_assert!(
            put.iter().all(|n| n.id < p.next_note_id),
            "an id not issued"
        );
        p.notes.extend_from_slice(put);
        // Ids rise in the order notes are added: back in place, the pattern is as it was.
        p.notes.sort_unstable_by_key(|n| n.id);
        Ok(())
    }
}

/// The furthest note end in a take, with the bar length when it was committed.
#[derive(Clone, Copy, Debug)]
struct RecordedExtent {
    end: u32,
    bar: u32,
}

impl RecordedExtent {
    fn include_in(self, step: &mut Step) {
        step.before = crate::notes::grown_steps(step.before, self.end, self.bar);
        step.after = crate::notes::grown_steps(step.after, self.end, self.bar);
    }
}

#[derive(Clone, Debug)]
struct Step {
    change: std::sync::Arc<NoteChange>,
    before: u32,
    after: u32,
    take: Option<u32>,
    recorded: Option<RecordedExtent>,
    order: u64,
}

/// A recorded take's step stays open to the take's later notes (a note can complete long
/// after its take's other notes, below a newer take's step) until any other note change, an
/// undo, a redo or a clear closes every open step. Newer steps above an open one are then only
/// other takes' additions, which never touch its notes, so folding into it keeps every inverse
/// exact.
#[derive(Clone, Debug, Default)]
pub struct NoteHistory {
    undo: VecDeque<Step>,
    redo: Vec<Step>,
    /// Notes held by `undo` and `redo` together.
    notes: usize,
    pub(crate) staged: bool,
}

pub(crate) fn next_order() -> u64 {
    static ORDER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    ORDER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

impl NoteHistory {
    pub(crate) fn next_order(&self, undo: bool) -> Option<u64> {
        if undo {
            self.undo.back().map(|s| s.order)
        } else {
            self.redo.last().map(|s| s.order)
        }
    }
    pub(crate) fn clear_redo(&mut self) {
        self.clear_redo_preserving_takes();
        self.close();
    }
    pub(crate) fn clear_redo_preserving_takes(&mut self) {
        self.retain_redo(|_| false);
    }
    pub(crate) fn discard_redo_from(
        &mut self,
        order: u64,
        protected: &HashSet<u64>,
    ) -> Result<(), String> {
        if self
            .redo
            .iter()
            .any(|step| step.order >= order && protected.contains(&step.order))
        {
            return Err("A protected redo step depends on an evicted instrument addition".into());
        }
        self.retain_redo(|step| step.order < order);
        self.redo.shrink_to_fit();
        Ok(())
    }
    fn retain_redo(&mut self, keep: impl Fn(&Step) -> bool) {
        self.redo.retain(|step| {
            let retained = keep(step);
            if !retained {
                self.notes -= step.change.size();
            }
            retained
        });
    }
    pub(crate) fn bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + (self.undo.capacity() + self.redo.capacity()) * std::mem::size_of::<Step>()
            + self
                .undo
                .iter()
                .chain(&self.redo)
                .map(|s| {
                    std::mem::size_of::<NoteChange>()
                        + 2 * std::mem::size_of::<usize>()
                        + (s.change.before.capacity() + s.change.after.capacity())
                            * std::mem::size_of::<Note>()
                })
                .sum::<usize>()
    }
    pub(crate) fn largest(&self, protected: &HashSet<u64>) -> (usize, usize) {
        self.undo
            .iter()
            .chain(&self.redo)
            .filter(|s| protected.contains(&s.order))
            .fold((0, 0), |(n, b), s| {
                (
                    n.max(s.change.size()),
                    b.max(
                        (std::mem::size_of::<Step>()
                            + std::mem::size_of::<NoteChange>()
                            + 2 * std::mem::size_of::<usize>())
                            + (s.change.before.capacity() + s.change.after.capacity())
                                * std::mem::size_of::<Note>(),
                    ),
                )
            })
    }
    pub(crate) fn retained(&self) -> (usize, usize) {
        (self.undo.len() + self.redo.len(), self.notes)
    }
    pub(crate) fn take_order(&self, take: u32) -> Option<u64> {
        self.undo
            .iter()
            .rev()
            .find(|s| s.take == Some(take))
            .map(|s| s.order)
    }
    pub(crate) fn oldest_excluding(&self, protected: &HashSet<u64>) -> Option<u64> {
        self.undo
            .iter()
            .chain(&self.redo)
            .map(|s| s.order)
            .filter(|o| !protected.contains(o))
            .min()
    }
    pub(crate) fn evict_order(&mut self, order: u64) {
        let step = if let Some(i) = self.redo.iter().position(|s| s.order == order) {
            self.redo.remove(i)
        } else {
            let index = self.undo.iter().position(|s| s.order == order).unwrap();
            let removed = self.undo.remove(index).unwrap();
            // An earlier open take can be protected by this recording poll.
            // Every older snapshot now includes the evicted take permanently.
            if let Some(extent) = removed.recorded {
                for earlier in self.undo.iter_mut().take(index) {
                    extent.include_in(earlier);
                }
            }
            removed
        };
        self.notes -= step.change.size();
        self.undo.shrink_to_fit();
        self.redo.shrink_to_fit();
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    /// Forgets every change: a project replaced, or a change the history cannot undo.
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub(crate) fn push(&mut self, change: NoteChange, before: u32, after: u32) {
        self.close();
        self.add(change, None, before, after);
    }

    /// A late release belongs to its open take even below newer takes. Extend
    /// snapshots that contain the note using the bar length at this commit.
    /// The note can fit the current pattern but extend a shorter snapshot.
    pub(crate) fn record(
        &mut self,
        mut change: NoteChange,
        take: u32,
        before: u32,
        after: u32,
        bar: u32,
    ) {
        let end = change
            .after
            .iter()
            .map(|n| n.tick + n.length)
            .max()
            .unwrap_or(0);
        let extent = RecordedExtent { end, bar };
        if let Some(at) = self.undo.iter().rposition(|s| s.take == Some(take)) {
            let size = change.size();
            let step = &mut self.undo[at];
            match std::sync::Arc::make_mut(&mut step.change).absorb(change) {
                Ok(()) => {
                    self.notes += size;
                    if step.recorded.is_none_or(|previous| end > previous.end) {
                        step.recorded = Some(extent);
                    }
                    step.after = crate::notes::grown_steps(step.after, end, bar);
                    for later in self.undo.iter_mut().skip(at + 1) {
                        extent.include_in(later);
                    }
                    self.trim();
                    return;
                }
                Err(back) => change = back,
            }
        }
        self.add(change, Some((take, extent)), before, after);
    }

    fn add(
        &mut self,
        change: NoteChange,
        recording: Option<(u32, RecordedExtent)>,
        before: u32,
        after: u32,
    ) {
        self.clear_redo_preserving_takes();
        self.notes += change.size();
        self.undo.push_back(Step {
            change: std::sync::Arc::new(change),
            before,
            after,
            take: recording.map(|(take, _)| take),
            recorded: recording.map(|(_, extent)| extent),
            order: next_order(),
        });
        self.trim();
    }

    /// Closes every open take step: a take's later notes start a new step.
    pub(crate) fn close(&mut self) {
        for step in &mut self.undo {
            step.take = None;
        }
    }

    fn trim(&mut self) {
        if self.staged {
            return;
        }
        while self.undo.len() > MAX_UNDO || (self.notes > MAX_UNDO_NOTES && self.undo.len() > 1) {
            self.notes -= self.undo.pop_front().unwrap().change.size();
        }
    }

    /// The change undo would take back.
    pub(crate) fn next_undo(&self) -> Option<&NoteChange> {
        self.undo.back().map(|s| s.change.as_ref())
    }

    /// The change redo would make again.
    pub(crate) fn next_redo(&self) -> Option<&NoteChange> {
        self.redo.last().map(|s| s.change.as_ref())
    }

    pub(crate) fn next_is_recording(&self, undo: bool) -> bool {
        let next = if undo {
            self.undo.back()
        } else {
            self.redo.last()
        };
        next.is_some_and(|step| step.recorded.is_some())
    }

    pub(crate) fn length_after(&self, undo: bool) -> u32 {
        if undo {
            self.undo.back().unwrap().before
        } else {
            self.redo.last().unwrap().after
        }
    }

    /// The change from [`Self::next_undo`] was undone (open takes close): redo can make it
    /// again.
    pub(crate) fn undone(&mut self) {
        self.close();
        if let Some(step) = self.undo.pop_back() {
            self.redo.push(step);
        }
    }

    /// The change from [`Self::next_redo`] was made again (open takes close): undo can take
    /// it back.
    pub(crate) fn redone(&mut self) {
        self.close();
        if let Some(mut step) = self.redo.pop() {
            step.take = None;
            self.undo.push_back(step);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn note(id: u32) -> Note {
        Note {
            id,
            channel: 1,
            tick: 0,
            length: 240,
            key: 60,
            velocity: 0.8,
            slide: false,
        }
    }

    fn change(notes: usize) -> NoteChange {
        NoteChange {
            before: Vec::new(),
            after: (0..notes as u32).map(note).collect(),
        }
    }

    fn add(ids: std::ops::Range<u32>) -> NoteChange {
        NoteChange {
            before: Vec::new(),
            after: ids.map(note).collect(),
        }
    }

    #[test]
    fn the_history_keeps_at_most_its_note_budget_but_always_the_newest() {
        let mut h = NoteHistory::default();
        let big = MAX_UNDO_NOTES / 4;
        for _ in 0..6 {
            h.push(change(big), 16, 16);
        }
        assert_eq!(h.undo.len(), 4);
        assert_eq!(h.notes, 4 * big);
        // One change over the whole budget still stays, alone.
        h.push(change(MAX_UNDO_NOTES + 1), 16, 16);
        assert_eq!(h.undo.len(), 1);
        assert_eq!(h.notes, MAX_UNDO_NOTES + 1);
        // Moving between the stacks keeps the count; a new change drops redo's notes.
        h.push(change(3), 16, 16);
        assert_eq!(h.undo.len(), 1, "the big one dropped");
        h.undone();
        assert_eq!(h.notes, 3);
        h.push(change(2), 16, 16);
        assert_eq!((h.notes, h.redo.len()), (2, 0));
        // The live fixture's case (app/ui/e2e/m2-undo.e2e.ts): eleven edits of all 100,000
        // notes hold 200,000 changed notes each, and ten stay.
        h.clear();
        for _ in 0..11 {
            h.push(change(200_000), 16, 16);
        }
        assert_eq!(h.undo.len(), 10);
    }

    #[test]
    fn a_take_folds_only_its_own_fresh_additions() {
        let mut h = NoteHistory::default();
        h.record(add(1..3), 7, 16, 16, 3840);
        h.record(add(3..5), 7, 16, 16, 3840);
        assert_eq!(h.undo.len(), 1);
        assert_eq!(h.undo[0].change.after.len(), 4);
        assert_eq!(h.notes, 4);
        // An addition under an id the take already holds is not a fresh one.
        h.record(add(4..6), 7, 16, 16, 3840);
        assert_eq!(h.undo.len(), 2);
        assert_eq!(h.undo[0].change.after.len(), 4);
        // Another take opens its own step.
        h.record(add(6..7), 8, 16, 16, 3840);
        assert_eq!(h.undo.len(), 3);
        // A change that is not a pure addition never folds in: it opens its own step (and the
        // take goes on there).
        let mut update = add(1..2);
        update.before = vec![note(1)];
        h.record(update, 8, 16, 16, 3840);
        assert_eq!(h.undo.len(), 4);
        h.record(add(9..10), 8, 16, 16, 3840);
        assert_eq!(h.undo.len(), 4);
        // Any other change closes the take: its next commit opens a step of its own.
        h.push(add(10..11), 16, 16);
        h.record(add(11..12), 8, 16, 16, 3840);
        assert_eq!(h.undo.len(), 6);
    }

    #[test]
    fn a_manual_resize_splits_an_open_take_and_replays_both_sides() {
        let mut h = NoteHistory::default();
        h.record(add(1..2), 1, 16, 32, 3840);
        h.push(NoteChange::none(), 32, 64);
        h.record(add(2..3), 1, 64, 80, 3840);
        for steps in [64, 32, 16] {
            assert_eq!(h.length_after(true), steps);
            h.undone();
        }
        for steps in [32, 64, 80] {
            assert_eq!(h.length_after(false), steps);
            h.redone();
        }
    }

    #[test]
    fn dropped_steps_keep_their_growth_for_good() {
        let mut h = NoteHistory::default();
        h.push(add(0..1), 16, 32);
        for i in 1..=MAX_UNDO as u32 {
            h.push(add(i..i + 1), 32, 32);
        }
        assert_eq!(h.undo.len(), MAX_UNDO);
        while h.can_undo() {
            assert_eq!(h.length_after(true), 32);
            h.undone();
        }
    }

    #[test]
    fn a_reordering_is_no_change() {
        let mut old = Pattern::new(0, "P");
        old.notes = vec![note(1), note(2)];
        let mut new = old.clone();
        new.notes.reverse();
        assert_eq!(NoteChange::between(&old, &new), None);
        assert_eq!(NoteChange::between(&old, &old), None);
    }
}
