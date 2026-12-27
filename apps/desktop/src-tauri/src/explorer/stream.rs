//! A read-only, seekable COM stream. The SFTP handle is opened on the
//! first read, never on a drag hover, Stat or QueryGetData.
use super::Remote;
use std::{
    cell::{Cell, RefCell},
    ffi::c_void,
    ptr,
};
use termium_ssh::ExportStream;
use windows::{
    core::{implement, Ref, Result, HRESULT},
    Win32::{Foundation::*, System::Com::*},
};

#[implement(IStream, Agile = false)]
pub(super) struct Stream {
    source: Remote,
    offset: Cell<u64>,
    reader: RefCell<Option<ExportStream>>,
}

impl Stream {
    pub(super) fn open(source: Remote, position: u64) -> IStream {
        Self {
            source,
            offset: Cell::new(position),
            reader: RefCell::new(None),
        }
        .into()
    }
    fn read_chunk(&self, buffer: &mut [u8]) -> Result<usize> {
        let start = self.offset.get();
        if buffer.is_empty() || start >= self.source.item.size {
            return Ok(0);
        }
        let mut reader = self.reader.try_borrow_mut().map_err(|_| STG_E_READFAULT)?;
        let session = self.source.session.upgrade().ok_or(STG_E_REVERTED)?;
        let ssh = session.connection.as_ref().ok_or(STG_E_REVERTED)?;
        let tracking = self.source.monitor.as_ref();
        let cancelled = || tracking.is_some_and(|(m, _)| m.cancelled());
        if cancelled() {
            return Err(STG_E_REVERTED.into());
        }
        if reader.is_none() {
            if let Some((m, index)) = tracking {
                m.record(*index, &self.source.item.name, 0);
            }
        }
        let operation = async {
            let file = match &mut *reader {
                Some(open) => open,
                None => reader.insert(
                    ssh.open_export(&self.source.path, &self.source.item)
                        .await?,
                ),
            };
            file.read_at(start, buffer).await
        };
        let read = self.source.handle.block_on(async {
            let deadline = tokio::time::timeout(std::time::Duration::from_secs(60), operation);
            tokio::pin!(deadline);
            loop {
                match tokio::time::timeout(std::time::Duration::from_millis(150), &mut deadline)
                    .await
                {
                    Ok(result) => return result.map_err(|_| "Проводник не ответил".to_string())?,
                    Err(_) if cancelled() => return Err("Отменено".into()),
                    Err(_) => {}
                }
            }
        });
        let count = read.map_err(|_| STG_E_READFAULT)?;
        self.offset.set(start + count as u64);
        if let Some((m, index)) = tracking {
            m.record(*index, &self.source.item.name, self.offset.get());
        }
        Ok(count)
    }
}

fn output<T>(address: *mut T, value: T) {
    // All non-null output pointers are storage supplied by the COM caller.
    if !address.is_null() {
        unsafe { address.write(value) }
    }
}

impl ISequentialStream_Impl for Stream_Impl {
    fn Read(&self, pv: *mut c_void, cb: u32, read: *mut u32) -> HRESULT {
        output(read, 0);
        if cb == 0 {
            return S_OK;
        }
        if pv.is_null() {
            return E_POINTER;
        }
        // COM supplies cb writable bytes. Avoid exposing uninitialised
        // caller memory to AsyncRead. Bound our scratch space independently.
        let mut buf = vec![0; (cb as usize).min(128 * 1024)];
        let mut done = 0usize;
        while done < cb as usize {
            let length = buf.len().min(cb as usize - done);
            let n = match self.read_chunk(&mut buf[..length]) {
                Ok(0) => return S_FALSE,
                Ok(n) => n,
                Err(err) => return err.code(),
            };
            unsafe {
                ptr::copy_nonoverlapping(buf.as_ptr(), pv.cast::<u8>().add(done), n);
            }
            done += n;
            output(read, done as u32);
        }
        S_OK
    }
    fn Write(&self, _: *const c_void, _: u32, written: *mut u32) -> HRESULT {
        output(written, 0);
        STG_E_ACCESSDENIED
    }
}

impl IStream_Impl for Stream_Impl {
    fn Seek(&self, distance: i64, origin: STREAM_SEEK, position: *mut u64) -> Result<()> {
        let base = match origin {
            STREAM_SEEK_SET => 0,
            STREAM_SEEK_CUR => self.offset.get(),
            STREAM_SEEK_END => self.source.item.size,
            _ => return Err(STG_E_INVALIDFUNCTION.into()),
        };
        let next = base
            .checked_add_signed(distance)
            .ok_or(STG_E_INVALIDFUNCTION)?;
        self.offset.set(next);
        output(position, next);
        Ok(())
    }
    fn Stat(&self, stat: *mut STATSTG, _: &STATFLAG) -> Result<()> {
        if stat.is_null() {
            return Err(E_POINTER.into());
        }
        output(
            stat,
            STATSTG {
                cbSize: self.source.item.size,
                r#type: STGTY_STREAM.0 as u32,
                grfMode: STGM_READ,
                ..Default::default()
            },
        );
        Ok(())
    }
    fn Clone(&self) -> Result<IStream> {
        Ok(Stream::open(self.source.clone(), self.offset.get()))
    }
    fn CopyTo(
        &self,
        destination: Ref<IStream>,
        count: u64,
        read: *mut u64,
        written: *mut u64,
    ) -> Result<()> {
        output(read, 0);
        output(written, 0);
        let target = destination.as_ref().ok_or(E_POINTER)?;
        let mut total = 0;
        let mut buffer = vec![0; 128 * 1024];
        while total < count {
            let length = (count - total).min(buffer.len() as u64) as usize;
            let n = self.read_chunk(&mut buffer[..length])?;
            if n == 0 {
                break;
            }
            output(read, total + n as u64);
            let mut sent = 0;
            // The outgoing slice is initialised and lives through Write.
            unsafe { target.Write(buffer.as_ptr().cast(), n as u32, Some(&mut sent)) }.ok()?;
            total += u64::from(sent);
            output(written, total);
            if sent as usize != n {
                return Err(STG_E_WRITEFAULT.into());
            }
        }
        Ok(())
    }
    fn SetSize(&self, _: u64) -> Result<()> {
        Err(STG_E_ACCESSDENIED.into())
    }
    fn Commit(&self, _: &STGC) -> Result<()> {
        Ok(())
    }
    fn Revert(&self) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn LockRegion(&self, _: u64, _: u64, _: &LOCKTYPE) -> Result<()> {
        Err(STG_E_INVALIDFUNCTION.into())
    }
    fn UnlockRegion(&self, _: u64, _: u64, _: u32) -> Result<()> {
        Err(STG_E_INVALIDFUNCTION.into())
    }
}
