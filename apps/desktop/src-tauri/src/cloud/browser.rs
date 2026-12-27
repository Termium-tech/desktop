//! Browser handoff for a public native client (RFC 8252). Only an authorization
//! code returns over loopback. The verifier never leaves this process until the
//! TLS token exchange. No token or authentication URL is sent to the webview.
use super::api::{Api, Login};
use base64::prelude::{Engine as _, BASE64_URL_SAFE_NO_PAD as B64};
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

const START_FAILED: &str = "Не удалось открыть локальный порт для входа.";
const OPEN_FAILED: &str = "Не удалось открыть браузер по умолчанию.";
const CANCELLED: &str = "Вход отменён.";
const WAIT: Duration = Duration::from_secs(300);

fn random() -> Result<Zeroizing<String>, String> {
    let mut random = Zeroizing::new([0u8; 32]);
    getrandom::fill(random.as_mut()).map_err(|_| START_FAILED)?;
    Ok(Zeroizing::new(B64.encode(random.as_ref())))
}

pub fn open(url: &str) -> Result<(), String> {
    webbrowser::open(url).map_err(|_| OPEN_FAILED.to_owned())
}

enum Callback {
    Code(Zeroizing<String>),
    Denied,
}

fn parse(request: &str, port: u16, state: &str, site: &str) -> Option<Callback> {
    let mut lines = request.split("\r\n");
    let mut first = lines.next()?.split_ascii_whitespace();
    if first.next()? != "GET" {
        return None;
    }
    let query = first.next()?.strip_prefix("/?")?;
    if first.next()? != "HTTP/1.1" || first.next().is_some() || query.contains('#') {
        return None;
    }
    let mut hosts = lines.filter_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case("host").then_some(value.trim())
    });
    if hosts.next()? != format!("127.0.0.1:{port}") || hosts.next().is_some() {
        return None;
    }
    let mut url = Url::parse("http://127.0.0.1/").ok()?;
    url.set_query(Some(query));
    let mut verified = false;
    let mut issuer = false;
    let mut result = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "state" if !verified && value == state => verified = true,
            "iss" if !issuer && value == format!("{site}/identity/realms/termium") => issuer = true,
            "code" if result.is_none() && !value.is_empty() && value.len() <= 2048 => {
                result = Some(Callback::Code(Zeroizing::new(value.into_owned())))
            }
            "error" if result.is_none() => result = Some(Callback::Denied),
            "iss" | "state" | "code" | "error" => return None,
            _ => {}
        }
    }
    if verified && issuer {
        result
    } else {
        None
    }
}

fn receive(stream: &TcpStream, port: u16, state: &str, site: &str) -> Option<Callback> {
    let until = Instant::now() + Duration::from_secs(2);
    let mut reader = BufReader::new(stream.take(8193));
    let mut headers = Zeroizing::new(String::new());
    while !headers.ends_with("\r\n\r\n") {
        let left = until.checked_duration_since(Instant::now())?;
        stream.set_read_timeout(Some(left)).ok()?;
        if reader.read_line(&mut headers).ok()? == 0 || headers.len() > 8192 {
            return None;
        }
    }
    parse(&headers, port, state, site)
}

pub(super) fn language_hint(language: Option<&str>) -> String {
    match language {
        Some(code)
            if (2..=12).contains(&code.len())
                && code.bytes().all(|c| c.is_ascii_alphabetic() || c == b'-') =>
        {
            format!("?lang={code}")
        }
        _ => String::new(),
    }
}

