use crate::{Samples, voices::*};

pub const TRAP: &str = "808 and trap";
pub const HOUSE: &str = "House and club";

#[derive(Clone, Copy)]
pub enum Harmony {
    Minor7,
    Major7,
    Minor,
    Major,
}
impl Harmony {
    pub fn notes(self) -> &'static [u8] {
        match self {
            Self::Minor7 => &[0, 3, 7, 10],
            Self::Major7 => &[0, 4, 7, 11],
            Self::Minor => &[0, 3, 7],
            Self::Major => &[0, 4, 7],
        }
    }
    fn suffix(self) -> &'static str {
        match self {
            Self::Minor7 => "m7",
            Self::Major7 => "maj7",
            Self::Minor => "m",
            Self::Major => "",
        }
    }
}
#[derive(Clone, Copy)]
pub enum Voice {
    Kick(f64, f64, f32, f32),
    Snare(f64, f64, f64, u32),
    Clap(&'static [u32], f64, f32),
    Hat(bool, f64, u32),
    Strike(f64, &'static [f64], f64),
    Seeds(&'static [u32], f64),
    Skin(f64, f64),
    Jingles,
    Slide(u8, f64, f64, f64),
    Bass(u8, Patch),
    Chord(u8, Harmony, Patch),
    Stab(u8, Harmony, Patch),
}
use Harmony::*;
use Voice::*;

impl Voice {
    pub fn category(self) -> &'static str {
        match self {
            Kick(..) => "Kick",
            Snare(..) => "Snare",
            Clap(..) => "Clap",
            Hat(false, ..) => "Closed hat",
            Hat(true, ..) => "Open hat",
            Strike(..) | Seeds(..) | Skin(..) | Jingles => "Percussion",
            Slide(..) | Bass(..) => "Bass",
            Chord(..) => "Chord",
            Stab(..) => "Stab",
        }
    }

    pub fn render(self, ms: usize) -> Samples {
        match self {
            Kick(base, sweep, mode, gain) => kick(ms, base, sweep, mode, gain),
            Snare(f, ring, cut, seed) => snare(ms, f, ring, cut, seed),
            Clap(taps, cut, wet) => clap(ms, taps, cut, wet),
            Hat(_, f, seed) => hat(ms, f, seed),
            Strike(f, ratios, ring) => strike(ms, f, ratios, ring),
            Seeds(taps, cut) => seeds(ms, taps, cut),
            Skin(f, fall) => skin(ms, f, fall),
            Jingles => jingles(ms),
            Slide(n, bend, time, bite) => glide(ms, n, bend, time, bite),
            Bass(n, patch) => keys(ms, n, &[0], patch),
            Chord(n, h, patch) | Stab(n, h, patch) => keys(ms, n, h.notes(), patch),
        }
    }
}

pub struct Hit {
    pub name: &'static str,
    pub ms: usize,
    pub peak: f32,
    pub voice: Voice,
}
const fn hit(name: &'static str, ms: usize, peak: f32, voice: Voice) -> Hit {
    Hit {
        name,
        ms,
        peak,
        voice,
    }
}
impl Hit {
    pub fn label(&self) -> String {
        let name = self.name;
        let key = |n: u8| {
            [
                "C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B",
            ][usize::from(n % 12)]
        };
        match self.voice {
            Bass(n, _) | Slide(n, ..) => format!("{name} {}{}", key(n), n / 12 - 1),
            Chord(n, h, _) | Stab(n, h, _) => format!("{name} {}{}", key(n), h.suffix()),
            _ => name.into(),
        }
    }
}

// Name, milliseconds, linear peak after level matching, voice.
pub const BANK: [(&str, &[Hit]); 2] = [
    (
        TRAP,
        &[
            hit("Weight", 460, 0.850, Kick(49., 0.009, 3., 9.)),
            hit("Knock", 310, 0.766, Kick(56., 0.004, 1., 11.)),
            hit("Hollow", 560, 0.880, Kick(46., 0.014, 2., 4.)),
            hit("Split", 350, 0.821, Snare(187., 0.054, 1550., 1234)),
            hit("Paper", 240, 0.880, Snare(251., 0.028, 2750., 9093)),
            hit("Stack", 380, 0.784, Clap(&[0, 7, 12, 22], 970., 0.045)),
            hit("Loose", 500, 0.880, Clap(&[0, 14, 34], 660., 0.18)),
            hit("Pin", 85, 0.784, Hat(false, 6900., 215)),
            hit("Pin open", 480, 0.457, Hat(true, 6900., 215)),
            hit("Sand", 130, 0.803, Hat(false, 4670., 983)),
            hit("Sand open", 650, 0.562, Hat(true, 4670., 983)),
            hit("Rim", 170, 0.784, Strike(524., &[1., 1.61, 3.8], 0.027)),
            hit("Stick", 115, 0.880, Strike(1314., &[1., 2.34, 4.13], 0.013)),
            hit(
                "Bell",
                420,
                0.536,
                Strike(831., &[1., 1.47, 2.77, 3.02, 4.8], 0.086),
            ),
            hit(
                "Roll",
                310,
                0.812,
                Seeds(&[0, 68, 124, 170, 208, 239, 263], 3450.),
            ),
            hit("Low tom", 420, 0.668, Skin(107., 85.)),
            hit("Slide 808", 1800, 0.784, Slide(29, 1., 0.029, 0.12)),
            hit("Lift 808", 1400, 0.758, Slide(36, -0.41, 0.045, 0.07)),
            hit("Short 808", 780, 0.870, Slide(32, 1.66, 0.012, 0.29)),
            hit("Growl 808", 1600, 0.821, Slide(27, 0.64, 0.054, 0.53)),
            hit("Glass", 1350, 0.699, Chord(53, Minor7, Patch::Glass)),
            hit("Haze", 1650, 0.699, Chord(49, Major7, Patch::Haze)),
            hit("Plink", 540, 0.803, Stab(60, Minor, Patch::Plink)),
            hit("Chime", 940, 0.740, Stab(56, Major, Patch::Chime)),
        ],
    ),
    (
        HOUSE,
        &[
            hit("Floor", 490, 0.675, Kick(51., 0.006, 1., 13.)),
            hit("Rubber", 390, 0.880, Kick(53., 0.018, 3., 6.)),
            hit("Hammer", 330, 0.724, Kick(55., 0.003, 0., 10.)),
            hit("Pocket", 310, 0.803, Snare(169., 0.051, 1080., 633)),
            hit("Room", 510, 0.724, Snare(211., 0.063, 2030., 4321)),
            hit(
                "Crowd",
                520,
                0.860,
                Clap(&[0, 5, 11, 19, 24, 32], 1140., 0.21),
            ),
            hit("Palm", 260, 0.840, Clap(&[0, 11], 1520., 0.)),
            hit("Tick", 105, 0.766, Hat(false, 3980., 147)),
            hit("Tick open", 570, 0.506, Hat(true, 3980., 147)),
            hit("Edge", 75, 0.749, Hat(false, 7660., 309)),
            hit("Edge open", 390, 0.446, Hat(true, 7660., 309)),
            hit("Block", 190, 0.821, Strike(748., &[1., 2.56, 3.84], 0.036)),
            hit("Shaker", 245, 0.623, Seeds(&[0, 93], 5950.)),
            hit("Low conga", 370, 0.699, Skin(179., 52.)),
            hit("High conga", 260, 0.803, Skin(296., 36.)),
            hit("Tambourine", 380, 0.446, Jingles),
            hit("Pluck", 470, 0.880, Bass(29, Patch::Pluck)),
            hit("Round", 640, 0.645, Bass(36, Patch::Round)),
            hit("Pulse", 390, 0.803, Bass(32, Patch::Pulse)),
            hit("Bounce", 530, 0.749, Bass(39, Patch::Bounce)),
            hit("Keys", 860, 0.860, Chord(53, Minor7, Patch::Keys)),
            hit("Lift", 1050, 0.880, Chord(49, Major7, Patch::Lift)),
            hit("Brass", 470, 0.749, Stab(60, Minor7, Patch::Brass)),
            hit("Organ", 610, 0.880, Stab(56, Major, Patch::Organ)),
        ],
    ),
];
