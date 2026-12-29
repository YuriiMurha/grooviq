"""Rebuild the private scalar engine with make import-timestretch. Never edit vendor by hand."""

from hashlib import sha256
from io import BytesIO
from pathlib import Path
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen


HERE = Path(__file__).resolve().parent
REPO = "https://github.com/robmorgan/timestretch-rs.git"
REV = "76ad53a6abb76fc57871376ec2f124b876996a85"
FFT = "rustfft-6.4.1"
CHECKSUM = "21db5f9893e91f41798c88680037dba611ca6674703c1a18601b01a72c8adb89"


def sources(tmp):
    # Local mirrors are optional. Read Git objects, never working files.
    repo = os.environ.get("TIMESTRETCH_REPO")
    if not repo:
        repo = tmp / "upstream"
        subprocess.run(["git", "init", "-q", "--bare", repo], check=True)
        subprocess.run(["git", "-C", repo, "fetch", "--depth=1", REPO, REV], check=True)
    tree = subprocess.check_output(["git", "-C", repo, "archive", REV, "src", "LICENSE",
                                    "crates/timestretch-core/src"])
    if path := os.environ.get("RUSTFFT_CRATE"):
        crate = Path(path).read_bytes()
    else:
        with urlopen(f"https://static.crates.io/crates/rustfft/{FFT}.crate", timeout=60) as f:
            crate = f.read()
    if sha256(crate).hexdigest() != CHECKSUM:
        raise ValueError("unexpected RustFFT archive")
    for data in (tree, crate):
        with tarfile.open(fileobj=BytesIO(data)) as archive:
            archive.extractall(tmp, filter="data")


def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(('\n'.join(line.rstrip() for line in text.splitlines()).strip() + '\n').encode())


def lines(path, *spans):
    """Inclusive upstream line ranges, pinned to REV or CHECKSUM above."""
    src = path.read_text(encoding="utf-8").splitlines(keepends=True)
    return "".join("".join(src[start - 1:end]) for start, end in spans)


def manifest(root, name, deps, license="MIT", version="0.17.0"):
    write(root / "Cargo.toml", f'''[package]
name = "{name}"
version = "{version}"
edition = "2024"
license = "{license}"
publish = false

[dependencies]
libm = {{ version = "=0.2.16", default-features = false }}
{deps}

[lints.rust]
unsafe_code = "forbid"

# Preserve upstream idioms in the extracted scalar kernels.
[lints.clippy]
style = {{ level = "allow", priority = -1 }}
disallowed_methods = "deny"
manual_memcpy = "allow"
manual_is_multiple_of = "allow"
''')


