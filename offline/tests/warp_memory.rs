use grooviq_offline::{RenderPlan, StereoView, WARP_VERSION, WarpMode, prepare_warp};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::sync::atomic::AtomicBool;

struct Meter;
thread_local! {
    static LIVE: Cell<Option<(usize,usize)>> = const {Cell::new(None)};
}

// SAFETY: layouts and pointers are forwarded unchanged to the system allocator.
unsafe impl GlobalAlloc for Meter {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if let Some((live, peak)) = LIVE.get() {
            let bytes = live + layout.size();
            LIVE.set(Some((bytes, peak.max(bytes))));
        }
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if let Some((live, peak)) = LIVE.get() {
            LIVE.set(Some((live.saturating_sub(layout.size()), peak)));
        }
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: Meter = Meter;

#[test]
fn allocation_free_plan_covers_retained_and_peak_heap() {
    for mode in [WarpMode::Tape, WarpMode::Music, WarpMode::Drums] {
        for rate in [32000, 44100, 48000, 96000, 192000, 384000] {
            let p = RenderPlan {
                version: WARP_VERSION,
                mode,
                source: vec![0, 8000, 16000],
                destination: vec![0, 4000, 20000],
                trim: 100..15900,
                cents: vec![1200, -700],
                hits: vec![4000],
            };
            let data = vec![0.1; 16000];
            let input = StereoView {
                left: &data,
                right: &data,
                rate,
            };
            LIVE.set(Some((0, 0)));
            let job = p.resolve(data.len(), rate).unwrap();
            let (result, scratch) = (job.result_bytes(), job.scratch_bytes());
            assert_eq!(LIVE.get(), Some((0, 0)));
            let a = prepare_warp(input, job, &AtomicBool::new(false)).unwrap();
            let (kept, peak) = LIVE.replace(None).unwrap();
            eprintln!(
                "{mode:?} {rate} Hz retained {kept}/{result} peak {peak}/{}",
                result + scratch
            );
            assert!(kept >= a.frames() * 8 && kept <= result);
            assert!(peak <= result + scratch);
            assert_eq!(a.version(), WARP_VERSION);
            let resolved = p.resolve(data.len(), rate).unwrap();
            assert_eq!(a.rate(), resolved.rate());
            assert_eq!(a.trim(), resolved.trim());
            assert_eq!(a.frames(), resolved.frames());
            assert_eq!(a.boundaries(), resolved.boundaries());
        }
    }
}
