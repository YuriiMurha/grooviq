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
    pub cuts: grooviq_offline::HitSuggestions,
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
    let parse = |s: &str| {
        s.parse()
            .ok()
            .filter(|&b| !s.starts_with('0') && valid_bpm(b))
    };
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

fn bare_tempo(words: &[&str]) -> Option<f32> {
    let mut numbers = words
        .iter()
        .filter(|s| !s.starts_with('0'))
        .filter_map(|s| s.parse::<u16>().ok())
        .filter(|n| (60..=200).contains(n));
    let bpm = numbers.next()?;
    numbers.next().is_none().then_some(f32::from(bpm))
}

fn mode_name(mode: &str, following: Option<&str>) -> Option<&'static str> {
    match (mode, following) {
        ("harmonic", Some("minor")) => Some("harmonic_minor"),
        ("melodic", Some("minor")) => Some("melodic_minor"),
        ("major" | "maj", Some("pentatonic")) => Some("major_pentatonic"),
        ("minor" | "min", Some("pentatonic")) => Some("minor_pentatonic"),
        ("m" | "min", _) => Some("minor"),
        ("maj", _) => Some("major"),
        _ => SCALES
            .iter()
            .find(|(name, _)| *name == mode)
            .map(|(name, _)| *name),
    }
}

// Err means conflicting or unreadable key evidence. A signal guess must not
// silently select one side of that conflict.
fn filename_key(
    words: &[&str],
    lower: &[&str],
    one_shot: bool,
    signal: Option<&KeyHint>,
) -> Result<Option<Proposal<KeyHint>>, ()> {
    let mut found: Option<KeyHint> = None;
    let all_caps = words
        .iter()
        .all(|w| !w.bytes().any(|b| b.is_ascii_lowercase()));
    let mut weak_root = None;
    let mut plain_roots = 0;
    let mut confidence = Confidence::High;
    let mut i = 0;
    while i < words.len() {
        let key_of = i >= 2 && lower[i - 2..i] == ["key", "of"];
        let raw = words[i];
        let word = lower[i];
        i += 1;
        if matches!(raw, "AM" | "FM" | "GM" | "ebm")
            || (word == "am" && (i >= 2 && lower[i - 2] == "i" || lower.get(i) == Some(&"i")))
        {
            continue;
        }
        let natural = match word.as_bytes()[0] {
            b'c' => 0,
            b'd' => 2,
            b'e' => 4,
            b'f' => 5,
            b'g' => 7,
            b'a' => 9,
            b'b' => 11,
            _ if matches!(word, "sharp" | "flat" | "#") => return Err(()),
            _ => continue,
        };
        let mut suffix = &word[1..];
        let mut accidental = false;
        let root = if let Some(rest) = suffix.strip_prefix('#') {
            accidental = true;
            suffix = rest;
            (natural + 1) % 12
        } else if let Some(rest) = suffix.strip_prefix('b') {
            if raw.as_bytes()[1] != b'b' {
                continue;
            }
            accidental = true;
            suffix = rest;
            (natural + 11) % 12
        } else if suffix.is_empty() && matches!(lower.get(i).copied(), Some("flat" | "sharp" | "#"))
        {
            accidental = true;
            let delta = if lower[i] == "flat" { 11 } else { 1 };
            i += 1;
            (natural + delta) % 12
        } else {
            natural
        };
        if suffix.starts_with(['#', 'b'])
            || matches!(lower.get(i).copied(), Some("sharp" | "flat" | "#")) && suffix.is_empty()
        {
            return Err(());
        }
        let separate = suffix.is_empty();
        let mode = if separate {
            lower.get(i).copied().unwrap_or_default()
        } else {
            suffix
        };
        let raw_mode = if separate {
            words.get(i).copied().unwrap_or_default()
        } else {
            &raw[raw.len() - suffix.len()..]
        };
        if raw_mode == "M" && !all_caps {
            continue;
        }
        let scale = mode_name(mode, lower.get(i + usize::from(separate)).copied());
        let octave = one_shot && suffix.len() == 1 && suffix.as_bytes()[0].is_ascii_digit();
        if scale.is_none() && !octave && !separate {
            if word.contains('#') {
                return Err(());
            }
            continue;
        }
        if scale.is_none() && !octave {
            // One bare letter can label a variant. Two can be chords in a progression.
            plain_roots += 1;
            if plain_roots > 1 || key_of {
                return Err(());
            }
            if one_shot && (accidental || signal == Some(&KeyHint::Root(root))) {
                weak_root = Some(Proposal {
                    value: KeyHint::Root(root),
                    provenance: Provenance::Filename,
                    confidence: if raw.as_bytes()[0].is_ascii_lowercase() {
                        Confidence::Low
                    } else {
                        Confidence::High
                    },
                });
            }
            continue;
        }
        let hint = if one_shot {
            KeyHint::Root(root)
        } else if let Some(scale) = scale {
            KeyHint::Scale(ProjectKey {
                root,
                scale: scale.into(),
            })
        } else {
            continue;
        };
        if found.as_ref().is_some_and(|previous| previous != &hint) {
            return Err(());
        }
        if raw_mode == "M" || raw.as_bytes()[0].is_ascii_lowercase() {
            confidence = Confidence::Low;
        }
        found = Some(hint);
    }
    Ok(found
        .map(|value| Proposal {
            value,
            provenance: Provenance::Filename,
            confidence,
        })
        .or(weak_root))
}

fn agrees(bpm: f32, reading: f32) -> bool {
    [reading, reading * 0.5, reading * 2.]
        .iter()
        .any(|&v| (bpm - v).abs() <= bpm * 0.02)
}

