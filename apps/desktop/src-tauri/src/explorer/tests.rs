use super::*;
use windows::core::Interface;

fn item(name: &str, size: u64) -> FileEntry {
    FileEntry {
        name: name.to_string(),
        size,
        directory: false,
        modified: Some(1_730_000_000),
    }
}

#[test]
fn shell_drop_roundtrips_multiple_unicode_paths_without_accessing_the_clipboard() {
    let _ole = Apartment::open().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let files = [item("дом 1.txt", 1), item("2.zip", 1)];
    for file in &files {
        std::fs::write(dir.path().join(&file.name), b"a").unwrap();
    }
    let payload = Payload::prepare(&Folder::Local(dir.path().to_owned()), &files).unwrap();
    let data = Object::build(payload, Rc::default()).unwrap();
    unsafe {
        let handler: IDataObjectAsyncCapability = data.cast().unwrap();
        handler.SetAsyncMode(true).unwrap();
        assert!(!handler.GetAsyncMode().unwrap().as_bool());
        handler.StartOperation(None).unwrap();
        assert!(!handler.InOperation().unwrap().as_bool());
        // A drop target omitting EndOperation must not retain this tab.
        let mut medium = data
            .GetData(&format(CF_HDROP.0, TYMED_HGLOBAL, -1))
            .unwrap();
        let paths = paths_from_drop(HDROP(medium.u.hGlobal.0)).unwrap();
        ReleaseStgMedium(&mut medium);
        assert_eq!(
            paths,
            [dir.path().join("дом 1.txt"), dir.path().join("2.zip")]
        );
    }
}

#[test]
fn explorer_descriptors_and_seek_do_not_connect_until_first_read() {
    let _ole = Apartment::open().unwrap();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .unwrap();
    let first = item("тест 🐈.bin", (5 << 32) + 1234);
    let second = item("two.txt", 0);
    let files = [&first, &second]
        .into_iter()
        .map(|item| Remote {
            session: Weak::new(),
            handle: runtime.handle().clone(),
            path: format!("/src/{}", item.name),
            item: item.clone(),
            monitor: None,
        })
        .collect();
    let data = Object::build(Payload::Files(files), Rc::default()).unwrap();
    unsafe {
        let descriptor_id = RegisterClipboardFormatW(CFSTR_FILEDESCRIPTORW) as u16;
        let contents = RegisterClipboardFormatW(CFSTR_FILECONTENTS) as u16;
        let list = format(descriptor_id, TYMED_HGLOBAL, -1);
        assert_eq!(data.QueryGetData(&list), S_OK);
        assert_eq!(
            data.QueryGetData(&format(CF_HDROP.0, TYMED_HGLOBAL, -1)),
            DV_E_FORMATETC
        );
        assert_eq!(
            data.QueryGetData(&format(contents, TYMED_HGLOBAL, 0)),
            DV_E_TYMED
        );
        assert_eq!(
            data.QueryGetData(&format(contents, TYMED_ISTREAM, 2)),
            DV_E_LINDEX
        );
        let mut medium = data.GetData(&list).unwrap();
        let data_ptr = GlobalLock(medium.u.hGlobal).cast::<u8>();
        assert_eq!(data_ptr.cast::<u32>().read_unaligned(), 2);
        let head = data_ptr.add(4).cast::<FILEDESCRIPTORW>().read_unaligned();
        let high = head.nFileSizeHigh;
        let low = head.nFileSizeLow;
        assert_eq!((high, low), (5, 1234));
        let name = head.cFileName;
        assert_eq!(
            String::from_utf16(&name[..name.iter().position(|v| *v == 0).unwrap()]).unwrap(),
            first.name
        );
        let _ = GlobalUnlock(medium.u.hGlobal);
        ReleaseStgMedium(&mut medium);
        let mut medium = data.GetData(&format(contents, TYMED_ISTREAM, 0)).unwrap();
        let input = medium.u.pstm.as_ref().unwrap();
        let mut stat = STATSTG::default();
        input.Stat(&mut stat, STATFLAG_NONAME).unwrap();
        assert_eq!(stat.cbSize, first.size);
        let mut pos = 0;
        input.Seek(-12, STREAM_SEEK_END, Some(&mut pos)).unwrap();
        assert_eq!(pos, first.size - 12);
        assert!(input.Seek(-1, STREAM_SEEK_SET, None).is_err());
        let clone = input.Clone().unwrap();
        clone.Seek(0, STREAM_SEEK_CUR, Some(&mut pos)).unwrap();
        assert_eq!(pos, first.size - 12);
        let mut bytes = [0u8; 10];
        let mut read = 1;
        assert_eq!(
            input.Read(bytes.as_mut_ptr().cast(), 10, Some(&mut read)),
            STG_E_REVERTED
        );
        assert_eq!(read, 0);
        ReleaseStgMedium(&mut medium);
        let async_data: IDataObjectAsyncCapability = data.cast().unwrap();
        assert!(async_data.GetAsyncMode().unwrap().as_bool());
        async_data.StartOperation(None).unwrap();
        assert!(async_data.InOperation().unwrap().as_bool());
        async_data
            .EndOperation(S_OK, None, DROPEFFECT_COPY.0)
            .unwrap();
        assert!(!async_data.InOperation().unwrap().as_bool());
    }
}

