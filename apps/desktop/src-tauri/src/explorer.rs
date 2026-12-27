//! Windows Explorer integration. Remote items are virtual files, not paths
//! on a network drive. The shell asks for one IStream per selected file.
mod monitor;
mod stream;
pub(crate) use monitor::Monitor;
use std::time::Instant;
#[cfg(test)]
mod tests;
use crate::{
    files::{display_path, remote_file, safe_join},
    operations::{error, Folder},
    session::Session,
};
use std::{
    cell::Cell,
    mem::{size_of, ManuallyDrop},
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::PathBuf,
    ptr,
    rc::Rc,
    sync::{mpsc, Arc, Weak},
};
use termium_ssh::FileEntry;
use windows::{
    core::{implement, AgileReference, Ref, Result, BOOL, HRESULT},
    Win32::{
        Foundation::*,
        System::{
            Com::*,
            DataExchange::*,
            Memory::*,
            Ole::*,
            SystemServices::{MK_LBUTTON, MODIFIERKEYS_FLAGS},
        },
        UI::{
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON},
            Shell::*,
            WindowsAndMessaging::*,
        },
    },
};
type Cmd<T> = std::result::Result<T, String>;

#[derive(Clone)]
struct Remote {
    session: Weak<Session>,
    handle: tokio::runtime::Handle,
    path: String,
    item: FileEntry,
    monitor: Option<(Arc<Monitor>, usize)>,
}

enum Payload {
    Local(Vec<u16>),
    Files(Vec<Remote>),
}

impl Payload {
    fn track(&mut self, monitor: &Arc<Monitor>) {
        if let Self::Files(files) = self {
            for (index, file) in files.iter_mut().enumerate() {
                file.monitor = Some((monitor.clone(), index));
            }
        }
    }

    fn prepare(folder: &Folder, items: &[FileEntry]) -> Cmd<Self> {
        if items.is_empty() || items.iter().any(|e| e.directory) {
            return Err("Для копирования выберите файлы".into());
        }
        Ok(match folder {
            Folder::Local(dir) => {
                let mut names = Vec::new();
                for item in items {
                    let path = safe_join(dir, &item.name)?;
                    if !path.symlink_metadata().map_err(error)?.is_file() {
                        return Err("Выберите обычные файлы".into());
                    }
                    let value = display_path(&path)?;
                    names.extend(std::ffi::OsStr::new(&value).encode_wide().chain([0]));
                }
                names.push(0);
                Self::Local(names)
            }
            Folder::Remote(session, dir) => {
                let mut files = Vec::with_capacity(items.len());
                let mut names = std::collections::HashSet::new();
                for item in items {
                    safe_join(std::path::Path::new(""), &item.name)?;
                    if item.name.encode_utf16().count() > 255
                        || !names.insert(item.name.to_lowercase())
                    {
                        return Err("Проводник не поддерживает длинные или совпадающие имена. Переименуйте файлы.".into());
                    }
                    files.push(Remote {
                        session: Arc::downgrade(session),
                        handle: tokio::runtime::Handle::current(),
                        path: remote_file(dir, &item.name)?,
                        item: item.clone(),
                        monitor: None,
                    });
                }
                Self::Files(files)
            }
        })
    }
}

// Allocate moveable shell-owned storage. On success the target releases it
// via ReleaseStgMedium. Callers fill only the exact, pre-sized region.
fn global(bytes: usize, fill: impl FnOnce(*mut u8)) -> Result<STGMEDIUM> {
    unsafe {
        let handle = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, bytes)?;
        let data = GlobalLock(handle);
        if data.is_null() {
            let _ = GlobalFree(Some(handle));
            return Err(E_OUTOFMEMORY.into());
        }
        fill(data.cast());
        let _ = GlobalUnlock(handle);
        Ok(STGMEDIUM {
            tymed: TYMED_HGLOBAL.0 as u32,
            u: STGMEDIUM_0 { hGlobal: handle },
            ..Default::default()
        })
    }
}