fn signal_tempo(
    seconds: f64,
    quarters: f64,
    song: f32,
    measured: Option<f32>,
) -> Option<Proposal<f32>> {
    let distance = |b: f32| (b - song).abs();
    // Keep a triplet pulse that already fits the song. Otherwise group
    // sixteenths in pairs when the quarter reading is nearer.
    let pulse = measured.map(|p| {
        if valid_bpm(p * 0.25)
            && distance(p * 0.25) < distance(p * 0.5)
            && distance(p / 3.) > song * 0.01
        {
            p * 0.5
        } else {
            p
        }
    });
    let bars = [1, 2, 4, 8, 16, 32]
        .into_iter()
        .map(|n| (n, (f64::from(n) * quarters * 60. / seconds) as f32))
        .filter(|&(_, b)| {
            valid_bpm(b) && (distance(b) <= song * 0.01 || (b - b.round()).abs() <= 0.02)
        })
        .filter(|&(_, b)| pulse.is_none_or(|p| agrees(b, p)))
        .min_by(|&(_, a), &(_, b)| distance(a).total_cmp(&distance(b)));
    if let Some((count, value)) = bars {
        // Do not reinterpret a long recording as eight bars at a much slower tempo.
        if pulse.is_none() && count > 8 {
            return None;
        }
        return Some(Proposal {
            value,
            provenance: Provenance::WholeBars,
            confidence: if pulse.is_some() {
                Confidence::Medium
            } else {
                Confidence::Low
            },
        });
    }
    let p = pulse?;
    let value = [p, p * 0.5, p * 2.]
        .into_iter()
        .filter(|&v| valid_bpm(v))
        .min_by(|&a, &b| distance(a).total_cmp(&distance(b)))?;
    // With no matching whole bars, do not force a binary reading.
    let triplets = p / 3.;
    if valid_bpm(triplets) && distance(triplets) <= distance(value) {
        return None;
    }
    Some(Proposal {
        value,
        provenance: Provenance::Signal,
        confidence: Confidence::Low,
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
    suggest_cancellable(source, song_bpm, meter, || false)
}

pub fn suggest_cancellable(
    source: SourceView<'_>,
    song_bpm: f32,
    meter: TimeSignature,
    cancelled: impl Fn() -> bool,
) -> Result<Suggestions, AnalysisError> {
    if !valid_bpm(song_bpm) {
        return Err(AnalysisError::Tempo);
    }
    if !(1..=16).contains(&meter.beats) || !matches!(meter.unit, 2 | 4 | 8 | 16) {
        return Err(AnalysisError::Meter);
    }
    let evidence =
        grooviq_offline::analyse_cancellable(source.left, source.right, source.rate, cancelled)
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
    let unreadable = stem.contains(['♮', '𝄪', '𝄫']);
    let mut normalized = String::with_capacity(stem.len());
    let mut chars = stem.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '.' if !normalized.ends_with(|c: char| c.is_ascii_digit())
                || !chars.peek().is_some_and(char::is_ascii_digit) =>
            {
                normalized.push(' ')
            }
            '♯' => normalized.push('#'),
            '♭' if normalized.ends_with(|c: char| c.is_ascii_alphabetic()) => {
                normalized.push('b')
            }
            '♭' => normalized.push_str("flat"),
            _ => normalized.push(c),
        }
    }
    let split = |c: char| !c.is_ascii_alphanumeric() && !matches!(c, '#' | '.');
    let words: Vec<_> = normalized.split(split).filter(|w| !w.is_empty()).collect();
    let lower = normalized.to_ascii_lowercase();
    let folded: Vec<_> = lower.split(split).filter(|w| !w.is_empty()).collect();
    let tempo = if source.one_shot {
        None
    } else if let Some(bpm) = source.loop_bpm.filter(|&b| valid_bpm(b)) {
        closest(bpm, song_bpm).map(|value| Proposal {
            value,
            provenance: Provenance::LoopTag,
            confidence: Confidence::High,
        })
    } else if let Some(bpm) = filename_bpm(&folded) {
        closest(bpm, song_bpm).map(|value| Proposal {
            value,
            provenance: Provenance::Filename,
            confidence: Confidence::High,
        })
    } else {
        let pulse = evidence.pulse_bpm.map(|p| {
            if evidence.accented_threes && !meter.beats.is_multiple_of(3) {
                p / 3.
            } else {
                p
            }
        });
        let sound = if evidence.audible {
            signal_tempo(
                source.left.len() as f64 / f64::from(source.rate),
                f64::from(meter.beats) * 4. / f64::from(meter.unit),
                song_bpm,
                pulse,
            )
        } else {
            None
        };
        match bare_tempo(&words) {
            Some(bpm) => {
                let reading = sound.as_ref().map(|s| s.value).or(pulse);
                if reading.is_some_and(|b| !agrees(bpm, b)) {
                    sound
                } else {
                    let supported = pulse.is_some_and(|p| agrees(bpm, p))
                        || sound
                            .as_ref()
                            .is_some_and(|s| s.confidence == Confidence::Medium);
                    closest(bpm, song_bpm).map(|value| Proposal {
                        value,
                        provenance: Provenance::Filename,
                        confidence: if supported {
                            Confidence::Medium
                        } else {
                            Confidence::Low
                        },
                    })
                }
            }
            None => sound,
        }
    };
    let signal = signal_key(evidence.pitches, source.one_shot);
    let key = if unreadable {
        None
    } else {
        match filename_key(&words, &folded, source.one_shot, signal.as_ref()) {
            Err(()) => None,
            Ok(Some(key)) => Some(key),
            Ok(None) => signal.map(|value| Proposal {
                value,
                provenance: Provenance::Signal,
                confidence: Confidence::Low,
            }),
        }
    };
    Ok(Suggestions {
        tempo,
        key,
        cuts: evidence.cuts,
    })
}
