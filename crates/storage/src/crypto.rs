use blake3::{derive_key, keyed_hash};
use chacha20poly1305::{
    aead::{Aead, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use zeroize::Zeroizing;

pub type DeviceKey = Zeroizing<[u8; 32]>;
pub(super) const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;
const INVALID: &str = "Данные хранилища повреждены или зашифрованы другим ключом.";

fn random_bytes<const N: usize>() -> Result<Zeroizing<[u8; N]>, String> {
    let mut buffer = Zeroizing::new([0; N]);
    getrandom::fill(&mut *buffer).map_err(|_| "Не удалось получить случайные данные ОС.")?;
    Ok(buffer)
}

pub fn device_key() -> Result<DeviceKey, String> {
    random_bytes()
}

pub struct Crypto {
    cipher: XChaCha20Poly1305,
    index: DeviceKey,
}

impl Crypto {
    pub fn new(master: DeviceKey) -> Self {
        let key = Zeroizing::new(derive_key("sheluno local storage v1 records", &*master));
        Self {
            cipher: XChaCha20Poly1305::new((&*key).into()),
            index: Zeroizing::new(derive_key("sheluno local storage v1 pins", &*master)),
        }
    }

    // A public hash would make it easy to enumerate common addresses from a DB copy.
    pub fn pin_id(&self, address: &str, port: u16) -> String {
        keyed_hash(&self.index, format!("{port}/{address}").as_bytes())
            .to_hex()
            .to_string()
    }

    pub fn private_id(&self, name: &str) -> String {
        keyed_hash(&self.index, format!("private/{name}").as_bytes())
            .to_hex()
            .to_string()
    }

    // Version 1 record format: random 192-bit nonce || ciphertext || tag.
    pub fn seal(&self, context: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
        let nonce = random_bytes::<NONCE_LEN>()?;
        let payload = Payload {
            msg: bytes,
            aad: context.as_bytes(),
        };
        let ciphertext = self
            .cipher
            .encrypt(XNonce::from_slice(&*nonce), payload)
            .map_err(|_| "Не удалось зашифровать запись.")?;
        let mut record = Vec::with_capacity(NONCE_LEN + ciphertext.len());
        record.extend_from_slice(&*nonce);
        record.extend_from_slice(&ciphertext);
        Ok(record)
    }

    pub fn open(&self, context: &str, record: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        if record.len() < NONCE_LEN + TAG_LEN {
            return Err(INVALID.into());
        }
        let (nonce, msg) = record.split_at(NONCE_LEN);
        let payload = Payload {
            msg,
            aad: context.as_bytes(),
        };
        self.cipher
            .decrypt(XNonce::from_slice(nonce), payload)
            .map(Zeroizing::new)
            .map_err(|_| INVALID.into())
    }
}
