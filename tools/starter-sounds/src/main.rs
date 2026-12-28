//! Offline only. One fresh device chain and noise stream per hit.
mod bank;
mod voices;
use bank::{BANK, Hit};

use std::{fs, io, path::PathBuf};
use voices::*;

const RATE: u32 = 48000;
type Samples = Vec<f32>;
impl Hit {
    fn pcm(&self) -> Vec<i16> {
        let mut data = self.voice.render(self.ms);
        // Leave a full millisecond of digital silence after the release.
        let end = data.len() - 48;
        let fade = (end / 5).min(4800);
        // Taper the DC correction as well, so it cannot add a step at either edge.
        let mut weight = 0.;
        let mut total = 0.;
        let window =
            |i: usize| ramp(i as f64 / 18.) * ramp(end.saturating_sub(i) as f64 / fade as f64);
        for (i, s) in data.iter_mut().enumerate() {
            let w = window(i);
            *s *= w as f32;
            total += *s as f64;
            weight += w;
        }
        let mut peak = 0.0_f32;
        for (i, s) in data.iter_mut().enumerate() {
            *s -= (window(i) * total / weight) as f32;
            peak = peak.max(s.abs());
        }
        let scale = self.peak * 32768. / peak;
        data.iter()
            .map(|s| libm::roundf(s * scale) as i16)
            .collect()
    }
}

fn wav(pcm: &[i16]) -> Vec<u8> {
    let bytes = (pcm.len() * 2) as u32;
    let mut out = Vec::with_capacity(bytes as usize + 44);
    out.extend(b"RIFF");
    out.extend((36 + bytes).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16_u32.to_le_bytes());
    out.extend(1_u16.to_le_bytes()); // PCM
    out.extend(1_u16.to_le_bytes()); // mono
    out.extend(RATE.to_le_bytes());
    out.extend((2 * RATE).to_le_bytes());
    out.extend(2_u16.to_le_bytes());
    out.extend(16_u16.to_le_bytes());
    out.extend(b"data");
    out.extend(bytes.to_le_bytes());
    for x in pcm {
        out.extend(x.to_le_bytes());
    }
    out
}

fn main() -> io::Result<()> {
    let output = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .expect("expected output directory"),
    );
    for (pack, hits) in BANK {
        for hit in hits {
            let dir = output.join(pack).join(hit.voice.category());
            fs::create_dir_all(&dir)?;
            fs::write(dir.join(format!("{}.wav", hit.label())), wav(&hit.pcm()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
