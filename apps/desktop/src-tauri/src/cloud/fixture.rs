//! In-process vault for the desktop tests. No account or network outside
//! loopback is involved. Exercise the real HTTP client and encrypted payload.
use super::*;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::time::Duration;

fn serve(listener: TcpListener) {
    let mut vault = serde_json::json!({"version":0,"ciphertext":""});
    for method in ["GET", "PUT", "GET"] {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(8)))
            .unwrap();
        let mut reader = BufReader::new(&stream);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line.trim(), format!("{method} /api/v1/vault HTTP/1.1"));
        let mut length = 0;
        let mut authenticated = false;
        loop {
            line.clear();
            assert!(reader.read_line(&mut line).unwrap() > 0);
            let line = line.trim().to_ascii_lowercase();
            if line.is_empty() {
                break;
            }
            if let Some(size) = line.strip_prefix("content-length: ") {
                length = size.parse::<usize>().unwrap();
            }
            if line == "authorization: bearer fixture-session" {
                authenticated = true;
            }
        }
        assert!(authenticated);
        if method == "PUT" {
            assert!(length > 0 && length < api::MAX_CIPHERTEXT + 1024);
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            let update: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(update.as_object().unwrap().len(), 2);
            assert_eq!(update["expectedVersion"], 0);
            let text = update["ciphertext"].as_str().unwrap();
            assert!(!text.is_empty() && !text.contains("PRIVATE KEY") && !text.contains("Svatix"));
            vault = serde_json::json!({"version":1,"ciphertext":text});
        }
        let response = vault.to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",response.len(),response).unwrap();
    }
}

pub(crate) fn round_trip(first: &Store, second: &Store, conflict: bool) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let api = Api::loopback_fixture(listener.local_addr().unwrap());
    let server = std::thread::spawn(move || serve(listener));
    let login = Login {
        email: "fixture@example.invalid".into(),
        token: Zeroizing::new("fixture-session".into()),
        account_id: "fixture-owner".into(),
        refresh: Zeroizing::default(),
        expires_at: u64::MAX,
        site: String::new(),
    };
    let new_config = || SyncConfig {
        key: Zeroizing::new([47; 32]),
        version: 0,
        digest: String::new(),
        paused: false,
        last_sync: 0,
    };
    let mut source = new_config();
    assert!(!Runtime::default()
        .synchronize(first, &api, &login, &mut source, None, None)
        .unwrap());
    assert_eq!(source.version, 1);
    let mut target = new_config();
    let mut runtime = Runtime::default();
    let downloaded = runtime
        .synchronize(second, &api, &login, &mut target, None, None)
        .unwrap();
    server.join().unwrap();
    if conflict {
        assert!(!downloaded);
        let info = runtime.conflict.unwrap();
        assert_eq!((info.local_count, info.remote_count), (1, 1));
    } else {
        assert!(downloaded);
        assert_eq!(target.version, source.version);
        assert_eq!(target.digest, source.digest);
        assert!(first.export_snapshot().unwrap() == second.export_snapshot().unwrap());
    }
}

#[test]
fn vault_with_keys_but_no_hosts_is_not_empty() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let first = Store::open(a.path()).unwrap();
    let second = Store::open(b.path()).unwrap();
    first.add_key("Svatix", None).unwrap();
    round_trip(&first, &second, false);
    assert_eq!(
        first.keys().unwrap()[0].fingerprint,
        second.keys().unwrap()[0].fingerprint
    );
    let c = tempfile::tempdir().unwrap();
    let third = Store::open(c.path()).unwrap();
    third.add_key("Local", None).unwrap();
    round_trip(&first, &third, true);
    assert_eq!(third.keys().unwrap()[0].name, "Local");
}