def rustfft(src, root):
    for notice in ("LICENSE-MIT", "LICENSE-APACHE"):
        write(root / notice, (src / notice).read_text(encoding="utf-8"))
    manifest(root, "rustfft", 'num-complex = "=0.4.6"\nnum-traits = "=0.2.19"',
             "MIT OR Apache-2.0", "6.4.1")
    src = src / "src"
    algo = src / "algorithm"
    # Same scalar recipes as plan.rs design_radixn. Keep only the reachable
    # butterflies. Replace LoadStore's unchecked indexing with safe slices.
    kernels = "struct Butterfly2<T>(std::marker::PhantomData<T>);\n"
    kernels += lines(algo / "butterflies.rs", (159, 159), (167, 173), (181, 182),
                     (251, 293), (321, 322), (719, 779), (1485, 1581))
    kernels = re.sub(r"boilerplate_fft_butterfly!\([^;]+;", "", kernels)
    kernels = kernels.replace("self.fft_direction()", "self.butterfly8.direction")
    kernels = kernels.replace("0.5f64.sqrt()", "libm::sqrt(0.5)")
    kernels += lines(algo / "radixn.rs", (380, 403))
    kernels = kernels.replace("unsafe fn", "fn").replace("perform_fft_butterfly", "perform_fft_contiguous")
    kernels = re.sub(r"mut (buffer|data): impl LoadStore<T>", r"\1: &mut [Complex<T>]", kernels)
    kernels = kernels.replace("impl Load<T>", "&[Complex<T>]")
    kernels = kernels.replace("idx + 0 * num_columns", "idx").replace("1 * num_columns", "num_columns")
    kernels = kernels.replace("tw_idx + 0", "tw_idx")
    kernels = re.sub(r"(\w+)\.load\(([^)]+)\)", r"\1[\2]", kernels)
    kernels = re.sub(r"(\w+)\.store\(([^,]+), ([^)]+)\);", r"\1[\3] = \2;", kernels)
    transpose = (lines(src / "array_utils.rs", (372, 414))
                 + "output[output_index] = input[input_index];\n"
                 + lines(src / "array_utils.rs", (419, 458)))
    twiddles = lines(src / "twiddles.rs", (6, 23), (59, 70))
    twiddles = twiddles.replace("angle.cos()", "libm::cos(angle)").replace("angle.sin()", "libm::sin(angle)")
    # Specialize the Radix4 wrapper to a single in-place transform and caller scratch.
    radix = algo / "radix4.rs"
    layer = lines(radix, (146, 165)).replace("unsafe { butterfly_4(data, layer_twiddles, num_columns, &butterfly4) }",
                                            "butterfly_4(data, layer_twiddles, num_columns, &butterfly4);")
    code = '''#![forbid(unsafe_code)]
pub use num_complex;
use num_complex::Complex;
''' + lines(src / "common.rs", (1, 7)) + lines(src / "lib.rs", (145, 150))
    code += "mod twiddles { use super::*;\n" + twiddles + "}\n"
    code += transpose.replace("pub fn ", "fn ") + kernels.replace("pub struct ", "struct ") + '''
enum Base<T> { Eight(Butterfly8<T>), Sixteen(Butterfly16<T>) }

pub struct Radix4<T> {
    base: Base<T>,
    base_len: usize,
    direction: FftDirection,
    twiddles: Box<[Complex<T>]>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct UnsupportedSize(pub usize);

impl<T: FftNum> Radix4<T> {
    pub fn new(len: usize, direction: FftDirection) -> Result<Self, UnsupportedSize> {
        let (base_len, base) = match len {
            1024 | 4096 => (16, Base::Sixteen(Butterfly16::new(direction))),
            2048 | 8192 => (8, Base::Eight(Butterfly8::new(direction))),
            _ => return Err(UnsupportedSize(len)),
        };
''' + lines(radix, (75, 92)) + '''
        Ok(Self { base, base_len, direction, twiddles: twiddle_factors.into_boxed_slice() })
    }

    pub fn process_with_scratch(&self, input: &mut [Complex<T>], scratch: &mut [Complex<T>]) {
        assert_eq!(input.len(), self.twiddles.len() + self.base_len);
        self.perform_fft_immut(input, scratch);
        input.copy_from_slice(scratch);
    }

    fn perform_fft_immut(&self, input: &[Complex<T>], output: &mut [Complex<T>]) {
        bitreversed_transpose::<Complex<T>, 4>(self.base_len, input, output);
        for chunk in output.chunks_exact_mut(self.base_len) {
            match &self.base {
                Base::Eight(b) => b.perform_fft_contiguous(chunk),
                Base::Sixteen(b) => b.perform_fft_contiguous(chunk),
            }
        }
''' + layer + "}\n"
    write(root / "src/lib.rs", code)


