//! Write OpenSSH exports to a new file selected by the user. Apply access
//! restrictions before writing any key material, including to a staging file.
use std::{
    fs::File,
    io::{self, Write},
    path::Path,
};

const EXISTS: &str = "Файл с таким именем уже есть. Укажите новое имя, чтобы сохранить оба файла.";
const ACCESS: &str = "Не удалось ограничить доступ к ключу. Выберите личную папку на другом диске.";

pub(super) fn write_new(path: &Path, contents: &[u8]) -> Result<(), String> {
    let dir = path
        .parent()
        .filter(|_| path.is_absolute())
        .ok_or("Выберите полный путь к файлу.")?;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or("Укажите имя файла.")?;
    if name.to_ascii_lowercase().ends_with(".pub") || name.eq_ignore_ascii_case("authorized_keys") {
        return Err("Для приватного ключа выберите другое имя. Файлы .pub и authorized_keys предназначены для публичных ключей.".into());
    }
    #[cfg(windows)]
    if name.contains(':') || name.ends_with([' ', '.']) {
        return Err("Укажите обычное имя файла.".into());
    }
    if path.symlink_metadata().is_ok() {
        return Err(EXISTS.into());
    }
    let mut file = tempfile::Builder::new()
        .prefix(".termium-key-")
        .make_in(dir, private_file)
        .map_err(|_| "Не удалось создать файл ключа. Проверьте права на запись в эту папку.")?;
    check_permissions(file.as_file())?;
    file.write_all(contents)
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "Не удалось записать файл ключа. Проверьте свободное место.")?;
    file.persist_noclobber(path).map_err(|e| {
        if e.error.kind() == io::ErrorKind::AlreadyExists {
            EXISTS
        } else {
            "Не удалось сохранить ключ. Выберите другое имя или папку."
        }
    })?;
    Ok(())
}

#[cfg(unix)]
fn private_file(path: &Path) -> io::Result<File> {
    use std::os::unix::fs::OpenOptionsExt;
    File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

#[cfg(unix)]
fn check_permissions(file: &File) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if file
        .metadata()
        .is_ok_and(|info| info.permissions().mode() & 0o077 == 0)
    {
        Ok(())
    } else {
        Err(ACCESS.into())
    }
}

#[cfg(windows)]
fn private_file(path: &Path) -> io::Result<File> {
    use std::{
        mem::{size_of, size_of_val},
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr,
    };
    use windows_sys::Win32::{
        Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE},
        Security::{
            AddAccessAllowedAce, GetTokenInformation, InitializeAcl, InitializeSecurityDescriptor,
            SetSecurityDescriptorControl, SetSecurityDescriptorDacl, SetSecurityDescriptorOwner,
            TokenUser, ACL_REVISION, SECURITY_ATTRIBUTES, SECURITY_DESCRIPTOR, SE_DACL_PROTECTED,
            TOKEN_QUERY, TOKEN_USER,
        },
        Storage::FileSystem::{
            CreateFileW, CREATE_NEW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE,
        },
        System::{
            SystemServices::SECURITY_DESCRIPTOR_REVISION,
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
    };

    let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut raw = ptr::null_mut();
    let mut len = 0;
    // Aligned storage for TOKEN_USER + a maximum-size SID, and one allow ACE.
    // The APIs receive the actual buffer lengths and fail on insufficient space.
    let mut user = [0usize; 32];
    let mut acl = [0u32; 32];
    let mut descriptor = SECURITY_DESCRIPTOR::default();
    let sd = ptr::from_mut(&mut descriptor).cast();
    // SAFETY: all pointers are backed by stack buffers for the entire call.
    // Both owned handles are transferred to RAII on successful creation.
    unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = OwnedHandle::from_raw_handle(raw);
        if GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            user.as_mut_ptr().cast(),
            size_of_val(&user) as u32,
            &mut len,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let sid = (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let size = size_of_val(&acl) as u32;
        let dacl = acl.as_mut_ptr().cast();
        if InitializeAcl(dacl, size, ACL_REVISION) == 0
            || AddAccessAllowedAce(dacl, ACL_REVISION, FILE_ALL_ACCESS, sid) == 0
            || InitializeSecurityDescriptor(sd, SECURITY_DESCRIPTOR_REVISION) == 0
            || SetSecurityDescriptorOwner(sd, sid, 0) == 0
            || SetSecurityDescriptorDacl(sd, 1, dacl, 0) == 0
            || SetSecurityDescriptorControl(sd, SE_DACL_PROTECTED, SE_DACL_PROTECTED) == 0
        {
            return Err(io::Error::last_os_error());
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let handle = CreateFileW(
            path.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_DELETE,
            &attributes,
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            ptr::null_mut(),
        );
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        Ok(File::from_raw_handle(handle))
    }
}

#[cfg(windows)]
fn check_permissions(file: &File) -> Result<(), String> {
    use std::{os::windows::io::AsRawHandle, ptr::null_mut};
    use windows_sys::Win32::{
        Storage::FileSystem::GetVolumeInformationByHandleW,
        System::SystemServices::FILE_PERSISTENT_ACLS,
    };
    let mut flags = 0;
    // SAFETY: the file handle is borrowed, all unused outputs are null.
    let result = unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            null_mut(),
            0,
        )
    };
    if result == 0 || flags & FILE_PERSISTENT_ACLS == 0 {
        return Err(ACCESS.into());
    }
    Ok(())
}