fn descriptor(item: &FileEntry) -> FILEDESCRIPTORW {
    let mut name = [0u16; 260];
    for (out, ch) in name.iter_mut().zip(item.name.encode_utf16()) {
        *out = ch;
    }
    let time = item
        .modified
        .and_then(|v| v.checked_add(11_644_473_600)?.checked_mul(10_000_000));
    let mut flags = FD_UNICODE.0 | FD_FILESIZE.0 | FD_ATTRIBUTES.0 | FD_PROGRESSUI.0;
    if time.is_some() {
        flags |= FD_WRITESTIME.0;
    }
    let time = time.unwrap_or(0);
    FILEDESCRIPTORW {
        dwFlags: flags as u32,
        dwFileAttributes: windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_NORMAL.0,
        nFileSizeLow: item.size as u32,
        nFileSizeHigh: (item.size >> 32) as u32,
        ftLastWriteTime: FILETIME {
            dwLowDateTime: time as u32,
            dwHighDateTime: (time >> 32) as u32,
        },
        cFileName: name,
        ..Default::default()
    }
}

fn format(id: u16, medium: TYMED, index: i32) -> FORMATETC {
    FORMATETC {
        cfFormat: id,
        dwAspect: DVASPECT_CONTENT.0,
        lindex: index,
        tymed: medium.0 as u32,
        ..Default::default()
    }
}

#[derive(Default)]
struct Activity {
    active: Cell<bool>,
    result: Cell<Option<HRESULT>>,
}

#[implement(IDataObject, IDataObjectAsyncCapability, Agile = false)]
struct Object {
    payload: Payload,
    descriptor: u16,
    contents: u16,
    effect: u16,
    asynchronous: Cell<bool>,
    activity: Rc<Activity>,
}

impl Object {
    fn build(payload: Payload, activity: Rc<Activity>) -> Result<IDataObject> {
        let register = |s: windows::core::PCWSTR| {
            let code = unsafe { RegisterClipboardFormatW(s) } as u16;
            if code == 0 {
                Err(windows::core::Error::from_thread())
            } else {
                Ok(code)
            }
        };
        let asynchronous = Cell::new(matches!(payload, Payload::Files(_)));
        Ok(Self {
            payload,
            descriptor: register(CFSTR_FILEDESCRIPTORW)?,
            contents: register(CFSTR_FILECONTENTS)?,
            effect: register(CFSTR_PREFERREDDROPEFFECT)?,
            asynchronous,
            activity,
        }
        .into())
    }
    fn formats(&self) -> Vec<FORMATETC> {
        let mut formats = match self.payload {
            Payload::Files(_) => vec![
                format(self.descriptor, TYMED_HGLOBAL, -1),
                format(self.contents, TYMED_ISTREAM, 0),
            ],
            Payload::Local(_) => vec![format(CF_HDROP.0, TYMED_HGLOBAL, -1)],
        };
        formats.push(format(self.effect, TYMED_HGLOBAL, -1));
        formats
    }
    fn query(&self, f: &FORMATETC) -> HRESULT {
        if f.dwAspect & DVASPECT_CONTENT.0 == 0 {
            return DV_E_DVASPECT;
        }
        let Some(expected) = self
            .formats()
            .into_iter()
            .find(|x| x.cfFormat == f.cfFormat)
        else {
            return DV_E_FORMATETC;
        };
        if expected.tymed & f.tymed == 0 {
            return DV_E_TYMED;
        }
        if f.cfFormat == self.contents {
            if let Payload::Files(files) = &self.payload {
                if f.lindex < -1 || f.lindex as i64 >= files.len() as i64 {
                    return DV_E_LINDEX;
                }
            }
        }
        S_OK
    }
}