fn redirect(stream: &mut TcpStream, site: &str, success: bool, hint: &str) {
    let target = if success { "connected" } else { "cancelled" };
    let _=write!(stream,"HTTP/1.1 303 See Other\r\nLocation: {site}/desktop/{target}{hint}\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
}

pub fn login(
    api: &Api,
    site: &str,
    register: bool,
    language: Option<&str>,
    cancel: &AtomicBool,
    launch: impl FnOnce(&str) -> Result<(), String>,
) -> Result<Login, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| START_FAILED)?;
    listener.set_nonblocking(true).map_err(|_| START_FAILED)?;
    let port = listener.local_addr().map_err(|_| START_FAILED)?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}");
    let state = random()?;
    let verifier = random()?;
    let challenge = B64.encode(Sha256::digest(verifier.as_bytes()));
    let action = if register { "register" } else { "login" };
    let hint = language_hint(language);
    launch(&format!(
        "{site}/desktop/{action}{hint}#port={port}&challenge={challenge}&state={}",
        state.as_str()
    ))?;
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        if cancel.load(Ordering::Acquire) {
            return Err(CANCELLED.into());
        }
        let (mut stream, peer) = match listener.accept() {
            Ok(pair) => pair,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(_) => return Err(START_FAILED.into()),
        };
        if !peer.ip().is_loopback() {
            continue;
        }
        let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
        let Some(callback) = receive(&stream, port, &state, site) else {
            let _ = stream.write_all(
                b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            );
            continue;
        };
        let result = match callback {
            Callback::Code(code)
                if !cancel.load(Ordering::Acquire) && Instant::now() < deadline =>
            {
                api.exchange(site, &code, &redirect_uri, &verifier)
            }
            _ => Err(CANCELLED.into()),
        };
        if cancel.load(Ordering::Acquire) {
            if let Ok(ref user) = result {
                let _ = api.logout(user);
            }
            redirect(&mut stream, site, false, &hint);
            return Err(CANCELLED.into());
        }
        redirect(&mut stream, site, result.is_ok(), &hint);
        return result;
    }
    Err("Время ожидания входа истекло. Начните заново.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    const SITE: &str = "https://termium.tech";
    #[test]
    fn language_is_only_a_display_hint() {
        assert_eq!(language_hint(Some("zh-TW")), "?lang=zh-TW");
        assert_eq!(language_hint(Some("fr")), "?lang=fr");
        for invalid in [
            None,
            Some(""),
            Some("a"),
            Some("es#redirect"),
            Some("fr&state=x"),
            Some("fr/.."),
            Some("en\r\nX"),
        ] {
            assert!(language_hint(invalid).is_empty());
        }
    }

    #[test]
    fn only_accepts_the_bound_redirect_and_single_expected_state_and_issuer() {
        let correct="GET /?code=one&state=state&iss=https%3A%2F%2Ftermium.tech%2Fidentity%2Frealms%2Ftermium HTTP/1.1\r\nHost: 127.0.0.1:43344\r\n\r\n";
        let parse_req = |req: &str| parse(req, 43344, "state", SITE);
        assert!(matches!(parse_req(correct), Some(Callback::Code(_))));
        assert!(matches!(
            parse_req(&correct.replace("code=one", "error=access_denied")),
            Some(Callback::Denied)
        ));
        for bad in [
            correct.replace("43344", "42344"),
            correct.replace("GET", "POST"),
            correct.replace("127.0.0.1", "other.example"),
            correct.replace("state=state", "state=other"),
            correct.replace("state=state", "state=state&state=state"),
            correct.replace("termium.tech", "other.example"),
            correct.replace("iss=", "unused="),
            correct.replace("code=one", "code=one&error=no"),
            correct.replace("code=one", "code="),
            correct.replace("/?", "//test/?"),
            correct.replace("Host:", "Host: attacker.invalid\r\nHost:"),
        ] {
            assert!(parse_req(&bad).is_none());
        }
    }
    #[test]
    fn cancellation_closes_the_listener_and_never_uses_an_account_password() {
        let api = Api::new().unwrap();
        let cancel = AtomicBool::new(false);
        let mut port = 0;
        let result = login(&api, SITE, false, None, &cancel, |url| {
            assert!(url.starts_with("https://termium.tech/desktop/login#port="));
            assert!(!url.contains("verifier"));
            port = url
                .split("port=")
                .nth(1)
                .unwrap()
                .split('&')
                .next()
                .unwrap()
                .parse::<u16>()
                .unwrap();
            cancel.store(true, Ordering::Release);
            Ok(())
        });
        assert!(result.is_err());
        assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());
    }
}
