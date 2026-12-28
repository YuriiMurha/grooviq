// Functions used in the isolated scalar Bungee/PFFFT comparison.
#[unsafe(no_mangle)]
pub extern "C" fn probe_sin(x: f64) -> f64 {
    libm::sin(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn probe_cos(x: f64) -> f64 {
    libm::cos(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn probe_sinf(x: f32) -> f32 {
    libm::sinf(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn probe_cosf(x: f32) -> f32 {
    libm::cosf(x)
}
#[unsafe(no_mangle)]
pub extern "C" fn probe_atan2f(y: f32, x: f32) -> f32 {
    libm::atan2f(y, x)
}
