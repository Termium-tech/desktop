use reqwest::{
    blocking::{Client, RequestBuilder, Response},
    redirect, StatusCode,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{io::Read, time::Duration};
use zeroize::Zeroizing;

pub const EXPIRED: &str = "Сеанс завершён. Войдите в аккаунт снова.";
pub const MAX_CIPHERTEXT: usize = (1024_usize * 1024).div_ceil(3) * 4;
const MAX_METADATA: usize = 8192;
const INVALID: &str = "Сервер termium вернул некорректный ответ.";
const TOO_LARGE: &str = "Размер зашифрованного хранилища превышает 1 МиБ.";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Login {
    pub email: String,
    pub token: Zeroizing<String>,
    pub account_id: String,
    #[serde(default)]
    pub refresh: Zeroizing<String>,
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub expires_at: u64,
}

#[derive(Deserialize)]
pub struct Vault {
    pub version: u64,
    pub ciphertext: String,
}

pub const MAIN: &str = "https://api.termium.tech";
pub const SITE: &str = "https://termium.tech";
const CLIENT: &str = "termium-desktop";
pub struct Server {
    pub site: String,
}

#[derive(Deserialize)]
struct Tokens {
    access_token: Zeroizing<String>,
    refresh_token: Zeroizing<String>,
    expires_in: u64,
    token_type: String,
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn site_for(api: &str, advertised: &str) -> Result<String, String> {
    if api == MAIN && advertised == SITE {
        Ok(SITE.to_owned())
    } else {
        Err(INVALID.into())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    email: String,
    account_id: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Operation {
    Check,
    Login,
    Session,
    Refresh,
}

pub struct Api {
    client: Client,
    base: String,
}

impl Api {
    pub fn new() -> Result<Self, String> {
        Ok(Self {
            client: Client::builder()
                .https_only(true)
                .redirect(redirect::Policy::none())
                .timeout(Duration::from_secs(8))
                .build()
                .map_err(|_| "Не удалось создать клиент termium.")?,
            base: MAIN.to_owned(),
        })
    }

    #[cfg(test)]
    pub(super) fn loopback_fixture(addr: std::net::SocketAddr) -> Self {
        assert!(addr.ip().is_loopback());
        Self {
            client: Client::builder()
                .no_proxy()
                .redirect(redirect::Policy::none())
                .timeout(Duration::from_secs(8))
                .build()
                .unwrap(),
            base: format!("http://{addr}"),
        }
    }

    pub fn check(&self) -> Result<Server, String> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Info {
            api_version: u32,
            capabilities: Vec<String>,
            mode: Option<String>,
            #[serde(default)]
            site: String,
        }
        #[derive(Deserialize)]
        struct Health {
            status: String,
        }
        let info: Info = read_json(
            send(
                self.client.get(self.endpoint("/api/v1/info")),
                Operation::Check,
            )?,
            MAX_METADATA,
        )?;
        if info.api_version != 1
            || info.mode.as_deref() != Some("cloud")
            || !["browser-login-v1", "vault-v1"]
                .iter()
                .all(|required| info.capabilities.iter().any(|c| c == required))
        {
            return Err(INVALID.into());
        }
        let health: Health = read_json(
            send(
                self.client.get(self.endpoint("/actuator/health")),
                Operation::Check,
            )?,
            MAX_METADATA,
        )?;
        if health.status != "UP" {
            return Err("Сервер termium пока не готов к работе.".into());
        }
        Ok(Server {
            site: site_for(&self.base, &info.site)?,
        })
    }

    fn tokens(&self, site: &str, form: &[(&str, &str)], op: Operation) -> Result<Tokens, String> {
        let site = site_for(&self.base, site)?;
        let request = self.client.post(format!("{site}/oauth/token")).form(form);
        let tokens: Tokens = read_json(send(request, op)?, 64 * 1024)?;
        if !tokens.token_type.eq_ignore_ascii_case("bearer")
            || tokens.access_token.is_empty()
            || tokens.refresh_token.is_empty()
            || !(1..=86400).contains(&tokens.expires_in)
        {
            return Err(INVALID.into());
        }
        Ok(tokens)
    }

    pub fn exchange(
        &self,
        site: &str,
        code: &str,
        redirect: &str,
        verifier: &str,
    ) -> Result<Login, String> {
        let site = site_for(&self.base, site)?;
        let tokens = self.tokens(
            &site,
            &[
                ("client_id", CLIENT),
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", redirect),
                ("code_verifier", verifier),
            ],
            Operation::Login,
        )?;
        let identity = self.identity(&tokens.access_token)?;
        Ok(Login {
            account_id: identity.account_id,
            email: identity.email,
            token: tokens.access_token,
            refresh: tokens.refresh_token,
            site,
            expires_at: now() + tokens.expires_in,
        })
    }

    fn identity(&self, token: &str) -> Result<Identity, String> {
        let request = self
            .client
            .get(self.endpoint("/api/v1/auth/me"))
            .bearer_auth(token);
        let identity: Identity = read_json(send(request, Operation::Session)?, MAX_METADATA)?;
        if uuid::Uuid::try_parse(&identity.account_id).is_err()
            || identity.email.len() > 254
            || !identity.email.contains('@')
            || identity.email.chars().any(|c| c.is_control())
        {
            return Err(INVALID.into());
        }
        Ok(identity)
    }

    pub fn prepare(&self, login: &mut Login, site: &str, check: bool) -> Result<(), String> {
        if site != SITE || login.site != site || login.refresh.is_empty() {
            return Err(EXPIRED.into());
        }
        let renewing = login.expires_at <= now() + 75;
        if renewing {
            let tokens = self.tokens(
                site,
                &[
                    ("client_id", CLIENT),
                    ("grant_type", "refresh_token"),
                    ("refresh_token", &login.refresh),
                ],
                Operation::Refresh,
            )?;
            login.refresh = tokens.refresh_token;
            login.token = tokens.access_token;
            login.expires_at = now() + tokens.expires_in;
        }
        if check || renewing {
            let identity = self.identity(&login.token)?;
            if login.account_id != identity.account_id {
                return Err(EXPIRED.into());
            }
            login.email = identity.email;
        }
        Ok(())
    }

    pub fn logout(&self, login: &Login) -> Result<(), String> {
        if login.site.is_empty() || login.refresh.is_empty() {
            return Err(EXPIRED.into());
        }
        let site = site_for(&self.base, &login.site)?;
        let request = self.client.post(format!("{site}/oauth/logout")).form(&[
            ("client_id", CLIENT),
            ("refresh_token", login.refresh.as_str()),
        ]);
        send(request, Operation::Refresh)?;
        Ok(())
    }

    pub fn get(&self, login: &Login) -> Result<Vault, String> {
        let request = self
            .client
            .get(self.endpoint("/api/v1/vault"))
            .bearer_auth(login.token.as_str());
        let vault: Vault = read_json(send(request, Operation::Session)?, MAX_CIPHERTEXT + 1024)?;
        if oversized(&vault.ciphertext)
            || (vault.version == 0) != vault.ciphertext.is_empty()
            || vault.version > i64::MAX as u64
        {
            return Err(INVALID.into());
        }
        Ok(vault)
    }

    pub fn put(&self, login: &Login, expected: u64, ciphertext: String) -> Result<u64, String> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Update {
            expected_version: u64,
            ciphertext: String,
        }
        #[derive(Deserialize)]
        struct Saved {
            version: u64,
        }
        if oversized(&ciphertext) {
            return Err(TOO_LARGE.into());
        }
        if expected >= i64::MAX as u64 || ciphertext.is_empty() {
            return Err(INVALID.into());
        }
        let request = self
            .client
            .put(self.endpoint("/api/v1/vault"))
            .bearer_auth(login.token.as_str())
            .json(&Update {
                expected_version: expected,
                ciphertext,
            });
        let saved: Saved = read_json(send(request, Operation::Session)?, MAX_METADATA)?;
        if saved.version != expected + 1 {
            return Err(INVALID.into());
        }
        Ok(saved.version)
    }

    fn endpoint(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }
}

// For exactly 1 MiB the final Base64 group contains one byte and two padding characters.
fn oversized(ciphertext: &str) -> bool {
    ciphertext.len() > MAX_CIPHERTEXT
        || (ciphertext.len() == MAX_CIPHERTEXT && !ciphertext.ends_with("=="))
}

// Neither request details nor untrusted response text should reach the UI.
fn send(request: RequestBuilder, operation: Operation) -> Result<Response, String> {
    let response = request.send().map_err(|error| {
        if error.is_timeout() {
            "Время ожидания ответа сервера termium истекло."
        } else {
            "Не удалось подключиться к termium. Проверьте адрес, сеть и сертификат сервера."
        }
    })?;
    let message = match response.status() {
        StatusCode::OK | StatusCode::NO_CONTENT => return Ok(response),
        StatusCode::UNAUTHORIZED => EXPIRED,
        StatusCode::BAD_REQUEST if operation == Operation::Refresh => EXPIRED,
        StatusCode::BAD_REQUEST if operation == Operation::Login => "Ссылка для входа устарела. Начните вход заново.",
        StatusCode::FORBIDDEN => "Сервер не разрешил доступ этому приложению.",
        StatusCode::CONFLICT if operation == Operation::Session => {
            "Хранилище уже изменилось на другом устройстве. Проверьте изменения перед повторной отправкой."
        }
        StatusCode::TOO_MANY_REQUESTS => "Слишком много попыток. Повторите через минуту.",
        StatusCode::PAYLOAD_TOO_LARGE => TOO_LARGE,
        status if status.is_server_error() => "Сервер termium временно недоступен.",
        _ => INVALID,
    };
    Err(message.into())
}

fn read_json<T: DeserializeOwned>(response: Response, limit: usize) -> Result<T, String> {
    let mut buffer = Zeroizing::new(Vec::new());
    response
        .take(limit as u64 + 1)
        .read_to_end(&mut buffer)
        .map_err(|_| "Не удалось получить ответ сервера termium.")?;
    if buffer.len() > limit {
        return Err(INVALID.into());
    }
    serde_json::from_slice(&buffer).map_err(|_| INVALID.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn production_client_uses_only_the_cloud_api() {
        let api = Api::new().unwrap();
        assert_eq!(
            api.endpoint("/api/v1/info"),
            "https://api.termium.tech/api/v1/info"
        );
    }

    #[test]
    fn authentication_is_bound_to_the_api_origin() {
        assert_eq!(
            site_for(MAIN, "https://termium.tech").unwrap(),
            "https://termium.tech"
        );
        assert!(site_for("https://api.example.org", "https://example.org").is_err());
        assert!(site_for("https://api.example.org", "https://termium.tech").is_err());
        assert!(site_for("https://termium.tech", "https://termium.tech").is_err());
        assert!(site_for("https://api.termium.tech:8443", "https://termium.tech:8443").is_err());
        assert!(site_for(MAIN, "https://api.termium.tech").is_err());
        assert!(site_for(MAIN, "https://different.example.org").is_err());
        assert!(site_for(MAIN, "http://127.0.0.1").is_err());
    }

    #[test]
    fn decoded_size_limit_accounts_for_padding() {
        use base64::prelude::{Engine as _, BASE64_STANDARD};
        for size in [1_048_575, 1_048_576, 1_048_577, 1_048_578, 1_048_579] {
            let encoded = BASE64_STANDARD.encode(vec![0; size]);
            assert_eq!(oversized(&encoded), size > 1_048_576);
        }
    }
}
