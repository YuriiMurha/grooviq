"""One-off sampler parity probe. Never reads or plays device audio."""
from array import array
import hashlib
from itertools import zip_longest
import variants
import wide
import isolated
import time
import json
import math
import os
from pathlib import Path
import platform
import statistics
import subprocess
import sys
import wave

os.chdir(Path(__file__).parent)
assert sys.byteorder == "little"
PINS = {
    "bungee": ("bungee-audio-stretch/bungee", "f52feafedd8e7423982daba1a9a48f7ddfd76f85"),
    "eigen": ("eigenteam/eigen-git-mirror", "c29c800126982c561e8d0b9255dc65474cd98de3"),
    "pffft": ("bungee-audio-stretch/pffft", "02fe7715a5bf8bfd914681c53429600f94e0f536"),
    "signalsmith-stretch": ("Signalsmith-Audio/signalsmith-stretch", "88061fd4eda56a2353c5d65c74aa3f4ccf76f9da"),
    "linear": ("Signalsmith-Audio/linear", "7bb1c8f36794d6980080ce817c91f8da8fe56a66"),
    "rubberband": ("breakfastquay/rubberband", "4b373f4502b64ce33aaceb7a6b1fe6283e070715"),
    "timestretch-rs": ("robmorgan/timestretch-rs", "76ad53a6abb76fc57871376ec2f124b876996a85"),
}
METHODS = ["ss", "r2", "r3", "bungee", "timestretch", "bungee_scalar", "timestretch_scalar"]
MODES = {"short": (.75, 1.), "long": (1.25, 1.), "slow": (1.5, 1.), "up": (1., 1.2599210498948732)}
SOURCES = ["drums", "loop", "vowel", "stereo"]
EXE = ".exe" if os.name == "nt" else ""
OUT = Path("output")
BUILD = Path("build")


def command(*args, capture=False, cwd=None, env=None):
    if os.name == "nt" and args[0] == "clang++":
        args = ("clang", "--driver-mode=g++", *args[1:])
    return subprocess.run(args, cwd=cwd, env=env, check=True, text=True, timeout=300,
                          stdout=subprocess.PIPE if capture else None).stdout


def sources():
    for name, (project, sha) in PINS.items():
        dest = Path("deps") / name
        if not dest.exists():
            dest.mkdir(parents=True)
            command("git", "init", "-q", cwd=dest)
            command("git", "remote", "add", "origin", f"https://github.com/{project}.git", cwd=dest)
            command("git", "fetch", "--depth=1", "--filter=blob:none", "origin", sha, cwd=dest)
            if name == "timestretch-rs":
                command("git", "sparse-checkout", "set", "src", "crates/timestretch-core", cwd=dest)
            command("git", "checkout", "-q", "--detach", sha, cwd=dest)
        assert command("git", "rev-parse", "HEAD", cwd=dest, capture=True).strip() == sha


def build():
    if os.name == "nt":
        # The standalone LLVM on windows-latest predates the installed MSVC STL.
        candidates = Path(os.environ["ProgramFiles"], "Microsoft Visual Studio").glob("*/Enterprise/VC/Tools/Llvm/x64/bin")
        llvm = max(p for p in candidates if (p / "clang.exe").is_file())
        os.environ["PATH"] = str(llvm) + os.pathsep + os.environ["PATH"]
    command("clang++", "--version")
    sources()
    BUILD.mkdir(exist_ok=True)
    command("cargo", "build", "--release", "--locked", "-j2")
    flags = ["-O3", "-fno-fast-math", "-ffp-contract=off", "-DNDEBUG", "-D_USE_MATH_DEFINES",
             "-DNOMINMAX", "-w"]
    files = []
    for src in ("pffft", "fftpack"):
        obj = BUILD / (src + ".o")
        command("clang", *flags, "-c", f"deps/pffft/{src}.c", "-o", obj)
        files.append(obj)
    command("clang++", "-std=c++20", *flags, "-fwrapv", "-Ideps/eigen",
            "-Ideps/bungee", "-Ideps/pffft", "-Ideps/signalsmith-stretch", "-Ideps/linear/include",
            "-Ideps/rubberband", "-DEIGEN_DONT_PARALLELIZE=1", "-DEIGEN_MPL2_ONLY",
            "-DBUNGEE_SELF_TEST=0", '-DBUNGEE_VERSION="pinned"', "-DLACK_SINCOS",
            "-DALREADY_CONFIGURED", "-DUSE_BQRESAMPLER", "-DNO_TIMING", "-DNO_THREADING",
            "-DNO_THREAD_CHECKS", "-DUSE_BUILTIN_FFT", "render.cpp",
            "deps/rubberband/single/RubberBandSingle.cpp", *sorted(Path("deps/bungee/src").glob("*.cpp")),
            *files, "-o", BUILD / ("cpp" + EXE))


    def measured(*args, **kwargs):
        if not timed:
            return command(*args, **kwargs)
        start = time.perf_counter()
        result = command(*args, **kwargs)
        measurements.setdefault(args[0], []).append(time.perf_counter() - start)
        return result

    timed = os.getenv("GITHUB_ACTIONS") == "true"
    measurements = {}
    variants.scalar(measured)
    sizes = {str(f.name): f.stat().st_size for f in [
        BUILD / ("plain" + EXE),
        Path("portable/target/release") / ("scalar-probe" + EXE),
        BUILD / "probe_math.dll" if EXE else Path("portable/target/release/libprobe_math.dylib"),
    ]}
    OUT.mkdir(exist_ok=True)
    (OUT / "build.json").write_text(json.dumps({"bytes": sizes, "seconds": measurements}, indent=2))


