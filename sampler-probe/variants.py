"""Generate disposable scalar experiment copies. Never modify a shared Cargo cache."""
from pathlib import Path
import json
import os
import shutil
import subprocess

GEN = Path("portable/gen")
LIBM = '\n[dependencies.libm]\nversion = "=0.2.16"\ndefault-features = false\n'


def replace(path, changes, prefix=""):
    text = path.read_text()
    for before, after in changes:
        if before not in text:
            raise ValueError(f"{path} lacks {before}")
        text = text.replace(before, after)
    path.write_text(prefix + text)


def prepare(command):
    if GEN.exists():
        shutil.rmtree(GEN)
    GEN.mkdir(parents=True)
    metadata = json.loads(command("cargo", "metadata", "--locked", "--format-version", "1", capture=True))
    fft = next(p for p in metadata["packages"] if p["name"] == "rustfft" and p["version"] == "6.4.1")
    shutil.copytree(Path(fft["manifest_path"]).parent, GEN / "rustfft")
    with (GEN / "rustfft/Cargo.toml").open("a") as out:
        out.write(LIBM)
    replace(GEN / "rustfft/src/twiddles.rs", [("angle.cos()", "libm::cos(angle)"),
                                              ("angle.sin()", "libm::sin(angle)")])

    src = Path("deps/timestretch-rs")
    for folder in (Path("."), Path("crates/timestretch-core")):
        dest = GEN / "timestretch" / folder
        shutil.copytree(src / folder / "src", dest / "src")
        manifest = (src / folder / "Cargo.toml").read_text().split("[dev-dependencies]")[0]
        manifest = manifest.replace('rustfft = "6"', 'rustfft = { version = "=6.4.1", default-features = false }')
        (dest / "Cargo.toml").write_text(manifest + LIBM)
        for f in (dest / "src").rglob("*.rs"):
            text = original = f.read_text()
            for before, after in [(".mul_add(", ".separate("), (".sin_cos()", ".stable_pair()"),
                                  (".sin()", ".stable_sin()"), (".cos()", ".stable_cos()"),
                                  (".atan2(", ".stable_angle("), (".tanh()", ".stable_tanh()"),
                                  (".sqrt()", ".stable_sqrt()")]:
                text = text.replace(before, after)
            if text != original:
                f.write_text(text + "\n#[allow(unused_imports)] use crate::stable::Stable as _;\n")
        shutil.copyfile("portable/math.rs", dest / "src/stable.rs")
        with (dest / "src/lib.rs").open("a") as f:
            f.write("\n#[allow(dead_code)] mod stable;\n")

    shutil.copytree("deps/bungee/src", GEN / "bungee/src")
    shutil.copytree("deps/bungee/bungee", GEN / "bungee/bungee")
    shutil.copyfile("deps/pffft/pffft.c", GEN / "pffft.c")
    replace(GEN / "pffft.c", [("cos(", "probe_cos("), ("sin(", "probe_sin(")],
            "extern double probe_cos(double); extern double probe_sin(double);\n")
    replace(GEN / "bungee/src/Stretcher.cpp", [
        ("std::arg(x)", "probe_atan2f(x.imag(), x.real())"),
        ("t = t.exp();", """for (int j = 0; j < t.size(); ++j) {
            float angle = t(j).imag();
            t(j) = std::complex<float>{probe_cosf(angle), probe_sinf(angle)};
        }""")], 'extern "C" float probe_atan2f(float,float), probe_cosf(float), probe_sinf(float);\n')


def scalar(command):
    prepare(command)
    env = dict(os.environ, RUSTFLAGS="-Cno-vectorize-loops -Cno-vectorize-slp")
    subprocess.run(["cargo", "build", "--release", "--locked", "-j2", "--manifest-path", "portable/Cargo.toml"],
                   check=True, env=env, timeout=180)
    flags = ["-O3", "-fno-fast-math", "-ffp-contract=off", "-fno-vectorize", "-fno-slp-vectorize",
             "-DNDEBUG", "-D_USE_MATH_DEFINES", "-DNOMINMAX", "-DPFFFT_SIMD_DISABLE", "-Ideps/pffft", "-w"]
    command("clang", *flags, "-c", GEN / "pffft.c", "-o", "build/plain.o")
    library = Path("portable/target/release")
    if os.name == "nt":
        shutil.copyfile(library / "probe_math.dll", "build/probe_math.dll")
        bridge = library / "probe_math.dll.lib"
    else:
        bridge = library / "libprobe_math.dylib"
    command("clang++", "-std=c++20", *flags, "-fwrapv", "-Ideps/eigen", "-Iportable/gen/bungee",
            "-DEIGEN_DONT_PARALLELIZE=1", "-DEIGEN_DONT_VECTORIZE", "-DEIGEN_MPL2_ONLY",
            "-DBUNGEE_SELF_TEST=0", '-DBUNGEE_VERSION="pinned"', "-DBUNGEE_SCALAR", "render.cpp",
            *sorted((GEN / "bungee/src").glob("*.cpp")), "build/plain.o", bridge,
            "-o", "build/plain.exe" if os.name == "nt" else "build/plain")