impl IDataObject_Impl for Object_Impl {
    fn GetData(&self, request: *const FORMATETC) -> Result<STGMEDIUM> {
        // FORMATETC is owned by the caller and valid for this COM call.
        let f = unsafe { request.as_ref() }.ok_or(E_POINTER)?;
        self.query(f).ok()?;
        if f.cfFormat == self.effect {
            return global(size_of::<u32>(), |p| unsafe {
                p.cast::<u32>().write_unaligned(DROPEFFECT_COPY.0)
            });
        }
        match &self.payload {
            Payload::Files(files) if f.cfFormat == self.descriptor => {
                // FILEGROUPDESCRIPTORW is a DWORD followed by packed records.
                global(4 + files.len() * size_of::<FILEDESCRIPTORW>(), |p| unsafe {
                    p.cast::<u32>().write_unaligned(files.len() as u32);
                    let records = p.add(4).cast::<FILEDESCRIPTORW>();
                    for (n, item) in files.iter().enumerate() {
                        records.add(n).write_unaligned(descriptor(&item.item));
                    }
                })
            }
            Payload::Files(files) => {
                let file = files.get(f.lindex.max(0) as usize).ok_or(DV_E_LINDEX)?;
                let input = stream::Stream::open(file.clone(), 0);
                Ok(STGMEDIUM {
                    tymed: TYMED_ISTREAM.0 as u32,
                    u: STGMEDIUM_0 {
                        pstm: ManuallyDrop::new(Some(input)),
                    },
                    ..Default::default()
                })
            }
            Payload::Local(names) => {
                let header = size_of::<DROPFILES>();
                global(header + size_of_val(names.as_slice()), |p| unsafe {
                    p.cast::<DROPFILES>().write_unaligned(DROPFILES {
                        pFiles: header as u32,
                        fWide: true.into(),
                        ..Default::default()
                    });
                    ptr::copy_nonoverlapping(names.as_ptr(), p.add(header).cast(), names.len());
                })
            }
        }
    }
    fn QueryGetData(&self, request: *const FORMATETC) -> HRESULT {
        unsafe { request.as_ref() }.map_or(E_POINTER, |f| self.query(f))
    }
    fn EnumFormatEtc(&self, direction: u32) -> Result<IEnumFORMATETC> {
        if direction != DATADIR_GET.0 as u32 {
            return Err(E_NOTIMPL.into());
        }
        unsafe { SHCreateStdEnumFmtEtc(&self.formats()) }
    }
    fn GetDataHere(&self, _: *const FORMATETC, _: *mut STGMEDIUM) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn GetCanonicalFormatEtc(&self, _: *const FORMATETC, out: *mut FORMATETC) -> HRESULT {
        if out.is_null() {
            return E_POINTER;
        }
        unsafe { out.write(FORMATETC::default()) };
        DATA_S_SAMEFORMATETC
    }
    fn SetData(&self, _: *const FORMATETC, _: *const STGMEDIUM, _: BOOL) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn DAdvise(&self, _: *const FORMATETC, _: u32, _: Ref<IAdviseSink>) -> Result<u32> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }
    fn DUnadvise(&self, _: u32) -> Result<()> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }
    fn EnumDAdvise(&self) -> Result<IEnumSTATDATA> {
        Err(OLE_E_ADVISENOTSUPPORTED.into())
    }
}
impl IDataObjectAsyncCapability_Impl for Object_Impl {
    fn SetAsyncMode(&self, flag: BOOL) -> Result<()> {
        self.asynchronous
            .set(flag.as_bool() && matches!(self.payload, Payload::Files(_)));
        Ok(())
    }
    fn GetAsyncMode(&self) -> Result<BOOL> {
        Ok(self.asynchronous.get().into())
    }
    fn StartOperation(&self, _: Ref<IBindCtx>) -> Result<()> {
        self.activity.result.set(None);
        self.activity.active.set(self.asynchronous.get());
        Ok(())
    }
    fn InOperation(&self) -> Result<BOOL> {
        Ok(self.activity.active.get().into())
    }
    fn EndOperation(&self, status: HRESULT, _: Ref<IBindCtx>, _: u32) -> Result<()> {
        self.activity.result.set(Some(status));
        self.activity.active.set(false);
        Ok(())
    }
}