def inputs():
    mono = {}
    for key in SOURCES[:-1]:
        with wave.open(str(Path("input") / (key + ".wav"))) as src:
            assert (src.getnchannels(), src.getsampwidth(), src.getframerate(), src.getnframes()) == (1, 2, 48000, 96000)
            mono[key] = array("f", (v / 32768 for v in array("h", src.readframes(96000))))
    # Different left/right signals exercise stereo paths without platform math.
    mono["stereo"] = array("f", (v for pair in zip(mono["drums"], mono["loop"]) for v in pair))
    return {name: buf.tobytes() for name, buf in mono.items()}


def cases():
    for source in SOURCES:
        for engine in METHODS:
            for op, (ratio, pitch) in MODES.items():
                yield f"{source}-{engine}-{op}", source, engine, ratio, pitch


def digest(buf):
    return hashlib.sha256(buf).hexdigest()


def validate(raw, source, ratio):
    samples = array("f", raw)
    channels = 2 if source == "stereo" else 1
    assert len(samples) % channels == 0
    frames = len(samples) // channels
    assert abs(frames - 96000 * ratio) < 2048, frames
    assert all(map(math.isfinite, samples))
    assert all(max(map(abs, samples[k::channels])) > .001 for k in range(channels))
    return frames


def render(trials):
    OUT.mkdir(exist_ok=True)
    signals = inputs()
    meta = {"pins": PINS, "platform": platform.platform(), "arch": platform.machine(),
            "rust": command("rustc", "-V", capture=True).strip(),
            "clang": command("clang++", "--version", capture=True).splitlines()[0],
            "inputs": {k: digest(v) for k, v in signals.items()}, "results": {}}
    for key, source, engine, ratio, pitch in cases():
        inp = BUILD / "source.f32"
        inp.write_bytes(signals[source])
        dst = OUT / (key + ".f32")
        exe = Path({
            "timestretch": "target/release/sampler-probe",
            "timestretch_scalar": "portable/target/release/scalar-probe",
            "bungee_scalar": "build/plain",
        }.get(engine, "build/cpp") + EXE)
        report = command(exe, engine, inp, dst, str(2 if source == "stereo" else 1),
                         str(ratio), str(pitch), str(int(source == "vowel")), str(trials), capture=True)
        raw = dst.read_bytes()
        record = {"frames": validate(raw, source, ratio), "sha256": digest(raw)}
        if trials > 1:
            durations = list(map(float, report.splitlines()))
            assert len(durations) == trials
            record["median_ms"] = statistics.median(durations[1:])
        meta["results"][key] = record
        print(key, record, flush=True)
    (OUT / "receipt.json").write_text(json.dumps(meta, indent=2))


def errors(a, b):
    # Compare exact bit patterns, including signed zeros. Count unmatched tails
    # as different and pad with silence only for the numeric error measures.
    win, mac = array("f", a), array("f", b)
    different = sum(x != y for x, y in zip_longest(array("I", a), array("I", b)))
    delta = [abs(x-y) for x, y in zip_longest(win, mac, fillvalue=0.)]
    power = math.fsum(d*d for d in delta)
    reference = math.fsum(x*x for x in win)
    return {
        "max_abs": max(delta),
        "different_samples": different,
        "different_fraction": different / len(delta),
        "relative_db": 10 * math.log10(power / reference) if power else None,
    }


def compare():
    directories = [Path("windows"), OUT]
    win, mac = [json.loads((d / "receipt.json").read_text()) for d in directories]
    assert win["inputs"] == mac["inputs"] == {k: digest(v) for k, v in inputs().items()}
    assert win["pins"] == mac["pins"] == json.loads(json.dumps(PINS))
    assert win["rust"] == mac["rust"]
    summary = {}
    for key, source, engine, ratio, pitch in cases():
        a, b = [(d / (key + ".f32")).read_bytes() for d in directories]
        for buf, receipt in [(a, win), (b, mac)]:
            entry = receipt["results"][key]
            assert entry["sha256"] == digest(buf) and entry["frames"] == validate(buf, source, ratio)
        summary[key] = {**errors(a, b), "identical": a == b, "windows_bytes": len(a), "mac_bytes": len(b),
                        "first_byte": next((i for i, (x, y) in enumerate(zip(a, b)) if x != y),
                                           None if len(a) == len(b) else min(len(a), len(b)))}
    (OUT / "comparison.json").write_text(json.dumps(summary, indent=2))
    lines = ["| Engine | Identical cases |", "|---|---:|"]
    for engine in METHODS:
        tests = [v for k, v in summary.items() if k.split("-")[1] == engine]
        assert len(tests) == len(SOURCES) * len(MODES)
        lines.append(f"| {engine} | {sum(t['identical'] for t in tests)}/{len(tests)} |")
    print("\n".join(lines))
    if "GITHUB_STEP_SUMMARY" in os.environ:
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as out:
            print("\n".join(lines), file=out)


if __name__ == "__main__":
    if sys.argv[1] == "compare":
        compare()
        wide.compare(sys.modules[__name__])
        isolated.compare(sys.modules[__name__])
    elif sys.argv[1] == "render":
        build()
        timed = os.getenv("GITHUB_ACTIONS") == "true"
        render(4 if timed else 1)
        wide.render(sys.modules[__name__], timed)
        isolated.render(sys.modules[__name__])
    else:
        raise ValueError("use render or compare")
