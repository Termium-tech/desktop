use super::*;

fn successful(runtime: &mut Runtime, db: &Store, action: Request) -> Status {
    let result = runtime.run(db, action).unwrap();
    assert!(result.error.is_none(), "{:?}", result.error);
    result
}

#[test]
fn migration_never_reuses_foreign_sessions_or_sync_keys() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path()).unwrap();
    for (old, site, signed_in) in [
        ("https://api.termuim.tech/", api::SITE, false),
        ("https://api.other.test", "https://other.test", false),
        ("https://api.other.test", api::SITE, false),
        (api::MAIN, "https://other.test", false),
        ("", api::SITE, false),
        (api::MAIN, api::SITE, true),
    ] {
        let data = serde_json::json!({"server":old, "offline":true, "login":{
            "email":"demo@example.test", "accountId":"local-test", "site":site,
            "token":"mock", "refresh":"test", "expiresAt":1234
        }, "sync":{"key":vec![0u8;32], "version":3, "digest":"test", "last_sync":345, "paused":false}});
        db.put_private(PRIVATE, &serde_json::to_vec(&data).unwrap())
            .unwrap();
        let config = read_config(&db).unwrap();
        assert!(config.offline);
        assert_eq!(config.server, api::MAIN);
        assert_eq!(config.login.is_some(), signed_in);
        let stored: Config =
            serde_json::from_slice(&db.get_private(PRIVATE).unwrap().unwrap()).unwrap();
        assert_eq!(stored.server, api::MAIN);
        assert_eq!(stored.login.is_some(), signed_in);
        assert_eq!(stored.sync.is_some(), signed_in);
        assert!(stored.offline);
    }
}

#[test]
fn offline_does_not_send_requests() {
    let dir = tempfile::tempdir().unwrap();
    let db = Store::open(dir.path()).unwrap();
    let mut runtime = Runtime::default();
    successful(&mut runtime, &db, Request::Offline { value: true });
    let status = successful(&mut runtime, &db, Request::Status);
    assert_eq!(status.available, None);
    let status = runtime.run(&db, Request::Check).unwrap();
    assert!(status.error.unwrap().contains("автономный"));
    assert!(
        Runtime::default()
            .run(&db, Request::Status)
            .unwrap()
            .offline
    );
}

#[test]
fn no_account_password_or_verifier_can_be_sent_by_the_renderer() {
    for old in [
        r#"{"action":"configure","server":"https://other.test"}"#,
        r#"{"action":"login","register":false,"server":"https://other.test"}"#,
        r#"{"action":"delete","password":"irrelevant"}"#,
        r#"{"action":"setFactor","code":"123456","password":"test","enabled":true}"#,
        r#"{"action":"login","register":true,"email":"test@example.org","password":"fake"}"#,
    ] {
        assert!(serde_json::from_str::<Request>(old).is_err());
    }
}