#[implement(IDropSource)]
struct Drag(Option<Arc<Monitor>>);
impl IDropSource_Impl for Drag_Impl {
    fn QueryContinueDrag(&self, escape: BOOL, keys: MODIFIERKEYS_FLAGS) -> HRESULT {
        if escape.as_bool() || self.0.as_ref().is_some_and(|m| m.cancelled()) {
            DRAGDROP_S_CANCEL
        } else if keys.0 & MK_LBUTTON.0 == 0
            || (self.0.is_some() && unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) } >= 0)
        {
            DRAGDROP_S_DROP
        } else {
            S_OK
        }
    }
    fn GiveFeedback(&self, _: DROPEFFECT) -> HRESULT {
        DRAGDROP_S_USEDEFAULTCURSORS
    }
}

// Run the drag loop on the window thread which owns the mouse. Keep the
// stream provider in its own STA so network reads cannot block WebView2.
fn drag(object: IDataObject, monitor: Arc<Monitor>) -> Cmd<bool> {
    if monitor.cancelled() || unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) } >= 0 {
        return Ok(false);
    }
    let source: IDropSource = Drag(Some(monitor)).into();
    let mut effect = DROPEFFECT_NONE;
    let status = unsafe { DoDragDrop(&object, &source, DROPEFFECT_COPY, &mut effect) };
    status.ok().map_err(error)?;
    Ok(status == DRAGDROP_S_DROP && effect.0 & DROPEFFECT_COPY.0 != 0)
}

