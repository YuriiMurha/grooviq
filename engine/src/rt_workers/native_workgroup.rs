//! Native membership for a retained CoreAudio workgroup.

use super::{AudioWorkgroup, workgroup::Membership};
use std::ffi::{c_int, c_void};
use std::io;
use std::mem::MaybeUninit;
use std::ptr::{self, NonNull};
use std::sync::Arc;

// The supported 64-bit macOS SDK's os_workgroup_join_token_s is a uint32_t
// signature followed by 36 opaque bytes. Leave receives the same allocation.
#[repr(C)]
struct JoinToken {
    _signature: u32,
    _opaque: [u8; 36],
}

unsafe extern "C" {
    fn os_release(group: *mut c_void);
    fn os_workgroup_max_parallel_threads(group: *mut c_void, attr: *const c_void) -> c_int;
    fn os_workgroup_join(group: *mut c_void, token: *mut JoinToken) -> c_int;
    fn os_workgroup_leave(group: *mut c_void, token: *mut JoinToken);
}

pub(crate) struct NativeWorkgroup(NonNull<c_void>);

// SAFETY: The retained OS object is shared by the device's member threads. Native
// join and leave are called with each thread's own token. Drop consumes the one
// owned reference only after all guards and factories have released their Arcs.
unsafe impl Send for NativeWorkgroup {}
unsafe impl Sync for NativeWorkgroup {}

impl NativeWorkgroup {
    /// Takes the owned reference returned by CoreAudio.
    ///
    /// # Safety
    /// The pointer must be a live retained os_workgroup_t.
    pub(crate) unsafe fn from_retained(raw: NonNull<c_void>) -> AudioWorkgroup {
        let group = Arc::new(Self(raw));
        // SAFETY: The group is retained and the unused attributes argument is null.
        let recommended = unsafe { os_workgroup_max_parallel_threads(raw.as_ptr(), ptr::null()) };
        AudioWorkgroup::new(usize::try_from(recommended).unwrap_or(0), move || {
            group.join()
        })
    }

    fn join(self: &Arc<Self>) -> io::Result<Membership> {
        let mut token = Box::new(MaybeUninit::<JoinToken>::uninit());
        // SAFETY: This worker owns the token storage and the Arc retains the group.
        let result = unsafe { os_workgroup_join(self.0.as_ptr(), token.as_mut_ptr()) };
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result));
        }
        let group = Arc::clone(self);
        Ok(Membership::new(move || {
            // SAFETY: The guard is !Send and API success populated this thread's token.
            unsafe { os_workgroup_leave(group.0.as_ptr(), token.as_mut_ptr()) };
        }))
    }
}

impl Drop for NativeWorkgroup {
    fn drop(&mut self) {
        // SAFETY: This instance owns the retained CoreAudio reference.
        unsafe { os_release(self.0.as_ptr()) };
    }
}