# Portable math bridge from sampler-probe/portable/math.rs in study #1192.
STABLE = '''
pub trait Stable: Sized {
    fn separate(self, b: Self, c: Self) -> Self;
    fn stable_sin(self) -> Self;
    fn stable_cos(self) -> Self;
    fn stable_pair(self) -> (Self, Self);
    fn stable_angle(self, x: Self) -> Self;
    fn stable_tanh(self) -> Self;
    fn stable_sqrt(self) -> Self;
}

macro_rules! stable {
    ($ty:ty,$sin:ident,$cos:ident,$atan:ident,$tanh:ident,$sqrt:ident) => {
        impl Stable for $ty {
            fn separate(self, b: Self, c: Self) -> Self {
                self * b + c
            }
            fn stable_sin(self) -> Self {
                libm::$sin(self)
            }
            fn stable_cos(self) -> Self {
                libm::$cos(self)
            }
            fn stable_pair(self) -> (Self, Self) {
                (self.stable_sin(), self.stable_cos())
            }
            fn stable_angle(self, x: Self) -> Self {
                libm::$atan(self, x)
            }
            fn stable_tanh(self) -> Self {
                libm::$tanh(self)
            }
            fn stable_sqrt(self) -> Self {
                libm::$sqrt(self)
            }
        }
    };
}
stable!(f32, sinf, cosf, atan2f, tanhf, sqrtf);
stable!(f64, sin, cos, atan2, tanh, sqrt);
'''


def portable(text):
    text = text.replace("2.0f64.powf(", "libm::pow(2.0, ")
    result = text
    for original, stable in [("mul_add", "separate"), ("sin_cos", "stable_pair"),
                             ("sin", "stable_sin"), ("cos", "stable_cos"),
                             ("atan2", "stable_angle"), ("tanh", "stable_tanh"),
                             ("sqrt", "stable_sqrt")]:
        if original in ("sin_cos", "sqrt", "sin", "cos", "tanh"):
            result = result.replace(f".{original}()", f".{stable}()")
        else:
            result = result.replace(f".{original}(", f".{stable}(")
    if result != text:
        result += "\nuse crate::stable::Stable as _;\n"
    return result


