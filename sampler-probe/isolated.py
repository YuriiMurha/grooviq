"""Sampler-specific independence and host-buffer probes, using only generated inputs."""
from array import array
import json
import math
from pathlib import Path
import struct

BLOCKS = (64, 257, 1024, 2048)
EXTREMES = {"octave-down": (1., .5), "octave-up": (1., 2.),
            "half-speed": (2., 1.), "double-speed": (.5, 1.)}


def render(api):
    inputs = api.inputs()
    data = inputs["stereo"]
    src = api.BUILD / "isolation-input.f32"
    dst = api.BUILD / "isolation-output.f32"
    results = {}
    checks = {}

    def case(name, raw, mode, arg, ratio=1.25, pitch=1., channels=2):
        key = engine + "/" + name
        assert key not in results
        src.write_bytes(raw)
        dst.unlink(missing_ok=True)
        info = api.command(exe, engine, src, dst, str(channels), str(ratio), str(pitch), "0",
                           "1", "48000", mode, str(arg), capture=True)
        out = dst.read_bytes()
        samples = array("f", out)
        assert len(samples) % channels == 0 and all(map(math.isfinite, samples)) and any(samples), key
        entry = {"input": api.digest(raw), "sha256": api.digest(out), "frames": len(samples)//channels}
        if mode == "buffered":
            first, dropped, peak, size = map(int, info.split())
            entry.update(first_input_frames=first, trimmed_frames=dropped,
                         peak_carry_frames=peak, buffer_bytes=size)
        if name.startswith("quality/"):
            (api.OUT / (key.replace("/", "-") + ".f32")).write_bytes(out)
        results[key] = entry
        return out

    def check(name, reference, candidate, expected=True):
        equal = reference == candidate
        checks[engine + "/" + name] = equal
        assert equal == expected, name

    for engine in ("bungee_scalar", "timestretch_scalar"):
        exe = Path(("build/plain" if engine == "bungee_scalar" else
                    "portable/target/release/scalar-probe") + api.EXE)
        solo = {i: case("solo" + i, data, "slices", i) for i in "012"}
        assert all(len(v) == 40000*8 for v in solo.values())
        for order in ("012", "201", "212", "p01", "p12", "p11"):
            ref = b"".join(solo[i] for i in order.lstrip("p"))
            check(order, ref, case(order, data, "slices", order))
        # Change both touching neighbors, then the center slice itself.
        neighbors = bytearray(data)
        for i in (31999, 64000):
            struct.pack_into("<f", neighbors, i*8, .875)
        changed = case("neighbors", neighbors, "slices", "012")
        check("isolated", solo["1"], changed[40000*8:80000*8])
        check("neighbor-control", solo["0"]+solo["1"]+solo["2"], changed, False)
        struct.pack_into("<f", neighbors, 48000*8, -.875)
        check("control", solo["1"], case("control", neighbors, "slices", "1"), False)

        if engine == "bungee_scalar":
            for ratio in (.5, 1.25, 2.):
                ref = case(f"stream/{ratio}", data, "stream", 256, ratio)
                assert len(ref) == 8 * round(96000 * ratio)
                for size in BLOCKS:
                    name = f"buffered/{ratio}/{size}"
                    check(name, ref, case(name, data, "buffered", size, ratio))

        for sound in ("drums", "loop", "vowel"):
            for label, (ratio, pitch) in EXTREMES.items():
                case(f"quality/{sound}/{label}", inputs[sound], "wide", 0, ratio, pitch, 1)
    assert len(results) == 61 and len(checks) == 30
    (api.OUT / "isolated.json").write_text(json.dumps({"results": results, "checks": checks}, indent=2))


def compare(api):
    a, b = [json.loads((d / "isolated.json").read_text()) for d in (Path("windows"), api.OUT)]
    assert len(a["results"]) == len(b["results"]) == 61
    assert a["checks"] == b["checks"] and len(a["checks"]) == 30
    match = {}
    for key, first in a["results"].items():
        second = b["results"][key]
        assert first["input"] == second["input"]
        match[key] = first["sha256"] == second["sha256"] and first["frames"] == second["frames"]
    (api.OUT / "isolation-comparison.json").write_text(json.dumps(match, indent=2))
    print(sum(match.values()), "of", len(match), "isolated, buffered and extreme cases identical")