#[test]
fn release_drops_and_escape_cancels() {
    let source: IDropSource = Drag(None).into();
    unsafe {
        assert_eq!(source.QueryContinueDrag(false, MK_LBUTTON), S_OK);
        assert_eq!(
            source.QueryContinueDrag(true, MK_LBUTTON),
            DRAGDROP_S_CANCEL
        );
        assert_eq!(
            source.QueryContinueDrag(false, MODIFIERKEYS_FLAGS(0)),
            DRAGDROP_S_DROP
        );
    }
}

#[test]
fn terminal_text_reads_only_the_utf16_payload_without_touching_the_system_clipboard() {
    let source = "echo 'тест 🐈'\r\n";
    let units: Vec<_> = source.encode_utf16().chain([0, 0x61, 0x62, 0]).collect();
    let mut medium = global(units.len() * 2, |p| unsafe {
        p.cast::<u16>()
            .copy_from_nonoverlapping(units.as_ptr(), units.len());
    })
    .unwrap();
    unsafe {
        assert_eq!(unicode_text(medium.u.hGlobal).unwrap(), source);
        ReleaseStgMedium(&mut medium);
    }
    let mut invalid = global(8, |p| unsafe { p.write_bytes(1, 8) }).unwrap();
    unsafe {
        assert!(unicode_text(invalid.u.hGlobal).is_err());
        ReleaseStgMedium(&mut invalid);
    }
}

#[test]
fn delayed_rendering_keeps_our_copy_until_clipboard_ownership_or_session_changes() {
    let owner = Arc::new(());
    let saved = ClipboardMark::Copy {
        window: 12,
        serving: Arc::downgrade(&owner),
    };
    assert!(saved.matches(8, Some(12)));
    assert!(saved.matches(9, Some(12)));
    assert!(!saved.matches(9, Some(13)));
    assert!(!saved.matches(9, None));
    drop(owner);
    assert!(!saved.matches(9, Some(12)));
    let cut = ClipboardMark::Cut(8);
    assert!(cut.matches(8, Some(12)));
    assert!(!cut.matches(9, Some(12)));
}

