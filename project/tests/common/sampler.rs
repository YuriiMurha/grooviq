use grooviq_engine::SampleBuf;
use grooviq_project::{
    SampleFile,
    notes::sampler_write::WriteMode,
    session::{SamplerChange, SamplerDecision, Session},
};
use std::{sync::Arc, time::Instant};

pub const NAME: &str = "drums 120bpm C minor.wav";

pub fn sample(amplitude: i16) -> (SampleFile, Arc<SampleBuf>) {
    let mut wav = b"RIFF".to_vec();
    wav.extend(96036u32.to_le_bytes());
    wav.extend(b"WAVEfmt \x10\0\0\0\x01\0\x02\0\x80\xbb\0\0\x00\xee\x02\0\x04\0\x10\0data");
    wav.extend(96000u32.to_le_bytes());
    for i in 0..24000 {
        let left = if i % 6000 < 1800 { amplitude } else { 0 };
        wav.extend(left.to_le_bytes());
        wav.extend((left / 2).to_le_bytes());
    }
    let audio = grooviq_engine::decode_sample(&wav, Some("wav"), 600.).unwrap();
    (
        SampleFile {
            name: NAME.into(),
            bytes: Arc::new(wav),
        },
        Arc::new(audio),
    )
}

/// The same two playable keys and notes as the editor and write fixtures.
pub fn cut_and_write(s: &mut Session, channel: u32) {
    let now = Instant::now();
    let cut = s
        .plan_sampler_edit(
            &s.sampler_stamp(channel).unwrap(),
            SamplerChange::Recut {
                starts: vec![0, 12000],
                mode: None,
            },
        )
        .unwrap();
    s.apply_sampler_edit(cut, SamplerDecision::Apply, now)
        .unwrap();
    let write = s
        .plan_slice_write(s.arrangement_version(), channel, WriteMode::Notes)
        .unwrap();
    s.write_slices(write, SamplerDecision::Apply, now).unwrap();
}
