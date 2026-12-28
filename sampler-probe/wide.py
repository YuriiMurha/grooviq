"""Long stereo and state tests for the two scalar builds, using generated PCM only."""
from array import array
import json
import math
from pathlib import Path
import statistics
import struct

# Pin the irrational pitch factors instead of computing them with the host libm.
PITCH = {-12: 0.5, -5: 0.7491535384383408, 7: 1.4983070768766815, 12: 2.0}
RATES = (44100, 48000, 96000)
RATIOS = (0.5, 0.8, 1.25, 2.0)
ENGINES = ("bungee_scalar", "timestretch_scalar")


def render(api, timed):
    data = api.inputs()["stereo"]
    src = api.BUILD / "wide-input.f32"
    dst = api.BUILD / "wide-output.f32"
    results = {}
    checks = {}

    def case(name, raw, rate=48000, ratio=1.25, pitch=1., mode="wide", block=0, repeat=False):
        key = engine + "/" + name
        assert key not in results and len(raw) % 8 == 0
        src.write_bytes(raw)
        dst.unlink(missing_ok=True)
        trials = 4 if timed and repeat else 1
        report = api.command(exe, engine, src, dst, "2", str(ratio), str(pitch), "0",
                             str(trials), str(rate), mode, str(block), capture=True)
        out = dst.read_bytes()
        assert len(out) % 8 == 0 and out, key
        frames = len(out) // 8
        target = round(len(raw) / 8 * ratio)
        samples = array("f", out)
        assert all(map(math.isfinite, samples)), key
        # Short and near-silent renders may be silent. Record that explicitly.
        if name == "silence":
            assert not any(samples), key
        if name not in ("silence", "quiet", "tiny"):
            assert any(samples[::2]) and any(samples[1::2]), key
        entry = {"input": api.digest(raw), "sha256": api.digest(out), "frames": frames,
                 "frame_error": frames-target, "rate": rate, "ratio": ratio, "pitch": pitch,
                 "mode": mode, "block": block, "silent": not any(samples)}
        if mode == "duration":
            entry["pitch_error_cents"] = 1200 * math.log2(float(report.strip()) / pitch)
        if trials > 1:
            durations = list(map(float, report.splitlines()))
            assert len(durations) == trials
            entry["median_ms"] = statistics.median(durations[1:])
        results[key] = entry
        print(key, frames, entry["frame_error"], flush=True)
        return out

    def check(name, reference, candidate):
        equal = reference == candidate
        checks[engine + "/" + name] = {"identical": equal, **api.errors(reference, candidate)}
        return equal

    for engine in ENGINES:
        exe = Path(("build/plain" if engine == ENGINES[0] else "portable/target/release/scalar-probe") + api.EXE)
        # One sample on the left channel changes. Preserve source, duration and every other bit.
        altered = bytearray(data)
        struct.pack_into("<f", altered, 4800*8, 0.875)
        assert data[4800*8:4800*8+4] != altered[4800*8:4800*8+4]
        ref = case("serial", data)
        assert not check("negative-control", ref, case("one-sample", altered))
        assert check("threads", ref, case("two-threads", data, mode="parallel"))
        stream = case("stream1024", data, mode="stream", block=1024)
        check("offline-vs-stream", ref, stream)
        for size in (64, 257, 2048):
            check(f"block{size}", stream, case(f"stream{size}", data, mode="stream", block=size))
        case("silence", bytes(len(data)))
        case("quiet", array("f", (v / 1048576 for v in array("f", data))).tobytes())
        case("full", array("f", (1. if v >= 0 else -1. for v in array("f", data))).tobytes())
        case("tiny", data[4800*8:4864*8])
        if engine == "timestretch_scalar":
            case("preserve-duration", data, ratio=1., pitch=api.MODES["up"][1], mode="duration")
        for rate in RATES:
            # One two-second source bar, rate-converted with integer indexing for bit-exact inputs.
            bar = b"".join(data[i:i+8] for i in ((j*48000//rate)*8 for j in range(2*rate)))
            song = bar * 8
            for ratio in RATIOS:
                for semitones, pitch in PITCH.items():
                    case(f"grid/{rate}/{ratio}/{semitones}", song, rate, ratio, pitch)
                    if engine == "timestretch_scalar":
                        case(f"duration/{rate}/{ratio}/{semitones}", song, rate, ratio, pitch, "duration")
            full = case(f"bars/{rate}", song, rate, repeat=True)
            # Start inside a sound. Source 4.2–8.2 s maps to output 5.25–10.25 s.
            left, right = 21*rate//4, 41*rate//4
            cut = full[left*8:right*8]
            fresh = case(f"fresh/{rate}", song[(21*rate//5)*8:(41*rate//5)*8], rate)
            check(f"range/{rate}", cut, fresh)
            prefix = case(f"prefix/{rate}", song[:10*rate*8], rate)
            check(f"preroll/{rate}", cut, prefix[left*8:right*8])
    assert len(results) == 185, len(results)
    (api.OUT / "wide.json").write_text(json.dumps({"results": results, "checks": checks}, indent=2))


def compare(api):
    win, mac = [json.loads((d / "wide.json").read_text()) for d in (Path("windows"), api.OUT)]
    assert len(win["results"]) == len(mac["results"]) == 185
    same = {}
    for key, a in win["results"].items():
        b = mac["results"][key]
        for field in ("input", "rate", "ratio", "pitch", "mode", "block"):
            assert a[field] == b[field], (key, field)
        same[key] = a["sha256"] == b["sha256"] and a["frames"] == b["frames"]
    report = {"match": same, "windows": win["checks"], "mac": mac["checks"]}
    (api.OUT / "wide-comparison.json").write_text(json.dumps(report, indent=2))
    for engine in ENGINES:
        subset = [v for k, v in same.items() if k.startswith(engine + "/grid/")]
        assert len(subset) == 48
        print(engine, sum(subset), "/48 long renders identical")
