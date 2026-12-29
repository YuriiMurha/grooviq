#![forbid(unsafe_code)]
pub use num_complex;
use num_complex::Complex;
use num_traits::{FromPrimitive, Signed};
use std::fmt::Debug;

/// Generic floating point number, implemented for f32 and f64
pub trait FftNum: Copy + FromPrimitive + Signed + Sync + Send + Debug + 'static {}

impl<T> FftNum for T where T: Copy + FromPrimitive + Signed + Sync + Send + Debug + 'static {}
/// Represents a FFT direction, IE a forward FFT or an inverse FFT
#[derive(Copy, Clone, PartialEq, Eq, Debug)]
pub enum FftDirection {
    Forward,
    Inverse,
}
mod twiddles {
    use super::*;
    pub fn compute_twiddle<T: FftNum>(
        index: usize,
        fft_len: usize,
        direction: FftDirection,
    ) -> Complex<T> {
        let constant = -2f64 * std::f64::consts::PI / fft_len as f64;
        let angle = constant * index as f64;

        let result = Complex {
            re: T::from_f64(libm::cos(angle)).unwrap(),
            im: T::from_f64(libm::sin(angle)).unwrap(),
        };

        match direction {
            FftDirection::Forward => result,
            FftDirection::Inverse => result.conj(),
        }
    }
    pub fn rotate_90<T: FftNum>(value: Complex<T>, direction: FftDirection) -> Complex<T> {
        match direction {
            FftDirection::Forward => Complex {
                re: value.im,
                im: -value.re,
            },
            FftDirection::Inverse => Complex {
                re: -value.im,
                im: value.re,
            },
        }
    }
}
fn bitreversed_transpose<T: Copy, const D: usize>(height: usize, input: &[T], output: &mut [T]) {
    let width = input.len() / height;

    // Let's make sure the arguments are ok
    assert!(D > 1 && input.len() % height == 0 && input.len() == output.len());

    let strided_width = width / D;
    let rev_digits = if D.is_power_of_two() {
        let width_bits = width.trailing_zeros();
        let d_bits = D.trailing_zeros();

        // verify that width is a power of d
        assert!(width_bits % d_bits == 0);
        width_bits / d_bits
    } else {
        compute_logarithm::<D>(width).unwrap()
    };

    for x in 0..strided_width {
        let mut i = 0;
        let x_fwd = [(); D].map(|_| {
            let value = D * x + i;
            i += 1;
            value
        }); // If we had access to rustc 1.63, we could use std::array::from_fn instead
        let x_rev = x_fwd.map(|x| reverse_bits::<D>(x, rev_digits));

        // Assert that the the bit reversed indices will not exceed the length of the output.
        // The highest index the loop reaches is: (x_rev[n] + 1)*height - 1
        // The last element of the data is at index: width*height - 1
        // Thus it is sufficient to assert that x_rev[n]<width.
        for r in x_rev {
            assert!(r < width);
        }
        for y in 0..height {
            for (fwd, rev) in x_fwd.iter().zip(x_rev.iter()) {
                let input_index = *fwd + y * width;
                let output_index = y + *rev * height;

                output[output_index] = input[input_index];
            }
        }
    }
}

// Repeatedly divide `value` by divisor `D`, `iters` times, and apply the remainders to a new value
// When D is a power of 2, this is exactly equal (implementation and assembly)-wise to a bit reversal
// When D is not a power of 2, think of this function as a logical equivalent to a bit reversal
fn reverse_bits<const D: usize>(value: usize, rev_digits: u32) -> usize {
    assert!(D > 1);

    let mut result: usize = 0;
    let mut value = value;
    for _ in 0..rev_digits {
        result = (result * D) + (value % D);
        value = value / D;
    }
    result
}

// computes `n` such that `D ^ n == value`. Returns `None` if `value` is not a perfect power of `D`, otherwise returns `Some(n)`
fn compute_logarithm<const D: usize>(value: usize) -> Option<u32> {
    if value == 0 || D < 2 {
        return None;
    }

    let mut current_exponent = 0;
    let mut current_value = value;

    while current_value % D == 0 {
        current_exponent += 1;
        current_value /= D;
    }

    if current_value == 1 {
        Some(current_exponent)
    } else {
        None
    }
}
struct Butterfly2<T>(std::marker::PhantomData<T>);
impl<T: FftNum> Butterfly2<T> {
    #[inline(always)]
    fn perform_fft_strided(left: &mut Complex<T>, right: &mut Complex<T>) {
        let temp = *left + *right;

        *right = *left - *right;
        *left = temp;
    }
}

struct Butterfly4<T> {
    direction: FftDirection,
    _phantom: std::marker::PhantomData<T>,
}

