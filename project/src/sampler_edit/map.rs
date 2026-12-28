use std::ops::Range;

const FIRST_KEY: u8 = 60;
const CAPACITY: usize = u64::BITS as usize;

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slice<S> {
    pub id: u64,
    pub start: u64,
    pub key: u8,
    pub settings: S,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SliceMap<S> {
    frames: u64,
    trim: Range<u64>,
    slices: Vec<Slice<S>>,
    next_id: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MapError {
    InvalidBoundary,
    InvalidTrim,
    UnknownSlice,
    TooManySlices,
    NoFreeKey { reserved_keys: u64 },
    IdExhausted,
}

impl<S> SliceMap<S> {
    pub fn new(frames: u64, settings: S) -> Result<Self, MapError> {
        if frames == 0 {
            return Err(MapError::InvalidBoundary);
        }
        Ok(Self {
            frames,
            trim: 0..frames,
            slices: vec![Slice {
                id: 0,
                start: 0,
                key: FIRST_KEY,
                settings,
            }],
            next_id: 1,
        })
    }

    /// Restore persisted identity, including IDs retired by joins.
    pub fn restore(
        frames: u64,
        trim: Range<u64>,
        slices: Vec<Slice<S>>,
        next_id: u64,
    ) -> Result<Self, MapError> {
        if slices.len() > CAPACITY {
            return Err(MapError::TooManySlices);
        }
        if trim.is_empty() || trim.end > frames {
            return Err(MapError::InvalidTrim);
        }
        if slices.first().is_none_or(|s| s.start != 0)
            || slices.windows(2).any(|s| s[0].start >= s[1].start)
        {
            return Err(MapError::InvalidBoundary);
        }
        let mut keys = 0u64;
        for (i, s) in slices.iter().enumerate() {
            if s.start >= frames
                || s.id >= next_id
                || !(FIRST_KEY..=123).contains(&s.key)
                || slices[..i].iter().any(|other| other.id == s.id)
            {
                return Err(MapError::InvalidBoundary);
            }
            let bit = 1u64 << (s.key - FIRST_KEY);
            if keys & bit != 0 {
                return Err(MapError::InvalidBoundary);
            }
            keys |= bit;
        }
        Ok(Self {
            frames,
            trim,
            slices,
            next_id,
        })
    }

    pub fn frames(&self) -> u64 {
        self.frames
    }

    pub fn trim_range(&self) -> Range<u64> {
        self.trim.clone()
    }

    pub fn slices(&self) -> &[Slice<S>] {
        &self.slices
    }

    fn end(&self, index: usize) -> u64 {
        self.slices.get(index + 1).map_or(self.frames, |s| s.start)
    }

    pub fn range_for_key(&self, key: u8) -> Option<Range<u64>> {
        let index = self.slices.iter().position(|s| s.key == key)?;
        let range =
            self.slices[index].start.max(self.trim.start)..self.end(index).min(self.trim.end);
        (!range.is_empty()).then_some(range)
    }

    fn index(&self, id: u64) -> Result<usize, MapError> {
        self.slices
            .iter()
            .position(|s| s.id == id)
            .ok_or(MapError::UnknownSlice)
    }
}

impl<S: Clone> SliceMap<S> {
    pub fn with_settings(&self, id: u64, settings: S) -> Result<Self, MapError> {
        let mut next = self.clone();
        next.slices[self.index(id)?].settings = settings;
        Ok(next)
    }

    pub fn trim(&self, range: Range<u64>) -> Result<Self, MapError> {
        if range.is_empty() || range.end > self.frames {
            return Err(MapError::InvalidTrim);
        }
        Ok(Self {
            trim: range,
            ..self.clone()
        })
    }

    pub fn move_start(&self, id: u64, start: u64) -> Result<Self, MapError> {
        let index = self.index(id)?;
        if index == 0 || start <= self.slices[index - 1].start || start >= self.end(index) {
            return Err(MapError::InvalidBoundary);
        }
        let mut next = self.clone();
        next.slices[index].start = start;
        Ok(next)
    }

    pub fn join(&self, start: u64) -> Result<Self, MapError> {
        let index = self
            .slices
            .iter()
            .position(|s| s.start == start && start != 0)
            .ok_or(MapError::InvalidBoundary)?;
        let mut next = self.clone();
        next.slices.remove(index);
        Ok(next)
    }

    pub fn split(&self, start: u64, used_keys: u64) -> Result<Self, MapError> {
        let mut starts: Vec<_> = self.slices.iter().map(|s| s.start).collect();
        let index = starts.partition_point(|&s| s < start);
        starts.insert(index, start);
        self.recut(&starts, used_keys)
    }

    /// Starts include zero and exclude the terminal frame. Supply all keys currently
    /// used by this channel across all patterns, including unmapped notes (bit 0 = C4).
    pub fn recut(&self, starts: &[u64], used_keys: u64) -> Result<Self, MapError> {
        if starts.first() != Some(&0)
            || starts.windows(2).any(|p| p[0] >= p[1])
            || starts[starts.len() - 1] >= self.frames
        {
            return Err(MapError::InvalidBoundary);
        }

        if starts.len() > CAPACITY {
            return Err(MapError::TooManySlices);
        }

        // Claim every survivor before splitting: an early cut cannot take a later key.
        let mut survivors = 0u64;
        for slice in &self.slices {
            if starts.binary_search(&slice.start).is_ok() {
                survivors |= 1 << (slice.key - FIRST_KEY);
            }
        }
        let mut free = !(survivors | used_keys);
        let needed = starts.len() - survivors.count_ones() as usize;
        if needed > free.count_ones() as usize {
            return Err(MapError::NoFreeKey {
                reserved_keys: used_keys & !survivors,
            });
        }
        let mut next_id = self.next_id;
        let mut slices = Vec::with_capacity(starts.len());
        // Join removed starts first. Each new cut inherits the surviving left settings.
        let mut left = &self.slices[0];
        for &start in starts {
            if let Ok(index) = self.slices.binary_search_by_key(&start, |s| s.start) {
                left = &self.slices[index];
                slices.push(left.clone());
            } else {
                let key = FIRST_KEY + free.trailing_zeros() as u8;
                free &= free - 1;
                slices.push(Slice {
                    id: next_id,
                    start,
                    key,
                    settings: left.settings.clone(),
                });
                next_id = next_id.checked_add(1).ok_or(MapError::IdExhausted)?;
            }
        }
        Ok(Self {
            frames: self.frames,
            trim: self.trim.clone(),
            slices,
            next_id,
        })
    }
}
