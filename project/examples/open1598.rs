use grooviq_engine as engine;
use grooviq_project::{session::Session, *};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{self, Write},
    path::Path,
    sync::{Arc, Mutex},
    time::Instant,
};
#[derive(Clone, Copy)]
struct Size(u32, u32, u32, u32, usize);
const SONGS: [Size; 3] = [
    Size(4, 1, 8, 16, 384_000),
    Size(24, 40, 600, 8000, 60_000_000),
    Size(64, 300, 10000, 100000, 1_000_000_000),
];

fn fixture(path: &Path, Size(ch, pat, clips, notes, bytes): Size) {
    let mut p = Project::new();
    p.name = "song".into();
    p.play_mode = PlayMode::Song;
    let mut files = SampleFiles::new();
    let total = (bytes - ch as usize * 44) / 8;
    for id in 1..=ch {
        let n = total / ch as usize + usize::from(id as usize <= total % ch as usize);
        let mut wav = Vec::with_capacity(n * 8 + 44);
        wav.extend(b"RIFF");
        wav.extend(((n * 8 + 36) as u32).to_le_bytes());
        wav.extend(b"WAVEfmt \x10\0\0\0\x03\0\x02\0");
        wav.extend(48000u32.to_le_bytes());
        wav.extend(384000u32.to_le_bytes());
        wav.extend(b"\x08\0\x20\0data");
        wav.extend(((n * 8) as u32).to_le_bytes());
        for i in 0..n {
            let v = (((i + id as usize) % 251) as f32 - 125.) * 0.0001;
            wav.extend(v.to_le_bytes());
            wav.extend((-v).to_le_bytes());
        }
        let name = format!("generated-{id}.wav");
        let mut c: Channel = serde_json::from_value(
            serde_json::json!({"id":id,"name":format!("Voice {id}"),"instrument":"sampler"}),
        )
        .unwrap();
        c.sample = Some(SampleRef {
            path: name.clone().into(),
            file: None,
        });
        p.channels.push(c);
        files.insert(
            id,
            SampleFile {
                name,
                bytes: Arc::new(wav),
            },
        );
    }
    p.patterns.clear();
    for index in 0..pat {
        let mut pattern = Pattern::new(
            if index == 0 { 0 } else { ch + index },
            format!("Pattern {index}"),
        );
        let count = notes / pat + u32::from(index < notes % pat);
        for j in 0..count {
            pattern.notes.push(Note {
                id: j + 1,
                channel: 1 + (index + j) % ch,
                tick: j * 3840 / count,
                length: 120,
                key: 60,
                velocity: 0.5,
                slide: false,
            });
        }
        pattern.next_note_id = count + 1;
        p.patterns.push(pattern);
    }
    p.arrangement.tracks.push(PlaylistTrack {
        id: 500,
        name: "Song".into(),
        color: 2,
        mute: false,
    });
    // A quarter bar per big clip to keep expanded onsets below the engine's million-note cap.
    let length = if clips == 10000 { 960 } else { 3840 };
    for i in 0..clips {
        p.arrangement.clips.push(Clip {
            id: 1000 + i,
            track: 500,
            name: format!("Clip {i}"),
            start_tick: u64::from(i * length),
            muted: false,
            content: ClipContent::Pattern {
                pattern: p.patterns[(i % pat) as usize].id,
                offset_tick: (i / pat * length) % 3840,
                length_ticks: u64::from(length),
            },
        });
    }
    p.next_id = 1000 + clips;
    assert_eq!(files.values().map(|f| f.bytes.len()).sum::<usize>(), bytes);
    assert_eq!(p.validate(), Vec::<String>::new());
    save(&p, &files, path).unwrap();
}

fn main() {
    let args: Vec<_> = env::args().collect();
    let path = Path::new(&args[1]);
    let index: usize = args[2].parse().unwrap();
    if args[3] == "create" {
        fixture(path, SONGS[index]);
        return;
    }
    let direct = args[3] == "direct";
    engine::DIRECT.set(direct);
    let (ctrl, mut proc) = engine::engine(engine::EngineConfig {
        sample_rate: 48000.,
    });
    let mut s = Session::new(Arc::new(Mutex::new(ctrl)));
    probe::take();
    let start = Instant::now();
    let budget = s.media_budget();
    let loaded = file::load_for_open(path, &budget).unwrap();
    probe::record("load_total", start);
    let t = Instant::now();
    let decoded = decode_samples_budgeted_checked(loaded.loaded(), &budget).unwrap();
    probe::record("decode", t);
    let t = Instant::now();
    let report = s.open(path, loaded, decoded).unwrap();
    probe::record("session_total", t);
    probe::record("ready", start);
    let t = Instant::now();
    let json = serde_json::to_vec(&report).unwrap();
    probe::record("json", t);
    probe::record("total", start);
    assert!(
        report.warnings.is_empty() && !report.view.dirty,
        "{:?}",
        report.warnings
    );
    let mut values = probe::take();
    values.insert("json_bytes", json.len() as u64);
    drop((report, json));
    let Size(ch, patterns, clips, notes, bytes) = SONGS[index];
    assert_eq!(s.project().channels.len(), ch as usize);
    assert_eq!(s.project().patterns.len(), patterns as usize);
    assert_eq!(s.project().arrangement.clips.len(), clips as usize);
    assert_eq!(
        s.project()
            .patterns
            .iter()
            .map(|p| p.notes.len())
            .sum::<usize>(),
        notes as usize
    );
    assert_eq!(engine::DECODE_COUNT.get(), ch as u64);
    assert_eq!(
        engine::SKIPPED.get(),
        if direct {
            bytes as u64 - 44 * ch as u64
        } else {
            0
        }
    );
    values.insert("decodes", engine::DECODE_COUNT.get());
    values.insert("bypassed", engine::SKIPPED.get());
    values.insert("media", budget.used() as u64);
    values.insert("media_peak", budget.high_water() as u64);
    proc.process(&mut [0.; 128], 2);
    println!("{}", serde_json::to_string(&values).unwrap());
    io::stdout().flush().unwrap();
    io::stdin().read_line(&mut String::new()).unwrap();
    s.play().unwrap();
    let mut audio = [0.; 2048];
    proc.process(&mut audio, 2);
    assert!(audio.iter().any(|v| v.abs() > 0.000001));
    let mut sha = Sha256::new();
    for x in audio {
        sha.update(x.to_le_bytes());
    }
    if args[4] == "verify" {
        for id in 1..=ch {
            let sound = s.sample(id).unwrap();
            assert_eq!(sound.rate, 48000.);
            for (n, (&a, &b)) in sound.l.iter().zip(&sound.r).enumerate() {
                let v = (((n + id as usize) % 251) as f32 - 125.) * 0.0001;
                assert_eq!([a.to_bits(), b.to_bits()], [v.to_bits(), (-v).to_bits()]);
            }
        }
        let dest = path.with_extension("wav");
        let options = engine::ExportOptions {
            format: engine::WavFormat::Float32,
            song_region: Some(engine::SongLoop {
                start_tick: 0,
                end_tick: 960,
            }),
            max_tail_seconds: 0.1,
            ..Default::default()
        };
        engine::export_wav(
            s.checked_export_state().unwrap(),
            &options,
            &dest,
            &mut |_| {},
            &std::sync::atomic::AtomicBool::new(false),
        )
        .unwrap();
        sha.update(fs::read(&dest).unwrap());
        fs::remove_file(dest).unwrap();
    }
    println!("{:x}", sha.finalize());
}
