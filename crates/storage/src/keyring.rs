use crate::crypto::DeviceKey;

const KEY_ERROR: &str = "Не удалось открыть ключ хранилища для текущего пользователя ОС.";

#[cfg(any(windows, target_os = "macos"))]
fn read_key(bytes: &[u8]) -> Result<DeviceKey, String> {
    if bytes.len() != 32 {
        return Err(KEY_ERROR.into());
    }
    let mut key = zeroize::Zeroizing::new([0; 32]);
    key.copy_from_slice(bytes);
    Ok(key)
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    use zeroize::{Zeroize, Zeroizing};

    // Use the current user's DPAPI scope, never CRYPTPROTECT_LOCAL_MACHINE.
    fn dpapi(bytes: &[u8], protect: bool) -> Result<Zeroizing<Vec<u8>>, String> {
        let input = CRYPT_INTEGER_BLOB {
            cbData: bytes.len().try_into().map_err(|_| KEY_ERROR)?,
            pbData: bytes.as_ptr().cast_mut(),
        };
        let mut output = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };
        // SAFETY: DPAPI reads input synchronously and allocates an owned output buffer
        // on success. All optional pointers (including UI prompts) are null.
        let success = unsafe {
            if protect {
                CryptProtectData(
                    &input,
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            } else {
                CryptUnprotectData(
                    &input,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    CRYPTPROTECT_UI_FORBIDDEN,
                    &mut output,
                )
            }
        };
        if success == 0 || output.pbData.is_null() {
            return Err(KEY_ERROR.into());
        }
        // SAFETY: DPAPI specifies cbData bytes, which are ours until LocalFree.
        unsafe {
            let data = slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
            let result = Zeroizing::new(data.to_vec());
            data.zeroize();
            LocalFree(output.pbData.cast());
            Ok(result)
        }
    }

    pub fn save(key: &DeviceKey) -> Result<Vec<u8>, String> {
        Ok(dpapi(&**key, true)?.to_vec())
    }

    pub fn load(reference: &[u8]) -> Result<DeviceKey, String> {
        read_key(&dpapi(reference, false)?)
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    use security_framework::passwords::{generic_password, set_generic_password, PasswordOptions};
    use uuid::Uuid;
    use zeroize::Zeroizing;

    const SERVICE: &str = "sheluno.local-storage.v1";

    pub fn save(key: &DeviceKey) -> Result<Vec<u8>, String> {
        let account = Uuid::new_v4().to_string();
        set_generic_password(SERVICE, &account, &**key).map_err(|_| KEY_ERROR)?;
        Ok(account.into_bytes())
    }

    pub fn load(reference: &[u8]) -> Result<DeviceKey, String> {
        let account = Uuid::try_parse_ascii(reference)
            .map_err(|_| KEY_ERROR)?
            .to_string();
        let query = PasswordOptions::new_generic_password(SERVICE, &account);
        let bytes = Zeroizing::new(generic_password(query).map_err(|_| KEY_ERROR)?);
        read_key(&bytes)
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;

    pub fn save(_: &DeviceKey) -> Result<Vec<u8>, String> {
        Err(KEY_ERROR.into())
    }

    pub fn load(_: &[u8]) -> Result<DeviceKey, String> {
        Err(KEY_ERROR.into())
    }
}

pub use platform::{load, save};
