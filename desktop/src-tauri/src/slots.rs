//! A cap on how many connections of one kind are served at once.

use std::sync::atomic::{AtomicUsize, Ordering};

/// One taken place. Dropping it frees the place on every exit path.
pub(crate) struct Slot(&'static AtomicUsize);

impl Slot {
    pub(crate) fn acquire(taken: &'static AtomicUsize, limit: usize) -> Option<Self> {
        let slot = Self(taken);
        (taken.fetch_add(1, Ordering::Relaxed) < limit).then_some(slot)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_counter_refuses_and_a_dropped_slot_frees_its_place() {
        static TAKEN: AtomicUsize = AtomicUsize::new(0);
        let first = Slot::acquire(&TAKEN, 1).expect("free place");
        assert!(Slot::acquire(&TAKEN, 1).is_none());
        assert_eq!(TAKEN.load(Ordering::Relaxed), 1, "a refusal takes no place");
        drop(first);
        assert!(Slot::acquire(&TAKEN, 1).is_some());
    }
}
