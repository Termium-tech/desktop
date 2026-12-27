//! The shell may read streams more than once or in a different order.
//! Track each file separately. Never let a missing EndOperation block a tab.
use super::{Arc, Session, Weak};
use crate::exchange::Progress;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::ipc::Channel;
use termium_ssh::FileEntry;

struct Meter {
    positions: Vec<u64>,
    done: u64,
    last: Instant,
    sent: Option<Instant>,
    running: bool,
}

impl Meter {
    fn new(count: usize) -> Self {
        Self {
            positions: vec![0; count],
            done: 0,
            last: Instant::now(),
            sent: None,
            running: false,
        }
    }

    fn record(&mut self, index: usize, offset: u64, size: u64) -> bool {
        let previous = self.positions[index];
        self.done = self.done.saturating_add(offset.saturating_sub(previous));
        self.positions[index] = offset.max(previous);
        self.last = Instant::now();
        self.running = true;
        if self.done == size
            || self
                .sent
                .is_none_or(|t| t.elapsed() >= Duration::from_millis(90))
        {
            self.sent = Some(self.last);
            return true;
        }
        false
    }

    fn expired(&self, size: u64, since: Instant) -> bool {
        let limit = if self.done >= size { 3 } else { 60 };
        self.last.max(since).elapsed() >= Duration::from_secs(limit)
    }
}

pub(crate) struct Monitor {
    owner: Weak<Session>,
    token: String,
    channel: Channel<Progress>,
    size: u64,
    meter: Mutex<Meter>,
    stopped: AtomicBool,
}

impl Monitor {
    pub(crate) fn new(
        owner: &Arc<Session>,
        token: String,
        channel: Channel<Progress>,
        items: &[FileEntry],
    ) -> Arc<Self> {
        Arc::new(Self {
            owner: Arc::downgrade(owner),
            token,
            channel,
            size: items.iter().fold(0u64, |sum, e| sum.saturating_add(e.size)),
            meter: Mutex::new(Meter::new(items.len())),
            stopped: AtomicBool::new(false),
        })
    }

    pub(super) fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
    }

    pub(super) fn cancelled(&self) -> bool {
        if self.stopped.load(Ordering::Acquire) {
            return true;
        }
        let cancel = self
            .owner
            .upgrade()
            .is_none_or(|session| session.transfer_stopped(&self.token));
        if cancel {
            self.stop();
        }
        cancel
    }

    pub(super) fn record(&self, index: usize, name: &str, position: u64) {
        if let Ok(mut meter) = self.meter.lock() {
            if meter.record(index, position, self.size) {
                let _ = self.channel.send(Progress::shell(
                    "explorer",
                    name.into(),
                    index,
                    meter.positions.len(),
                    meter.done,
                    self.size,
                ));
            }
        }
    }

    pub(super) fn expired(&self, since: Instant) -> bool {
        self.meter
            .lock()
            .map_or(true, |m| m.expired(self.size, since))
    }

    pub(super) fn complete(&self) -> bool {
        self.meter.lock().is_ok_and(|m| m.done >= self.size)
    }

    pub(super) fn finish_clipboard(&self, failed: bool, force: bool) {
        if let Ok(mut meter) = self.meter.lock() {
            if !meter.running || !(force || meter.expired(self.size, meter.last)) {
                return;
            }
            let phase = if self.cancelled() {
                "cancelled"
            } else if failed || meter.done < self.size {
                "failed"
            } else {
                "exported"
            };
            let count = meter.positions.len();
            let _ = self.channel.send(Progress::shell(
                phase,
                String::new(),
                0,
                count,
                meter.done,
                self.size,
            ));
            *meter = Meter::new(count);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rereads_dont_add_bytes_and_missing_end_is_bounded() {
        let mut m = Meter::new(2);
        let start = Instant::now() - Duration::from_secs(90);
        m.record(1, 24, 64);
        m.record(1, 9, 64);
        m.record(0, 20, 64);
        assert_eq!(m.done, 44);
        assert!(!m.expired(64, start));
        m.last -= Duration::from_secs(61);
        assert!(m.expired(64, start));
        m.record(0, 40, 64);
        assert_eq!(m.done, 64);
        m.last -= Duration::from_secs(4);
        assert!(m.expired(64, start));
        assert!(!m.expired(64, Instant::now()));
    }
}
