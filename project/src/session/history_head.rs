//! One chronological choice for both the labelled action and keyboard history.
use super::*;
use crate::arrangement_history::{Change, ChannelChange};

/// The destination of a step, in device units. The UI owns display rounding and units.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub enum HistoryValue {
    Instrument {
        instrument: ChannelKind,
        values: Vec<InstrumentParam>,
    },
    Mix {
        volume: f32,
        pan: f32,
        mute: bool,
        solo: bool,
    },
    Tempo {
        bpm: f32,
    },
    Swing {
        swing: f32,
    },
    Length {
        steps: u32,
    },
    Key {
        key: Option<ProjectKey>,
    },
    Choke {
        group: u8,
    },
    Preset {
        name: Option<String>,
    },
    Rename {
        name: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HistoryHead {
    /// Opaque to the client. Never turn full-width history orders into JSON numbers.
    pub token: String,
    pub label: String,
    pub value: Option<HistoryValue>,
    pub pattern: Option<u32>,
    pub channel: Option<u32>,
}

#[derive(Clone, Copy)]
pub(super) enum Target {
    Notes(u32),
    Arrangement,
    Trim(u32),
}

#[derive(Clone, Copy)]
pub(super) struct Entry {
    pub order: u64,
    pub target: Target,
}

impl Session {
    fn arrangement_entry(&self, undo: bool) -> Option<&Change> {
        if undo {
            self.arrangement_history.undo.last()
        } else {
            self.arrangement_history.redo.last()
        }
    }

    pub(super) fn next_entry(&self, undo: bool) -> Option<Entry> {
        let notes = std::iter::once((self.project.current_pattern, &self.history))
            .chain(self.pattern_histories.iter().map(|(id, h)| (*id, h)))
            .filter_map(|(id, h)| {
                Some(Entry {
                    order: h.next_order(undo)?,
                    target: Target::Notes(id),
                })
            });
        let arrangement = self.arrangement_entry(undo).map(|c| Entry {
            order: c.order,
            target: Target::Arrangement,
        });
        let trim = if undo {
            self.trim_history.undo.last()
        } else {
            self.trim_history.redo.last()
        }
        .map(|c| Entry {
            order: c.order,
            target: Target::Trim(c.channel),
        });
        let entries = notes.chain(arrangement).chain(trim);
        if undo {
            entries.max_by_key(|e| e.order)
        } else {
            entries.min_by_key(|e| e.order)
        }
    }

    pub(super) fn history_token(&self, undo: bool, entry: Entry) -> String {
        // Recording polls can extend the same take without changing the action.
        format!("{}:{}:{}", self.generation, u8::from(undo), entry.order)
    }

    pub fn history_head(&self, undo: bool) -> Option<HistoryHead> {
        self.describe_entry(undo, self.next_entry(undo)?)
    }

    pub(super) fn describe_entry(&self, undo: bool, entry: Entry) -> Option<HistoryHead> {
        let name = |id| {
            self.project
                .channels
                .iter()
                .find(|c| c.id == id)
                .map_or("instrument", |c| c.name.as_str())
        };
        let mut pattern = None;
        let mut channel = None;
        let mut value = None;
        let label = match entry.target {
            Target::Trim(id) => {
                channel = Some(id);
                format!("Trim {}", name(id))
            }
            Target::Notes(id) => {
                pattern = Some(id);
                let history = if id == self.project.current_pattern {
                    &self.history
                } else {
                    self.pattern_histories.get(&id)?
                };
                let change = if undo {
                    history.next_undo()?
                } else {
                    history.next_redo()?
                };
                let (before, after) = change.notes();
                channel = change.single_channel();
                match (before, after) {
                    (_, notes) if history.next_is_recording(undo) => {
                        if let Some(id) = channel {
                            format!("Record on {}", name(id))
                        } else {
                            let instruments =
                                notes.iter().map(|n| n.channel).collect::<HashSet<_>>();
                            format!("Record on {} instruments", instruments.len())
                        }
                    }
                    ([], [n]) | ([n], []) => {
                        let verb = if before.is_empty() { "Add" } else { "Remove" };
                        if is_plain_step(n) {
                            format!(
                                "{verb} step {} on {}",
                                n.tick / STEP_TICKS + 1,
                                name(n.channel)
                            )
                        } else {
                            format!("{verb} note on {}", name(n.channel))
                        }
                    }
                    ([], []) => {
                        let steps = history.length_after(undo);
                        value = Some(HistoryValue::Length { steps });
                        format!("Pattern length {steps} steps")
                    }
                    ([], notes) => format!("Add {} notes", notes.len()),
                    (notes, []) => format!("Remove {} notes", notes.len()),
                    ([a], [b]) if a.id == b.id => {
                        let verb = if a.tick != b.tick || a.key != b.key {
                            "Move note"
                        } else if a.length != b.length {
                            "Resize note"
                        } else if a.velocity != b.velocity {
                            "Velocity"
                        } else {
                            "Edit note"
                        };
                        format!("{verb} on {}", name(b.channel))
                    }
                    _ => "Edit notes".into(),
                }
            }
            Target::Arrangement => {
                let change = self.arrangement_entry(undo)?;
                match &change.channel {
                    Some(ChannelChange::Added(id)) => {
                        channel = Some(*id);
                        format!("Add channel {}", name(*id))
                    }
                    Some(ChannelChange::UndoneAdd(snapshot)) => {
                        channel = Some(snapshot.channel());
                        format!("Add channel {}", snapshot.name())
                    }
                    Some(ChannelChange::Removed(snapshot)) => {
                        channel = Some(snapshot.channel());
                        format!("Remove channel {}", snapshot.name())
                    }
                    None if change.control.is_some() => {
                        let control = change.control.as_ref()?;
                        pattern = control.pattern();
                        value = control.target_value(undo);
                        let (label, id) = control.label(&self.project);
                        channel = id;
                        label
                    }
                    None => {
                        if let [delta] = change.patterns.as_slice() {
                            pattern = delta
                                .after
                                .as_ref()
                                .or(delta.before.as_ref())
                                .map(|(_, p)| p.id);
                        }
                        change.label()
                    }
                }
            }
        };
        let mut text = String::new();
        let mut chars = label
            .split_whitespace()
            .flat_map(|word| word.chars().chain(std::iter::once(' ')));
        text.extend(chars.by_ref().take(40));
        if chars.nth(1).is_some() {
            text.pop();
            text.push('…');
        }
        let label = text.trim_end().to_owned();
        Some(HistoryHead {
            token: self.history_token(undo, entry),
            label,
            value,
            pattern,
            channel,
        })
    }
}
