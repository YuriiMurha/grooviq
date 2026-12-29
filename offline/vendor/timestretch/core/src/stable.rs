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
