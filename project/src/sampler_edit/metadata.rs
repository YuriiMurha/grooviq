use crate::{ProjectKey, SCALES, TimeSignature, model::BPM};

#[derive(Clone, Copy)]
pub struct SourceView<'a> {
    pub left: &'a [f32],
    pub right: &'a [f32],
    pub rate: u32,
    pub filename: &'a str,
    pub loop_bpm: Option<f32>,
    pub one_shot: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Provenance {
    LoopTag,
    Filename,
    WholeBars,
    Signal,
    Manual,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Confidence {
    High,
    Medium,
    Low,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Proposal<T> {
    pub value: T,
    pub provenance: Provenance,
    pub confidence: Confidence,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeyHint {
    Root(u8),
    Scale(ProjectKey),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Suggestions {
    pub tempo: Option<Proposal<f32>>,
    pub key: Option<Proposal<KeyHint>>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AnalysisError {
    Audio(grooviq_offline::AnalysisError),
    Tempo,
    Meter,
}

fn classes(key: &ProjectKey) -> Option<u16> {
    if key.root >= 12 {
        return None;
    }
    let (_, scale) = SCALES.iter().find(|(id, _)| *id == key.scale)?;
    Some(
        scale
            .iter()
            .fold(0, |mask, n| mask | (1 << ((n + key.root) % 12))),
    )
}

fn shifts() -> impl Iterator<Item = i8> {
    [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6].into_iter()
}

/// Relative keys share pitch classes. The smallest upward shift wins an equal-distance tie.
pub fn match_shift(source: &ProjectKey, target: &ProjectKey) -> Option<i8> {
    let mask = classes(source)?;
    let wanted = classes(target)?;
    shifts().find(|&delta| {
        let n = delta.rem_euclid(12) as u32;
        ((mask << n) | (mask >> (12 - n))) & 0xfff == wanted
    })
}

impl KeyHint {
    pub fn shift_to(&self, target: Option<&ProjectKey>) -> Option<i8> {
        let target = target?;
        match self {
            Self::Scale(key) => match_shift(key, target),
            Self::Root(root) if *root < 12 && classes(target).is_some() => {
                shifts().find(|&n| (*root as i8 + n).rem_euclid(12) == target.root as i8)
            }
            _ => None,
        }
    }
}

fn valid_bpm(bpm: f32) -> bool {
    (BPM.0..=BPM.1).contains(&bpm)
}

fn closest(bpm: f32, song: f32) -> Option<f32> {
    [bpm, bpm * 0.5, bpm * 2.]
        .into_iter()
        .filter(|&b| valid_bpm(b))
        .min_by(|a, b| (a - song).abs().total_cmp(&(b - song).abs()))
}

fn filename_bpm(words: &[&str]) -> Option<f32> {
    let parse = |s: &str| s.parse().ok().filter(|&b| valid_bpm(b));
    words.iter().enumerate().find_map(|(i, w)| {
        if *w == "bpm" {
            i.checked_sub(1)
                .and_then(|j| parse(words[j]))
                .or_else(|| parse(words.get(i + 1)?))
        } else {
            parse(w.strip_suffix("bpm").or_else(|| w.strip_prefix("bpm"))?)
        }
    })
}

fn filename_key(words: &[&str], one_shot: bool) -> Option<KeyHint> {
    words.iter().enumerate().find_map(|(i, w)| {
        let natural = match w.as_bytes().first()? {
            b'c' => 0,
            b'd' => 2,
            b'e' => 4,
            b'f' => 5,
            b'g' => 7,
            b'a' => 9,
            b'b' => 11,
            _ => return None,
        };
        let (root, suffix) = match w.as_bytes().get(1) {
            Some(b'#') => ((natural + 1) % 12, &w[2..]),
            Some(b'b') => ((natural + 11) % 12, &w[2..]),
            _ => (natural, &w[1..]),
        };
        let mode = if suffix.is_empty() {
            words.get(i + 1).copied().unwrap_or_default()
        } else {
            suffix
        };
        let following = words
            .get(i + if suffix.is_empty() { 2 } else { 1 })
            .copied();
        let scale = match (mode, following) {
            ("harmonic", Some("minor")) => "harmonic_minor",
            ("melodic", Some("minor")) => "melodic_minor",
            ("major" | "maj", Some("pentatonic")) => "major_pentatonic",
            ("minor" | "min", Some("pentatonic")) => "minor_pentatonic",
            ("m" | "min", _) => "minor",
            ("maj", _) => "major",
            (id, _) if SCALES.iter().any(|(s, _)| *s == id) => id,
            _ if one_shot && suffix.is_empty() => return Some(KeyHint::Root(root)),
            _ => return None,
        };
        Some(if one_shot {
            KeyHint::Root(root)
        } else {
            KeyHint::Scale(ProjectKey {
                root,
                scale: scale.into(),
            })
        })
    })
}

fn signal_key(pitches: [u32; 12], one_shot: bool) -> Option<KeyHint> {
    let (root, &count) = pitches.iter().enumerate().max_by_key(|(_, n)| *n)?;
    let total = pitches.iter().sum::<u32>();
    if total == 0 {
        return None;
    }
    if one_shot {
        return (count * 4 >= total * 3).then_some(KeyHint::Root(root as u8));
    }
    // Require a clear tonic, fifth and exactly one third before suggesting a mode.
    let at = |n: usize| pitches[(root + n) % 12] > 0;
    if pitches.iter().filter(|&&n| n == count).count() != 1 || !at(7) || at(3) == at(4) {
        return None;
    }
    let scale = if at(3) { "minor" } else { "major" };
    let key = ProjectKey {
        root: root as u8,
        scale: scale.into(),
    };
    let mask = classes(&key)?;
    pitches
        .iter()
        .enumerate()
        .all(|(i, &n)| n == 0 || mask & (1 << i) != 0)
        .then_some(KeyHint::Scale(key))
}

pub fn suggest(
    source: SourceView<'_>,
    song_bpm: f32,
    meter: TimeSignature,
) -> Result<Suggestions, AnalysisError> {
    if !valid_bpm(song_bpm) {
        return Err(AnalysisError::Tempo);
    }
    if !(1..=16).contains(&meter.beats) || !matches!(meter.unit, 2 | 4 | 8 | 16) {
        return Err(AnalysisError::Meter);
    }
    let evidence = grooviq_offline::analyse(source.left, source.right, source.rate)
        .map_err(AnalysisError::Audio)?;
    let file = source
        .filename
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default();
    let stem = file
        .rsplit_once('.')
        .filter(|(_, ext)| ext.starts_with(|c: char| c.is_ascii_alphabetic()))
        .map_or(file, |(name, _)| name);
    let name = stem.to_ascii_lowercase();
    let words: Vec<_> = name
        .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '#' | '.'))
        .filter(|w| !w.is_empty())
        .collect();
    let tempo = if source.one_shot {
        None
    } else if let Some(bpm) = source.loop_bpm.filter(|&b| valid_bpm(b)) {
        closest(bpm, song_bpm).map(|value| Proposal {
            value,
            provenance: Provenance::LoopTag,
            confidence: Confidence::High,
        })
    } else if let Some(bpm) = filename_bpm(&words) {
        closest(bpm, song_bpm).map(|value| Proposal {
            value,
            provenance: Provenance::Filename,
            confidence: Confidence::High,
        })
    } else if evidence.audible {
        let seconds = source.left.len() as f64 / f64::from(source.rate);
        let quarters = f64::from(meter.beats) * 4. / f64::from(meter.unit);
        let bars = (seconds * f64::from(song_bpm) / (60. * quarters)).round();
        let bpm = (bars * quarters * 60. / seconds) as f32;
        // A partial excerpt shouldn't acquire a tempo just because it has a length.
        if bars >= 1. && valid_bpm(bpm) && (bpm - song_bpm).abs() <= song_bpm * 0.08 {
            Some(Proposal {
                value: bpm,
                provenance: Provenance::WholeBars,
                confidence: Confidence::Medium,
            })
        } else {
            evidence
                .pulse_bpm
                .and_then(|b| closest(b, song_bpm))
                .map(|value| Proposal {
                    value,
                    provenance: Provenance::Signal,
                    confidence: Confidence::Low,
                })
        }
    } else {
        None
    };
    let key = filename_key(&words, source.one_shot)
        .map(|value| Proposal {
            value,
            provenance: Provenance::Filename,
            confidence: Confidence::High,
        })
        .or_else(|| {
            signal_key(evidence.pitches, source.one_shot).map(|value| Proposal {
                value,
                provenance: Provenance::Signal,
                confidence: Confidence::Low,
            })
        });
    Ok(Suggestions { tempo, key })
}
