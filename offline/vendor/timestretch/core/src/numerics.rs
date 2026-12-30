//! Numerical provider chosen explicitly at construction.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Numerics {
    #[default]
    Portable,
    Accelerate,
}
impl Numerics {
    pub fn available(self) -> bool {
        self == Self::Portable
    }
}
