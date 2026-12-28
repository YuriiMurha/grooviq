use std::cmp::Ordering;
use std::ffi::OsStr;
use std::path::Path;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Category {
    Drums,
    Bass,
    Loops,
    Voices,
    Effects,
}

pub(crate) fn key(text: &str) -> String {
    let folded = text.to_lowercase();
    let folded = if folded.contains('\\') {
        folded.replace('\\', "/")
    } else {
        folded
    };
    if folded.is_ascii() {
        return folded;
    }
    match icu_normalizer::ComposingNormalizer::new_nfc().normalize(&folded) {
        std::borrow::Cow::Borrowed(_) => folded,
        std::borrow::Cow::Owned(s) => s,
    }
}

pub(crate) fn categories(text: &str) -> u8 {
    let mut bits = if text
        .split(|c: char| !c.is_ascii_digit())
        .any(|n| n == "808")
    {
        1 << Category::Bass as u8
    } else {
        0
    };
    for word in text.split(|c: char| !c.is_alphabetic()) {
        let kind = match word {
            "drum" | "drums" | "kick" | "kicks" | "snare" | "snares" | "clap" | "claps" | "hat"
            | "hats" | "hihat" | "hihats" | "perc" | "percussion" | "cymbal" | "cymbals"
            | "tom" | "toms" | "rim" | "shaker" | "bd" | "sd" | "hh" | "oh" | "ch" | "cp"
            | "snr" | "crash" | "ride" | "rimshot" | "cowbell" | "conga" | "bongo" | "tamb"
            | "kickdrum" | "snap" => Category::Drums,
            "bass" | "basses" | "sub" | "subbass" | "reese" => Category::Bass,
            "loop" | "loops" | "breaks" | "break" => Category::Loops,
            "voice" | "voices" | "vocal" | "vocals" | "vox" | "choir" | "acapella" | "adlib"
            | "chant" => Category::Voices,
            "fx" | "sfx" | "effect" | "effects" | "riser" | "sweep" | "impact" | "downlifter"
            | "whoosh" | "uplifter" => Category::Effects,
            _ => continue,
        };
        bits |= 1 << kind as u8;
    }
    bits
}

fn has_extension(name: &OsStr, choices: &[&str]) -> bool {
    Path::new(name).extension().is_some_and(|ext| {
        choices
            .iter()
            .any(|choice| ext.eq_ignore_ascii_case(choice))
    })
}

pub(crate) fn audio(name: &OsStr) -> bool {
    has_extension(name, &["wav", "aif", "aiff", "flac", "mp3", "ogg"])
}

pub(crate) fn package(name: &OsStr) -> bool {
    has_extension(
        name,
        &[
            "app",
            "bundle",
            "framework",
            "plugin",
            "component",
            "vst",
            "vst3",
            "au",
            "appex",
            "kext",
            "pkg",
            "rtfd",
            "pages",
            "key",
            "numbers",
            "photoslibrary",
            "musiclibrary",
            "library",
            "band",
            "logic",
            "logicx",
            "playground",
            "xcodeproj",
        ],
    )
}

pub(crate) fn visible(name: &OsStr) -> bool {
    let bytes = name.as_encoded_bytes();
    !bytes.is_empty()
        && bytes[0] != b'.'
        && !bytes.contains(&0)
        && !bytes.contains(&b'/')
        && (!cfg!(windows) || !bytes.iter().any(|b| matches!(b, b'\\' | b':')))
}

// Keys are already lowercased for search. Compare digit runs by significant
// length and bytes so even a number too large for u64 has a defined order.
fn natural(mut a: &[u8], mut b: &[u8]) -> Ordering {
    fn number<'a>(input: &mut &'a [u8]) -> &'a [u8] {
        let n = input.iter().take_while(|c| c.is_ascii_digit()).count();
        let digits = input.split_off(..n).unwrap();
        let zeroes = digits.iter().take_while(|&&d| d == b'0').count();
        &digits[zeroes..]
    }
    while let (Some(x), Some(y)) = (a.first(), b.first()) {
        let order = if x.is_ascii_digit() && y.is_ascii_digit() {
            let (left, right) = (number(&mut a), number(&mut b));
            left.len().cmp(&right.len()).then_with(|| left.cmp(right))
        } else {
            a = &a[1..];
            b = &b[1..];
            x.cmp(y)
        };
        if !order.is_eq() {
            return order;
        }
    }
    a.len().cmp(&b.len())
}

pub(crate) fn compare(a: &str, b: &str) -> Ordering {
    fn split(key: &str) -> (&str, &str) {
        key.rsplit_once('/').unwrap_or(("", key))
    }
    let ((a_dir, a_name), (b_dir, b_name)) = (split(a), split(b));
    natural(a_name.as_bytes(), b_name.as_bytes())
        .then_with(|| natural(a_dir.as_bytes(), b_dir.as_bytes()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn categories_can_overlap_without_partial_word_matches() {
        assert_eq!(categories("brass/compass.wav"), 0);
        for (i, name) in ["kick02", "bass", "loops", "vox", "fx"].iter().enumerate() {
            assert_eq!(categories(name), 1 << i);
        }
        assert_eq!(categories("loops/hats-02.aiff"), 0b101);
    }

    #[test]
    fn short_codes_and_numbered_sounds() {
        for word in [
            "bd", "sd", "hh", "oh", "ch", "cp", "snr", "crash", "ride", "rimshot", "cowbell",
            "conga", "bongo", "tamb", "kickdrum", "snap",
        ] {
            assert_eq!(categories(&format!("{word}02.wav")), 1);
        }
        assert_eq!(categories("808_reese"), 2);
        assert_eq!(categories("808"), 2);
        assert_eq!(categories("18080"), 0);
        assert_eq!(categories("break"), 4);
        assert_eq!(categories("acapella"), 8);
        assert_eq!(categories("impact"), 16);
        for word in ["whoosh", "uplifter", "downlifter"] {
            assert_eq!(categories(word), 16);
        }
        for word in ["adlib", "chant"] {
            assert_eq!(categories(word), 8);
        }
    }

    #[test]
    fn numeric_order_handles_zeroes_and_very_long_runs() {
        assert!(compare("kick 2.wav", "kick 10.wav").is_lt());
        assert_eq!(compare("kick 002.wav", "kick 2.wav"), Ordering::Equal);
        assert!(compare("kick 000.wav", "kick 1.wav").is_lt());
        assert!(compare("n9999999999999999999999", "n10000000000000000000000").is_lt());
    }

    #[test]
    fn only_supported_extensions() {
        for name in ["a.WAV", "a.aif", "a.AIFF", "a.flac", "a.Mp3", "a.ogg"] {
            assert!(audio(name.as_ref()));
        }
        assert!(!audio("a.wav.backup".as_ref()));
        assert!(package("demo.APP".as_ref()));
        assert!(!visible(".private".as_ref()));
        assert!(!visible("a/b".as_ref()));
    }
}
