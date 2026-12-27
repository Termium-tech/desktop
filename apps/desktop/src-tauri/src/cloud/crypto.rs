use argon2::{Algorithm, Argon2, Params, Version};
use base64::prelude::{Engine as _, BASE64_STANDARD};
use chacha20poly1305::{
    aead::{Aead, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use zeroize::Zeroizing;

pub type Key = Zeroizing<[u8; 32]>;
const HEADER: &[u8] = b"SLN1";
const INVALID: &str = "Не удалось открыть хранилище. Проверьте пароль шифрования и версию данных.";

pub fn derive(pass: &str, owner: &str) -> Result<Key, String> {
    if !(12..=256).contains(&pass.chars().count()) {
        return Err("Пароль шифрования должен содержать от 12 до 256 символов.".into());
    }
    let salt = uuid::Uuid::parse_str(owner).map_err(|_| "Неверный ID аккаунта.")?;
    let params = Params::new(65536, 3, 1, Some(32)).map_err(|_| INVALID)?;
    let mut key = Zeroizing::new([0; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(pass.as_bytes(), salt.as_bytes(), &mut *key)
        .map_err(|_| INVALID)?;
    Ok(key)
}

fn context(owner: &str, version: u64) -> String {
    format!("sheluno/vault/v1/{owner}/{version}")
}

pub fn encrypt(key: &Key, owner: &str, version: u64, bytes: &[u8]) -> Result<String, String> {
    let mut nonce = [0; 24];
    getrandom::fill(&mut nonce).map_err(|_| "Ошибка генератора случайных данных.")?;
    let cipher = XChaCha20Poly1305::new((&**key).into());
    let data = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: bytes,
                aad: context(owner, version).as_bytes(),
            },
        )
        .map_err(|_| "Не удалось зашифровать хранилище.")?;
    let value = BASE64_STANDARD.encode([HEADER, &nonce, &data].concat());
    if value.len() > super::api::MAX_CIPHERTEXT {
        return Err("Размер хранилища превышает лимит сервера.".into());
    }
    Ok(value)
}

pub fn decrypt(
    key: &Key,
    owner: &str,
    version: u64,
    text: &str,
) -> Result<Zeroizing<Vec<u8>>, String> {
    let data = BASE64_STANDARD.decode(text).map_err(|_| INVALID)?;
    let record = data
        .strip_prefix(HEADER)
        .filter(|b| b.len() >= 40)
        .ok_or(INVALID)?;
    let (nonce, msg) = record.split_at(24);
    let cipher = XChaCha20Poly1305::new((&**key).into());
    cipher
        .decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg,
                aad: context(owner, version).as_bytes(),
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| INVALID.into())
}

#[cfg(test)]
#[test]
fn roundtrip_and_context() {
    let key = Zeroizing::new([8; 32]);
    let blob = encrypt(&key, "account", 4, b"example").unwrap();
    assert_eq!(&**decrypt(&key, "account", 4, &blob).unwrap(), b"example");
    assert_ne!(encrypt(&key, "account", 4, b"example").unwrap(), blob);
    assert!(decrypt(&Zeroizing::new([6; 32]), "account", 4, &blob).is_err());
    assert!(decrypt(&key, "another", 4, &blob).is_err());
    assert!(decrypt(&key, "account", 5, &blob).is_err());
}
