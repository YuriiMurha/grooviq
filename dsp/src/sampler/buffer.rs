/// Planar stereo. Only a checked SampleBuf can be published to a voice.
#[derive(Clone, Debug, PartialEq)]
pub struct SamplePlanes {
    pub rate: f32,
    pub l: Vec<f32>,
    pub r: Vec<f32>,
}

/// Decoded audio with finite values. Never expose mutable planes, even to a
/// caller holding the last Arc. Geometry is checked by the consuming device.
#[derive(Clone, Debug, PartialEq)]
pub struct SampleBuf(SamplePlanes);

impl std::ops::Deref for SampleBuf {
    type Target = SamplePlanes;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NonFiniteSample;

#[cfg(feature = "test-hooks")]
thread_local! {
    static CHECKS: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0,0)) };
}

impl SampleBuf {
    /// Build a stereo buffer on the control side, rejecting invalid PCM values.
    pub fn try_new(rate: f32, l: Vec<f32>, r: Vec<f32>) -> Result<Self, NonFiniteSample> {
        Self::checked(SamplePlanes { rate, l, r }, false)
    }

    pub(super) fn rendered(planes: SamplePlanes) -> Result<Self, NonFiniteSample> {
        Self::checked(planes, true)
    }

    fn checked(planes: SamplePlanes, _rendered: bool) -> Result<Self, NonFiniteSample> {
        #[cfg(feature = "test-hooks")]
        Self::count_check(_rendered);
        if !planes.l.iter().chain(&planes.r).all(|s| s.is_finite()) {
            return Err(NonFiniteSample);
        }
        Ok(Self(planes))
    }

    /// Opening a saved sound keeps its valid frames and never edits the original file.
    pub fn repair(mut planes: SamplePlanes) -> (Self, bool) {
        #[cfg(feature = "test-hooks")]
        Self::count_check(false);
        let mut repaired = false;
        for value in planes.l.iter_mut().chain(&mut planes.r) {
            if !value.is_finite() {
                *value = 0.;
                repaired = true;
            }
        }
        (Self(planes), repaired)
    }

    #[cfg(feature = "test-hooks")]
    fn count_check(rendered: bool) {
        let (sources, renders) = CHECKS.get();
        CHECKS.set((
            sources + usize::from(!rendered),
            renders + usize::from(rendered),
        ));
    }

    /// Source and Whole render validation passes on this thread.
    #[cfg(feature = "test-hooks")]
    pub fn validation_counts() -> (usize, usize) {
        CHECKS.get()
    }
}

impl SamplePlanes {
    /// Frames (per channel).
    pub fn len(&self) -> usize {
        self.l.len()
    }

    pub fn is_empty(&self) -> bool {
        self.l.is_empty()
    }
}