struct Apartment;
impl Apartment {
    fn open() -> Cmd<Self> {
        unsafe { OleInitialize(None) }.map_err(error)?;
        Ok(Self)
    }
    fn pump(&self, ms: u32) {
        unsafe {
            MsgWaitForMultipleObjectsEx(None, ms, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
            let mut msg = MSG::default();
            while PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { OleUninitialize() }
    }
}

pub async fn start_drag(
    app: tauri::AppHandle,
    folder: &Folder,
    items: &[FileEntry],
    monitor: Arc<Monitor>,
) -> Cmd<bool> {
    let mut payload = Payload::prepare(folder, items)?;
    payload.track(&monitor);
    let (result, mut wait) = tokio::sync::oneshot::channel();
    if matches!(payload, Payload::Local(_)) {
        // CF_HDROP transfers a list of paths. Explorer owns the actual copy
        // and can retain the data object. No cross-apartment proxy or async
        // stream completion notification is needed here.
        let guard = monitor.clone();
        app.run_on_main_thread(move || {
            let _ = result.send((|| {
                let _ole = Apartment::open()?;
                let data = Object::build(payload, Rc::default()).map_err(error)?;
                drag(data, guard)
            })());
        })
        .map_err(error)?;
    } else {
        let guard = monitor.clone();
        std::thread::Builder::new()
            .name("file-drag".into())
            .spawn(move || {
                let run = || -> Cmd<bool> {
                    let ole = Apartment::open()?;
                    let activity = Rc::new(Activity::default());
                    let data = Object::build(payload, activity.clone()).map_err(error)?;
                    let reference = AgileReference::new(&data).map_err(error)?;
                    let (send, recv) = mpsc::channel();
                    let source = guard.clone();
                    app.run_on_main_thread(move || {
                        let outcome = reference
                            .resolve()
                            .map_err(error)
                            .and_then(|object| drag(object, source));
                        let _ = send.send(outcome);
                    })
                    .map_err(error)?;
                    loop {
                        match recv.try_recv() {
                            Ok(Ok(false)) => return Ok(false),
                            Ok(value) => {
                                value?;
                                break;
                            }
                            Err(mpsc::TryRecvError::Disconnected) => {
                                return Err("Перетаскивание прервано".into())
                            }
                            Err(mpsc::TryRecvError::Empty) if guard.cancelled() => {
                                return Ok(false)
                            }
                            Err(mpsc::TryRecvError::Empty) => ole.pump(15),
                        }
                    }
                    let since = Instant::now();
                    while activity.active.get() {
                        if guard.cancelled() {
                            return Ok(false);
                        }
                        if guard.expired(since) {
                            if guard.complete() {
                                break;
                            }
                            return Err(
                                "Проводник перестал запрашивать данные. Повторите копирование."
                                    .into(),
                            );
                        }
                        ole.pump(40);
                    }
                    if let Some(status) = activity.result.get() {
                        status.ok().map_err(error)?;
                    }
                    Ok(!guard.cancelled())
                };
                let _ = result.send(run());
            })
            .map_err(error)?;
    }
    let mut released = None;
    loop {
        match tokio::time::timeout(std::time::Duration::from_millis(150), &mut wait).await {
            Ok(outcome) => return outcome.map_err(error)?,
            Err(_) if monitor.cancelled() => return Ok(false),
            Err(_) => {
                if unsafe { GetAsyncKeyState(VK_LBUTTON.0 as i32) } >= 0 {
                    let since = *released.get_or_insert_with(Instant::now);
                    if (matches!(folder, Folder::Local(_)) && since.elapsed().as_secs() >= 12)
                        || (!matches!(folder, Folder::Local(_))
                            && monitor.expired(since)
                            && since.elapsed().as_secs() >= 12)
                    {
                        monitor.stop();
                        return Err("Проводник не ответил. Проверьте папку назначения.".into());
                    }
                }
            }
        }
    }
}

// Rendering a delayed OLE format can advance the sequence number without
// changing the selection. Each copy owns a separate STA and clipboard HWND.
// An internal cut instead needs to expire on any outside clipboard change.
#[derive(Clone)]
pub enum ClipboardMark {
    Cut(u32),
    Copy { window: usize, serving: Weak<()> },
}

impl ClipboardMark {
    pub fn cut() -> Self {
        Self::Cut(unsafe { GetClipboardSequenceNumber() })
    }

    pub fn current(&self) -> bool {
        self.matches(
            unsafe { GetClipboardSequenceNumber() },
            unsafe { GetClipboardOwner() }.ok().map(|w| w.0 as usize),
        )
    }

    fn matches(&self, sequence: u32, owner: Option<usize>) -> bool {
        match self {
            Self::Cut(before) => *before == sequence,
            Self::Copy { window, serving } => Some(*window) == owner && serving.strong_count() > 0,
        }
    }
}
pub fn contains_files() -> bool {
    unsafe { IsClipboardFormatAvailable(CF_HDROP.0.into()) }.is_ok()
}

pub async fn copy(
    folder: &Folder,
    items: &[FileEntry],
    monitor: Arc<Monitor>,
) -> Cmd<ClipboardMark> {
    let mut payload = Payload::prepare(folder, items)?;
    payload.track(&monitor);
    let alive = match folder {
        Folder::Remote(session, _) => Some(Arc::downgrade(session)),
        _ => None,
    };
    let (result, wait) = tokio::sync::oneshot::channel();
    std::thread::Builder::new()
        .name("file-clipboard".into())
        .spawn(move || {
            let prepare = || {
                let ole = Apartment::open()?;
                let activity = Rc::new(Activity::default());
                let object = Object::build(payload, activity.clone()).map_err(error)?;
                unsafe { OleSetClipboard(&object) }.map_err(error)?;
                let owner = unsafe { GetClipboardOwner() }.map_err(error)?;
                Ok::<_, String>((ole, activity, object, owner))
            };
            let (ole, activity, _object, owner) = match prepare() {
                Ok(v) => v,
                Err(e) => {
                    let _ = result.send(Err(e));
                    return;
                }
            };
            let serving = Arc::new(());
            let _ = result.send(Ok(ClipboardMark::Copy {
                window: owner.0 as usize,
                serving: Arc::downgrade(&serving),
            }));
            // Only serve the selection while we own the clipboard. A clipboard
            // reference must not keep an SSH session open after its tab closes.
            while unsafe { GetClipboardOwner() }.ok() == Some(owner) {
                if alive.as_ref().is_some_and(|s| s.strong_count() == 0) {
                    break;
                }
                ole.pump(200);
                if let Some(status) = activity.result.take() {
                    monitor.finish_clipboard(status.is_err(), true);
                } else {
                    monitor.finish_clipboard(false, false);
                }
                if alive.is_some() && monitor.cancelled() {
                    break;
                }
            }
            drop(serving);
            let since = Instant::now();
            while activity.active.get() && !monitor.cancelled() && !monitor.expired(since) {
                ole.pump(40);
            }
            monitor.finish_clipboard(
                activity.result.get().is_some_and(|status| status.is_err()),
                true,
            );
        })
        .map_err(error)?;
    wait.await.map_err(error)?
}

fn paths_from_drop(drop: HDROP) -> Cmd<Vec<PathBuf>> {
    let count = unsafe { DragQueryFileW(drop, u32::MAX, None) };
    if count == 0 {
        return Err("В буфере обмена нет файлов".into());
    }
    let mut paths = Vec::new();
    for index in 0..count {
        let len = unsafe { DragQueryFileW(drop, index, None) };
        if len == 0 || len > 32767 {
            return Err("Недопустимый путь из Проводника".into());
        }
        let mut wide = vec![0; len as usize + 1];
        if unsafe { DragQueryFileW(drop, index, Some(&mut wide)) } != len {
            return Err("Не удалось прочитать путь из Проводника".into());
        }
        paths.push(PathBuf::from(std::ffi::OsString::from_wide(
            &wide[..len as usize],
        )));
    }
    Ok(paths)
}

struct Clipboard;
impl Drop for Clipboard {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

fn open_clipboard() -> Cmd<Clipboard> {
    // A clipboard watcher can briefly own the lock right after a copy.
    for _ in 0..5 {
        if unsafe { OpenClipboard(None) }.is_ok() {
            return Ok(Clipboard);
        }
        std::thread::sleep(std::time::Duration::from_millis(8));
    }
    Err("Буфер обмена занят".into())
}

pub fn pasted_paths() -> Cmd<Vec<PathBuf>> {
    let _guard = open_clipboard()?;
    if !contains_files() {
        return Err("Скопируйте файлы в Проводнике или termium".into());
    }
    let data = unsafe { GetClipboardData(CF_HDROP.0.into()) }.map_err(error)?;
    paths_from_drop(HDROP(data.0))
}

pub fn pasted_text(window: usize) -> Cmd<String> {
    let _guard = open_clipboard()?;
    if window == 0 || unsafe { GetForegroundWindow() }.0 as usize != window {
        return Err("Выберите окно терминала".into());
    }
    let format = CF_UNICODETEXT.0.into();
    if unsafe { IsClipboardFormatAvailable(format) }.is_err() {
        return Ok(String::new());
    }
    let data = unsafe { GetClipboardData(format) }.map_err(error)?;
    // The clipboard owns the allocation until CloseClipboard.
    unsafe { unicode_text(HGLOBAL(data.0)) }
}

// The handle must be a live global allocation for the duration of this call.
unsafe fn unicode_text(handle: HGLOBAL) -> Cmd<String> {
    let bytes = unsafe { GlobalSize(handle) };
    if !(2..=32 * 1024 * 1024).contains(&bytes) {
        return Err("Недопустимый размер текста".into());
    }
    let ptr = unsafe { GlobalLock(handle) }.cast::<u16>();
    if ptr.is_null() {
        return Err("Не удалось прочитать текст".into());
    }
    // Do not read past the allocation if another application produced
    // malformed data, and ignore everything after the first terminator.
    let units = unsafe { std::slice::from_raw_parts(ptr, bytes / 2) };
    let text = units
        .iter()
        .position(|v| *v == 0)
        .ok_or_else(|| "Некорректный текст".to_string())
        .and_then(|end| String::from_utf16(&units[..end]).map_err(error));
    let _ = unsafe { GlobalUnlock(handle) };
    text
}
