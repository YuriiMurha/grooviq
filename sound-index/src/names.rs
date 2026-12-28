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

pub(crate) fn categories(text: &str) -> u8 {
    let mut bits = 0;
    for word in text.split(|c: char| !c.is_alphabetic()) {
        let kind = match word {
            "drum" | "drums" | "kick" | "kicks" | "snare" | "snares" | "clap" | "claps" | "hat"
            | "hats" | "hihat" | "hihats" | "perc" | "percussion" | "cymbal" | "cymbals"
            | "tom" | "toms" | "rim" | "shaker" => Category::Drums,
            "bass" | "basses" | "sub" | "subbass" => Category::Bass,
            "loop" | "loops" | "breaks" => Category::Loops,
            "voice" | "voices" | "vocal" | "vocals" | "vox" | "choir" => Category::Voices,
            "fx" | "sfx" | "effect" | "effects" | "riser" | "sweep" => Category::Effects,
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