// Invoke the same Shell drop target as Explorer, without touching the
// user's clipboard, cursor, or any of their files.
#[test]
#[ignore = "requires an interactive Windows Shell"]
fn windows_folder_accepts_local_drop_without_an_async_completion() {
    let ole = Apartment::open().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let incoming = dir.path().join("incoming");
    std::fs::create_dir(&incoming).unwrap();
    let files = [item("index.bundle.js", 310), item("отчёт 1.txt", 512)];
    for file in &files {
        std::fs::write(dir.path().join(&file.name), vec![b'x'; file.size as usize]).unwrap();
    }
    let payload = Payload::prepare(&Folder::Local(dir.path().to_owned()), &files).unwrap();
    let activity = Rc::new(Activity::default());
    let data = Object::build(payload, activity.clone()).unwrap();
    let path = windows::core::HSTRING::from(incoming.as_os_str());
    let mut effect = DROPEFFECT_COPY;
    let start = std::time::Instant::now();
    unsafe {
        let folder: IShellItem = SHCreateItemFromParsingName(&path, None).unwrap();
        let receiver: IDropTarget = folder.BindToHandler(None, &BHID_SFUIObject).unwrap();
        let position = POINTL { x: 0, y: 0 };
        receiver
            .DragEnter(&data, MK_LBUTTON, position, &mut effect)
            .unwrap();
        assert_eq!(effect.0 & DROPEFFECT_COPY.0, DROPEFFECT_COPY.0);
        receiver
            .Drop(&data, MODIFIERKEYS_FLAGS(0), position, &mut effect)
            .unwrap();
    }
    assert!(!activity.active.get());
    while files.iter().any(|e| !incoming.join(&e.name).is_file()) && start.elapsed().as_secs() < 10
    {
        ole.pump(15);
    }
    for file in &files {
        let source = std::fs::read(dir.path().join(&file.name)).unwrap();
        assert_eq!(std::fs::read(incoming.join(&file.name)).unwrap(), source);
    }
    assert!(start.elapsed().as_secs() < 10);
    eprintln!("Windows Shell accepted both files in {:?}", start.elapsed());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires Windows Shell and a disposable Docker OpenSSH server"]
async fn windows_folder_accepts_sftp_stream_with_progress_and_cancel() {
    use tauri::ipc::{Channel, InvokeResponseBody};
    let (_server, session) = crate::session::fixture::disposable_sftp().await;
    let ssh = session.connection.as_ref().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let incoming = dir.path().join("incoming");
    std::fs::create_dir(&incoming).unwrap();
    let sample = dir.path().join("test.dat");
    let bytes: Vec<u8> = (0..1_302_610).map(|p| (p % 227) as u8).collect();
    std::fs::write(&sample, &bytes).unwrap();
    ssh.upload(sample.to_str().unwrap(), "/home/tester/test.dat")
        .await
        .unwrap();
    let selected = ssh
        .list(".")
        .await
        .unwrap()
        .into_iter()
        .find(|f| f.name == "test.dat")
        .unwrap();
    let folder = Folder::Remote(session.clone(), "/home/tester".into());
    let (tx, rx) = mpsc::channel();
    let progress = Channel::new(move |payload| {
        if let InvokeResponseBody::Json(body) = payload {
            let value: serde_json::Value = serde_json::from_str(&body).unwrap();
            tx.send(value["done"].as_u64().unwrap()).unwrap();
        }
        Ok(())
    });
    let worker = session.clone();
    tokio::task::spawn_blocking(move || {
        let ole = Apartment::open().unwrap();
        let activity = Rc::new(Activity::default());
        let files = [selected];
        let monitor = Monitor::new(&worker, "windows".into(), progress, &files);
        let mut payload = Payload::prepare(&folder, &files).unwrap();
        payload.track(&monitor);
        let data = Object::build(payload, activity.clone()).unwrap();
        let path = windows::core::HSTRING::from(incoming.as_os_str());
        let start = Instant::now();
        unsafe {
            let destination: IShellItem = SHCreateItemFromParsingName(&path, None).unwrap();
            let target: IDropTarget = destination.BindToHandler(None, &BHID_SFUIObject).unwrap();
            let pos = POINTL { x: 0, y: 0 };
            let mut effect = DROPEFFECT_COPY;
            target
                .DragEnter(&data, MK_LBUTTON, pos, &mut effect)
                .unwrap();
            assert_eq!(effect.0 & DROPEFFECT_COPY.0, DROPEFFECT_COPY.0);
            target
                .Drop(&data, MODIFIERKEYS_FLAGS(0), pos, &mut effect)
                .unwrap();
        }
        while (!monitor.complete() || activity.active.get()) && start.elapsed().as_secs() < 15 {
            ole.pump(15);
        }
        assert!(monitor.complete());
        assert_eq!(std::fs::read(incoming.join("test.dat")).unwrap(), bytes);
        let ticks = rx.try_iter().collect::<Vec<_>>();
        assert_eq!(ticks.first(), Some(&0));
        assert_eq!(ticks.last(), Some(&(bytes.len() as u64)));
        assert!(ticks.windows(2).all(|p| p[0] <= p[1]));
        eprintln!(
            "Windows Shell read {} bytes in {:?}, {} updates",
            bytes.len(),
            start.elapsed(),
            ticks.len()
        );
        // A second consumer reads the same stream and cancels after one block.
        unsafe {
            let contents = RegisterClipboardFormatW(CFSTR_FILECONTENTS) as u16;
            let mut medium = data.GetData(&format(contents, TYMED_ISTREAM, 0)).unwrap();
            let input = medium.u.pstm.as_ref().unwrap();
            let mut buffer = vec![0u8; 65536];
            let mut read = 0;
            assert_eq!(
                input.Read(buffer.as_mut_ptr().cast(), 65536, Some(&mut read)),
                S_OK
            );
            assert_eq!(read, 65536);
            worker.stop_transfer("windows".into()).unwrap();
            worker.stop_transfer("other".into()).unwrap();
            assert_eq!(
                input.Read(buffer.as_mut_ptr().cast(), 65536, Some(&mut read)),
                STG_E_REVERTED
            );
            assert_eq!(read, 0);
            ReleaseStgMedium(&mut medium);
        }
    })
    .await
    .unwrap();
    ssh.disconnect().await;
}