impl<T: FftNum> Butterfly4<T> {
    #[inline(always)]
    pub fn new(direction: FftDirection) -> Self {
        Self {
            direction,
            _phantom: std::marker::PhantomData,
        }
    }
    #[inline(always)]
    fn perform_fft_contiguous(&self, buffer: &mut [Complex<T>]) {
        //we're going to hardcode a step of mixed radix
        //aka we're going to do the six step algorithm

        // step 1: transpose, which we're skipping because we're just going to perform non-contiguous FFTs
        let mut value0 = buffer[0];
        let mut value1 = buffer[1];
        let mut value2 = buffer[2];
        let mut value3 = buffer[3];

        // step 2: column FFTs
        Butterfly2::perform_fft_strided(&mut value0, &mut value2);
        Butterfly2::perform_fft_strided(&mut value1, &mut value3);

        // step 3: apply twiddle factors (only one in this case, and it's either 0 + i or 0 - i)
        value3 = twiddles::rotate_90(value3, self.direction);

        // step 4: transpose, which we're skipping because we're the previous FFTs were non-contiguous

        // step 5: row FFTs
        Butterfly2::perform_fft_strided(&mut value0, &mut value1);
        Butterfly2::perform_fft_strided(&mut value2, &mut value3);

        // step 6: transpose by swapping index 1 and 2
        buffer[0] = value0;
        buffer[1] = value2;
        buffer[2] = value1;
        buffer[3] = value3;
    }
}

struct Butterfly8<T> {
    root2: T,
    direction: FftDirection,
}

impl<T: FftNum> Butterfly8<T> {
    #[inline(always)]
    pub fn new(direction: FftDirection) -> Self {
        Self {
            root2: T::from_f64(libm::sqrt(0.5)).unwrap(),
            direction,
        }
    }

    #[inline(always)]
    fn perform_fft_contiguous(&self, buffer: &mut [Complex<T>]) {
        let butterfly4 = Butterfly4::new(self.direction);

        //we're going to hardcode a step of mixed radix
        //aka we're going to do the six step algorithm

        // step 1: transpose the input into the scratch
        let mut scratch0 = [buffer[0], buffer[2], buffer[4], buffer[6]];
        let mut scratch1 = [buffer[1], buffer[3], buffer[5], buffer[7]];

        // step 2: column FFTs
        butterfly4.perform_fft_contiguous(&mut scratch0);
        butterfly4.perform_fft_contiguous(&mut scratch1);

        // step 3: apply twiddle factors
        scratch1[1] = (twiddles::rotate_90(scratch1[1], self.direction) + scratch1[1]) * self.root2;
        scratch1[2] = twiddles::rotate_90(scratch1[2], self.direction);
        scratch1[3] = (twiddles::rotate_90(scratch1[3], self.direction) - scratch1[3]) * self.root2;

        // step 4: transpose -- skipped because we're going to do the next FFTs non-contiguously

        // step 5: row FFTs
        for i in 0..4 {
            Butterfly2::perform_fft_strided(&mut scratch0[i], &mut scratch1[i]);
        }

        // step 6: copy data to the output. we don't need to transpose, because we skipped the step 4 transpose
        for i in 0..4 {
            buffer[i] = scratch0[i];
        }
        for i in 0..4 {
            buffer[i + 4] = scratch1[i];
        }
    }
}

struct Butterfly16<T> {
    butterfly8: Butterfly8<T>,
    twiddle1: Complex<T>,
    twiddle2: Complex<T>,
    twiddle3: Complex<T>,
}

impl<T: FftNum> Butterfly16<T> {
    #[inline(always)]
    pub fn new(direction: FftDirection) -> Self {
        Self {
            butterfly8: Butterfly8::new(direction),
            twiddle1: twiddles::compute_twiddle(1, 16, direction),
            twiddle2: twiddles::compute_twiddle(2, 16, direction),
            twiddle3: twiddles::compute_twiddle(3, 16, direction),
        }
    }

