use std::{
    cell::RefCell,
    collections::BTreeMap,
    fs::File,
    io::{Read, Result, Seek, SeekFrom},
    time::Instant,
};
thread_local! {
    static DATA:RefCell<BTreeMap<&'static str,u64>>=RefCell::default();
    static READ:std::cell::Cell<u64>=const{std::cell::Cell::new(0)};
}
pub fn record(key: &'static str, start: Instant) {
    let t = start.elapsed().as_nanos() as u64;
    DATA.with_borrow_mut(|d| {
        d.insert(key, t);
    });
}
pub fn mark(key: &'static str) -> (Instant, u64) {
    DATA.with_borrow_mut(|d| {
        d.insert(key, 0);
    });
    (Instant::now(), READ.get())
}
pub fn finish(key: &'static str, (start, reads): (Instant, u64)) {
    let dt = start.elapsed().as_nanos() as u64 - (READ.get() - reads);
    DATA.with_borrow_mut(|d| {
        d.insert(key, dt);
    });
}
pub fn take() -> BTreeMap<&'static str, u64> {
    let mut d = DATA.take();
    d.insert("io", READ.take());
    d
}
pub struct Reader(pub File);
impl Read for Reader {
    fn read(&mut self, buf: &mut [u8]) -> Result<usize> {
        let t = Instant::now();
        let r = self.0.read(buf);
        READ.set(READ.get() + t.elapsed().as_nanos() as u64);
        DATA.with_borrow_mut(|d| {
            *d.entry("read_calls").or_default() += 1;
            *d.entry("read_bytes").or_default() += *r.as_ref().unwrap_or(&0) as u64;
        });
        r
    }
}
impl Seek for Reader {
    fn seek(&mut self, pos: SeekFrom) -> Result<u64> {
        let t = Instant::now();
        let r = self.0.seek(pos);
        READ.set(READ.get() + t.elapsed().as_nanos() as u64);
        r
    }
}