def stretch(tmp, root):
    core = root / "core"
    manifest(root, "timestretch", 'timestretch-core = { path = "core" }')
    manifest(core, "timestretch-core", 'rustfft = { path = "../rustfft" }')
    write(root / "LICENSE", (tmp / "LICENSE").read_text(encoding="utf-8"))
    write(root / "PROVENANCE", f"""Generated by make import-timestretch. Do not edit.
{REPO} @ {REV} (timestretch and timestretch-core, MIT)
https://static.crates.io/crates/rustfft/{FFT}.crate SHA-256 {CHECKSUM}
Scalar libm bridge from Grooviq study dbfbb2505e9a8e09eed59edd44d39d465c05a1f9.
Native 44100/48000 Hz use 4096 (vocoder) and 1024 (splitter and analysis).
Native 96000 Hz uses 8192 and 2048. Other accepted rates convert through 48000 Hz.
RustFFT is used under MIT. Its files were modified by the importer.
RustFFT scalar Radix4 uses base 16 for 1024/4096 and base 8 for 2048/8192.
The upstream tables/README.md describes all six original tables. Only the flank
and the 4096 and 8192 cosine tables are used here.
See offline/import_timestretch.py for source ranges and local changes.""")
    src = tmp / "src"
    kernel = tmp / "crates/timestretch-core/src"
    write(core / "src/stable.rs", STABLE)
    for name in ("error", "render", "session", "session_types"):
        write(root / f"src/{name}.rs", portable((src / f"{name}.rs").read_text(encoding="utf-8")))
    stable = "\n#[allow(dead_code)] mod stable;\n"
    write(root / "src/lib.rs", lines(src / "lib.rs", (20, 29)))
    write(root / "src/support/mod.rs", lines(src / "support/mod.rs", (1, 2)))
    write(root / "src/support/ring_buffer.rs", lines(src / "support/ring_buffer.rs", (1, 143)))
    resample = lines(src / "support/resample.rs", (3, 5), (202, 317), (337, 357), (443, 733))
    resample = resample.replace("pi_u.sin()", "libm::sin(pi_u)")
    resample = resample.replace("(1.0 - t * t).max(0.0).sqrt()", "libm::sqrt((1.0 - t * t).max(0.0))")
    write(root / "src/support/resample.rs", resample)
    write(core / "src/lib.rs", lines(kernel / "lib.rs", (1, 4), (10, 17)) + stable)
    write(core / "src/numerics.rs", lines(kernel / "numerics.rs", (1, 6), (11, 13))
          + "self == Self::Portable } }")
    for name in ("error.rs", "memory.rs"):
        write(core / "src" / name, (kernel / name).read_text(encoding="utf-8"))
    src = kernel / "processor"
    dest = core / "src/processor"
    write(dest / "mod.rs", "#![allow(dead_code, unused_imports)]\n"
          + lines(src / "mod.rs", (4, 6), (9, 11), (15, 23), (26, None)))
    # Omit test modules, optional QA snapshots, profiling and Apple adapters.
    files = {
        "analysis": [(1, 366)], "buffering": [], "marks": [],
        "math": [(3, 3), (6, 7)],
        "phase_vocoder": [
            (1, 86), (88, 102), (106, 106), (111, 180), (182, 566), (574, 583),
            (585, 668), (672, 674), (676, 676), (690, 812), (814, 814),
            (816, 816), (823, None),
        ],
        "resample": [],
        "scheduling": [(1, 11), (14, 16), (20, 1051), (1070, 1451), (1496, 1795), (1800, None)],
        "selector": [], "splitter": [], "synthesis": [(1, 422)],
        "tables": [(1, 13), (17, None)], "transient": [],
    }
    for name, spans in files.items():
        text = lines(src / f"{name}.rs", *(spans or [(1, None)]))
        text = re.sub(r' *#\[cfg\(feature = "qa"\)\]\n *let _.*?profile = .*?;\n', '', text)
        text = re.sub(r"(fft: PackedFft::new\(.*?\)),", r"\1?,", text)
        text = text.replace("advanced with fused double arithmetic", "advanced with separate rounding")
        write(dest / f"{name}.rs", portable(text))
    unused = ("cosine-512.bin", "cosine-1024.bin", "cosine-2048.bin")
    shutil.copytree(src / "tables", dest / "tables", ignore=shutil.ignore_patterns(*unused))
    fft = src / "fft.rs"
    adapter = '''use rustfft::{Radix4, FftDirection, num_complex::Complex};
''' + lines(fft, (4, 5)) + '''pub(crate) struct PackedFft {
    forward: Radix4<f32>,
    inverse: Radix4<f32>,
    work: Vec<Complex<f32>>,
    scratch: Vec<Complex<f32>>,
}
impl PackedFft {
    pub fn new(size: usize, _: crate::Numerics) -> Result<Self, crate::StretchError> {
        let plan = |direction| Radix4::new(size, direction).map_err(|_| super::invalid("unsupported FFT size"));
        Ok(Self {
            forward: plan(FftDirection::Forward)?,
            inverse: plan(FftDirection::Inverse)?,
            work: vec![Complex::default(); size],
            scratch: vec![Complex::default(); size],
        })
    }
''' + lines(fft, (30, 79), (114, 119)).replace("RustFft", "PackedFft")
    write(dest / "fft.rs", adapter)


def main():
    with tempfile.TemporaryDirectory(dir=HERE) as folder:
        tmp = Path(folder)
        sources(tmp)
        tree = tmp / "timestretch"
        stretch(tmp, tree)
        rustfft(tmp / FFT, tree / "rustfft")
        subprocess.run(["rustfmt", "--edition", "2024", "--config", "newline_style=Unix",
                        *sorted(tree.rglob("lib.rs"))], check=True, cwd=HERE)
        sums = "".join(f"{sha256(p.read_bytes()).hexdigest()}  {p.relative_to(tree).as_posix()}\n"
                       for p in sorted(tree.rglob("*"), key=lambda p: p.as_posix()) if p.is_file())
        target = HERE / "vendor/timestretch"
        target.parent.mkdir(exist_ok=True)
        if target.exists():
            target.rename(tmp / "old")
        tree.rename(target)
        write(HERE / "vendor/timestretch.sha256", sums)


if __name__ == "__main__":
    main()