    #[inline(never)]
    fn perform_fft_contiguous(&self, buffer: &mut [Complex<T>]) {
        let butterfly4 = Butterfly4::new(self.butterfly8.direction);

        // we're going to hardcode a step of split radix
        // step 1: copy and reorder the  input into the scratch
        let mut scratch_evens = [
            buffer[0], buffer[2], buffer[4], buffer[6], buffer[8], buffer[10], buffer[12],
            buffer[14],
        ];

        let mut scratch_odds_n1 = [buffer[1], buffer[5], buffer[9], buffer[13]];
        let mut scratch_odds_n3 = [buffer[15], buffer[3], buffer[7], buffer[11]];

        // step 2: column FFTs
        self.butterfly8.perform_fft_contiguous(&mut scratch_evens);
        butterfly4.perform_fft_contiguous(&mut scratch_odds_n1);
        butterfly4.perform_fft_contiguous(&mut scratch_odds_n3);

        // step 3: apply twiddle factors
        scratch_odds_n1[1] = scratch_odds_n1[1] * self.twiddle1;
        scratch_odds_n3[1] = scratch_odds_n3[1] * self.twiddle1.conj();

        scratch_odds_n1[2] = scratch_odds_n1[2] * self.twiddle2;
        scratch_odds_n3[2] = scratch_odds_n3[2] * self.twiddle2.conj();

        scratch_odds_n1[3] = scratch_odds_n1[3] * self.twiddle3;
        scratch_odds_n3[3] = scratch_odds_n3[3] * self.twiddle3.conj();

        // step 4: cross FFTs
        Butterfly2::perform_fft_strided(&mut scratch_odds_n1[0], &mut scratch_odds_n3[0]);
        Butterfly2::perform_fft_strided(&mut scratch_odds_n1[1], &mut scratch_odds_n3[1]);
        Butterfly2::perform_fft_strided(&mut scratch_odds_n1[2], &mut scratch_odds_n3[2]);
        Butterfly2::perform_fft_strided(&mut scratch_odds_n1[3], &mut scratch_odds_n3[3]);

        // apply the butterfly 4 twiddle factor, which is just a rotation
        scratch_odds_n3[0] = twiddles::rotate_90(scratch_odds_n3[0], self.butterfly8.direction);
        scratch_odds_n3[1] = twiddles::rotate_90(scratch_odds_n3[1], self.butterfly8.direction);
        scratch_odds_n3[2] = twiddles::rotate_90(scratch_odds_n3[2], self.butterfly8.direction);
        scratch_odds_n3[3] = twiddles::rotate_90(scratch_odds_n3[3], self.butterfly8.direction);

        //step 5: copy/add/subtract data back to buffer
        buffer[0] = scratch_evens[0] + scratch_odds_n1[0];
        buffer[1] = scratch_evens[1] + scratch_odds_n1[1];
        buffer[2] = scratch_evens[2] + scratch_odds_n1[2];
        buffer[3] = scratch_evens[3] + scratch_odds_n1[3];
        buffer[4] = scratch_evens[4] + scratch_odds_n3[0];
        buffer[5] = scratch_evens[5] + scratch_odds_n3[1];
        buffer[6] = scratch_evens[6] + scratch_odds_n3[2];
        buffer[7] = scratch_evens[7] + scratch_odds_n3[3];
        buffer[8] = scratch_evens[0] - scratch_odds_n1[0];
        buffer[9] = scratch_evens[1] - scratch_odds_n1[1];
        buffer[10] = scratch_evens[2] - scratch_odds_n1[2];
        buffer[11] = scratch_evens[3] - scratch_odds_n1[3];
        buffer[12] = scratch_evens[4] - scratch_odds_n3[0];
        buffer[13] = scratch_evens[5] - scratch_odds_n3[1];
        buffer[14] = scratch_evens[6] - scratch_odds_n3[2];
        buffer[15] = scratch_evens[7] - scratch_odds_n3[3];
    }
}

#[inline(never)]
pub(crate) fn butterfly_4<T: FftNum>(
    data: &mut [Complex<T>],
    twiddles: &[Complex<T>],
    num_columns: usize,
    butterfly4: &Butterfly4<T>,
) {
    for idx in 0..num_columns {
        let tw_idx = idx * 3;
        let mut scratch = [
            data[idx],
            data[idx + num_columns] * twiddles[tw_idx],
            data[idx + 2 * num_columns] * twiddles[tw_idx + 1],
            data[idx + 3 * num_columns] * twiddles[tw_idx + 2],
        ];

        butterfly4.perform_fft_contiguous(&mut scratch);

        data[idx] = scratch[0];
        data[idx + num_columns] = scratch[1];
        data[idx + 2 * num_columns] = scratch[2];
        data[idx + 3 * num_columns] = scratch[3];
    }
}

enum Base<T> {
    Eight(Butterfly8<T>),
    Sixteen(Butterfly16<T>),
}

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
        // precompute the twiddle factors this algorithm will use.
        // we're doing the same precomputation of twiddle factors as the mixed radix algorithm where width=4 and height=len/4
        // but mixed radix only does one step and then calls itself recusrively, and this algorithm does every layer all the way down
        // so we're going to pack all the "layers" of twiddle factors into a single array, starting with the bottom layer and going up
        const ROW_COUNT: usize = 4;
        let mut cross_fft_len = base_len;
        let mut twiddle_factors = Vec::with_capacity(len * 2);
        while cross_fft_len < len {
            let num_columns = cross_fft_len;
            cross_fft_len *= ROW_COUNT;

            for i in 0..num_columns {
                for k in 1..ROW_COUNT {
                    let twiddle = twiddles::compute_twiddle(i * k, cross_fft_len, direction);
                    twiddle_factors.push(twiddle);
                }
            }
        }

        Ok(Self {
            base,
            base_len,
            direction,
            twiddles: twiddle_factors.into_boxed_slice(),
        })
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
        // cross-FFTs
        const ROW_COUNT: usize = 4;
        let mut cross_fft_len = self.base_len;
        let mut layer_twiddles: &[Complex<T>] = &self.twiddles;

        let butterfly4 = Butterfly4::new(self.direction);

        while cross_fft_len < output.len() {
            let num_columns = cross_fft_len;
            cross_fft_len *= ROW_COUNT;

            for data in output.chunks_exact_mut(cross_fft_len) {
                butterfly_4(data, layer_twiddles, num_columns, &butterfly4);
            }

            // skip past all the twiddle factors used in this layer
            let twiddle_offset = num_columns * (ROW_COUNT - 1);
            layer_twiddles = &layer_twiddles[twiddle_offset..];
        }
    }
}
