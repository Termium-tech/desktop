//! Resolve collisions in the native worker. Only a short-lived decision
//! ticket and display data leave this module, never a trusted path or hash.
use super::{local_target, remote_file, remote_target, safe_join, Batch, Folder, Origin, Result};
use crate::operations::error;
use blake3::Hash;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf, sync::Mutex, time::Duration};
use termium_ssh::{local_digest, local_info, Connection, FileInfo};
use tokio::{
    sync::oneshot,
    time::{timeout, Instant},
};
use uuid::Uuid;

#[derive(Default, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub(super) enum Style {
    #[default]
    Parentheses,
    Underscore,
}

impl Style {
    fn duplicate(self, name: &str, directory: bool, number: usize) -> String {
        let split = if directory {
            None
        } else {
            let lower = name.to_ascii_lowercase();
            [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst"]
                .iter()
                .find(|suffix| lower.ends_with(**suffix) && name.len() > suffix.len())
                .map(|suffix| name.len() - suffix.len())
                .or_else(|| name.rfind('.').filter(|&p| p > 0 && p + 1 < name.len()))
        };
        let (stem, ext) = name.split_at(split.unwrap_or(name.len()));
        match self {
            Self::Parentheses => format!("{stem} ({number}){ext}"),
            Self::Underscore => format!("{stem}_{number}{ext}"),
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Conflict {
    ticket: String,
    name: String,
    duplicate_name: String,
    folder: String,
    identical: bool,
    can_replace: bool,
    same_path: bool,
    source_size: u64,
    existing_size: u64,
    directory: bool,
}

#[derive(Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Choice {
    Replace,
    Duplicate,
    Skip,
    Cancel,
}

#[derive(Default)]
pub(super) struct Decisions(Mutex<HashMap<String, oneshot::Sender<Choice>>>);

struct Registration<'a>(&'a Decisions, String);

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.0 .0.lock() {
            pending.remove(&self.1);
        }
    }
}

impl Decisions {
    pub(super) fn answer(&self, ticket: &str, choice: Choice) -> Result<()> {
        self.0
            .lock()
            .map_err(error)?
            .remove(ticket)
            .ok_or("Запрос уже закрыт")?
            .send(choice)
            .map_err(|_| "Передача уже завершена".into())
    }

    async fn wait(&self, conflict: Conflict, report: &mut Report<'_>) -> Result<Choice> {
        let (tx, mut rx) = oneshot::channel();
        let _registration = Registration(self, conflict.ticket.clone());
        self.0
            .lock()
            .map_err(error)?
            .insert(conflict.ticket.clone(), tx);
        report("waiting", 0, 0, Some(conflict))?;
        let start = Instant::now();
        loop {
            match timeout(Duration::from_millis(150), &mut rx).await {
                Ok(choice) => return choice.map_err(error),
                Err(_) if start.elapsed() >= Duration::from_secs(600) => return Ok(Choice::Cancel),
                Err(_) => report("poll", 0, 0, None)?,
            }
        }
    }
}

type Report<'a> = dyn FnMut(&'static str, u64, u64, Option<Conflict>) -> Result<()> + Send + 'a;

enum Endpoint<'a> {
    Local(PathBuf),
    Remote(&'a Connection, String),
}

impl<'a> Endpoint<'a> {
    fn target(folder: &'a Folder, child: Option<&str>, name: &str) -> Result<Self> {
        match folder {
            Folder::Local(dir) => Ok(Self::Local(local_target(dir, child, name)?)),
            Folder::Remote(session, dir) => Ok(Self::Remote(
                session.connection.as_deref().ok_or("Сеанс закрыт")?,
                remote_target(dir, child, name)?,
            )),
        }
    }

    fn folder(&self) -> Result<String> {
        match self {
            Self::Local(path) => {
                crate::files::display_path(path.parent().ok_or("Недопустимый путь к файлу")?)
            }
            Self::Remote(_, path) => Ok(match path.rsplit_once('/') {
                Some(("", _)) | None => "/".to_owned(),
                Some((dir, _)) => dir.to_owned(),
            }),
        }
    }

    async fn info(&self) -> Result<Option<FileInfo>> {
        match self {
            Self::Local(path) => local_info(path).await,
            Self::Remote(ssh, path) => ssh.remote_info(path).await,
        }
    }

    async fn hash(&self, mut report: impl FnMut(u64) -> Result<()> + Send) -> Result<Hash> {
        match self {
            Self::Local(path) => local_digest(path, &mut report).await,
            Self::Remote(ssh, path) => ssh.remote_digest(path, &mut report).await,
        }
    }

    async fn same_path(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Local(a), Self::Local(b)) => {
                if a == b {
                    return true;
                }
                let (Ok(a), Ok(b)) =
                    tokio::join!(tokio::fs::canonicalize(a), tokio::fs::canonicalize(b))
                else {
                    return true; // Fail closed on ambiguous local paths.
                };
                a == b
            }
            (Self::Remote(a, p), Self::Remote(b, q)) => std::ptr::eq(*a, *b) && p == q,
            _ => false,
        }
    }
}

pub(super) enum Resolution {
    Write {
        name: String,
        replace: Option<(Hash, u64)>,
    },
    Skip,
    Cancel,
}

impl Batch {
    fn source(&self, index: usize) -> Result<Endpoint<'_>> {
        let name = &self.entries[index].name;
        match &self.origin {
            Origin::External(paths) => Ok(Endpoint::Local(paths[index].clone())),
            Origin::Folder(Folder::Local(dir)) => Ok(Endpoint::Local(safe_join(dir, name)?)),
            Origin::Folder(Folder::Remote(session, dir)) => Ok(Endpoint::Remote(
                session.connection.as_deref().ok_or("Сеанс закрыт")?,
                remote_file(dir, name)?,
            )),
        }
    }

    async fn next_free(
        &self,
        index: usize,
        child: Option<&str>,
        style: Style,
        report: &mut Report<'_>,
    ) -> Result<String> {
        let item = &self.entries[index];
        let mut occupied = None;
        for number in 1..=10000 {
            report("poll", 0, 0, None)?;
            let candidate = style.duplicate(&item.name, item.directory, number);
            if self.entries[index + 1..]
                .iter()
                .any(|e| e.name == candidate)
            {
                continue;
            }
            // A directory with hundreds of copies should not require one
            // SFTP subsystem negotiation for every occupied suffix. Keep
            // checking the chosen candidate and never clobber on publish.
            if number == 3 {
                if let Folder::Remote(session, dir) = &self.target {
                    let path = remote_target(dir, child, &candidate)?;
                    let (parent, _) = path
                        .rsplit_once('/')
                        .ok_or("Недопустимый путь на сервере")?;
                    let ssh = session.connection.as_ref().ok_or("Сеанс закрыт")?;
                    if let Ok(entries) =
                        ssh.list(if parent.is_empty() { "/" } else { parent }).await
                    {
                        occupied = Some(
                            entries
                                .into_iter()
                                .map(|e| e.name)
                                .collect::<std::collections::HashSet<_>>(),
                        );
                    }
                }
            }
            if occupied
                .as_ref()
                .is_some_and(|names| names.contains(&candidate))
            {
                continue;
            }
            if Endpoint::target(&self.target, child, &candidate)?
                .info()
                .await?
                .is_none()
            {
                return Ok(candidate);
            }
        }
        Err("Слишком много копий. Выберите другое имя.".into())
    }

    pub(super) async fn resolve(
        &self,
        index: usize,
        child: Option<&str>,
        style: Style,
        decisions: &Decisions,
        report: &mut Report<'_>,
    ) -> Result<Resolution> {
        let entry = &self.entries[index];
        let name = entry.name.clone();
        let target = Endpoint::target(&self.target, child, &name)?;
        let Some(existing) = target.info().await? else {
            return Ok(Resolution::Write {
                name,
                replace: None,
            });
        };
        let source = self.source(index)?;
        let same_path = source.same_path(&target).await;
        let src_info = source
            .info()
            .await?
            .ok_or("Исходный файл больше не существует")?;
        if src_info.regular && src_info.size != entry.size {
            return Err("Исходный файл изменился. Обновите список файлов.".into());
        }
        let regular = existing.regular && src_info.regular && !entry.directory;
        let can_replace = regular && !same_path;
        let mut digest = None;
        let mut identical = false;
        if regular && existing.size == entry.size {
            let total = existing.size.saturating_mul(2);
            let old = target
                .hash(|bytes| report("compare", bytes, total, None))
                .await?;
            let new = if same_path {
                old
            } else {
                source
                    .hash(|bytes| {
                        report("compare", existing.size.saturating_add(bytes), total, None)
                    })
                    .await?
            };
            identical = new == old;
            digest = Some(old);
        }
        let duplicate_name = self.next_free(index, child, style, report).await?;
        let conflict = Conflict {
            ticket: Uuid::new_v4().to_string(),
            name: name.clone(),
            duplicate_name: duplicate_name.clone(),
            folder: target.folder()?,
            identical,
            can_replace,
            same_path,
            source_size: entry.size,
            existing_size: existing.size,
            directory: entry.directory,
        };
        match decisions.wait(conflict, report).await? {
            Choice::Cancel => Ok(Resolution::Cancel),
            Choice::Skip => Ok(Resolution::Skip),
            Choice::Duplicate => Ok(Resolution::Write {
                name: duplicate_name,
                replace: None,
            }),
            Choice::Replace if can_replace => {
                let hash = match digest {
                    Some(hash) => hash,
                    None => {
                        // Different sizes can't match. Only read an expensive remote
                        // destination if the user actually chooses to replace it.
                        if target.info().await? != Some(existing) {
                            return Err("Файл назначения изменился. Замена отменена.".into());
                        }
                        target
                            .hash(|bytes| report("verify", bytes, existing.size, None))
                            .await?
                    }
                };
                Ok(Resolution::Write {
                    name,
                    replace: Some((hash, existing.size)),
                })
            }
            Choice::Replace => Err("Этот объект нельзя заменить".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn numbers_stay_before_extensions_and_preserve_dotfiles() {
        for (src, is_dir, expected) in [
            ("файл.txt", false, "файл (2).txt"),
            (".env", false, ".env (2)"),
            (".env.local", false, ".env (2).local"),
            ("backup.TAR.GZ", false, "backup (2).TAR.GZ"),
            ("logs.old", true, "logs.old (2)"),
            ("README", false, "README (2)"),
        ] {
            assert_eq!(Style::Parentheses.duplicate(src, is_dir, 2), expected);
        }
        assert_eq!(
            Style::Underscore.duplicate("site.tar.xz", false, 3),
            "site_3.tar.xz"
        );
    }

    async fn local(from: &std::path::Path, to: &std::path::Path) -> Batch {
        Batch::external(vec![from.join("config.txt")], Folder::Local(to.to_owned()))
            .await
            .unwrap()
    }

    async fn choose(batch: &Batch, style: Style, choice: Choice) -> Result<(Resolution, Conflict)> {
        let pending = Decisions::default();
        let mut answer = Some(choice);
        let mut seen = None;
        let result = batch
            .resolve(0, None, style, &pending, &mut |_, _, _, conflict| {
                if let Some(value) = conflict {
                    pending.answer(&value.ticket, answer.take().unwrap())?;
                    assert!(pending.answer(&value.ticket, Choice::Replace).is_err());
                    seen = Some(value);
                }
                Ok(())
            })
            .await;
        assert!(pending.0.lock().unwrap().is_empty());
        result.map(|r| (r, seen.expect("expected a name conflict")))
    }

    #[tokio::test]
    async fn same_name_compares_content_and_next_available_copy_cannot_clobber() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let data = vec![b'x'; 400_003];
        for dir in [&a, &b] {
            fs::write(dir.path().join("config.txt"), &data).unwrap();
        }
        fs::write(b.path().join("config (1).txt"), b"keep").unwrap();
        let batch = local(a.path(), b.path()).await;
        let (decision, conflict) = choose(&batch, Style::Parentheses, Choice::Duplicate)
            .await
            .unwrap();
        assert!(conflict.identical && conflict.can_replace);
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        assert_eq!(name, "config (2).txt");
        assert!(replace.is_none());
        batch
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(fs::read(b.path().join(name)).unwrap(), data);
        assert_eq!(fs::read(b.path().join("config (1).txt")).unwrap(), b"keep");
        fs::write(b.path().join("config.txt"), vec![b'y'; data.len()]).unwrap();
        let (decision, conflict) = choose(&batch, Style::Underscore, Choice::Duplicate)
            .await
            .unwrap();
        assert!(!conflict.identical);
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        assert_eq!(name, "config_1.txt");
        fs::write(b.path().join(&name), b"new arrival").unwrap();
        assert!(batch
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |_| Ok(()))
            .await
            .is_err());
        assert_eq!(fs::read(b.path().join(name)).unwrap(), b"new arrival");
    }

    #[tokio::test]
    async fn replacement_validates_target_again_and_cancellation_removes_staging() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let dst = b.path().join("config.txt");
        let data = vec![b'x'; 350_000];
        fs::write(a.path().join("config.txt"), &data).unwrap();
        fs::write(&dst, b"before").unwrap();
        let batch = local(a.path(), b.path()).await;
        let (decision, conflict) = choose(&batch, Style::default(), Choice::Replace)
            .await
            .unwrap();
        assert!(!conflict.identical);
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        assert_eq!(replace, Some((blake3::hash(b"before"), 6)));
        assert!(batch
            .one(
                0,
                None,
                &name,
                replace,
                &mut |_| Ok(()),
                &mut |n| if n > 100_000 {
                    Err("stop".into())
                } else {
                    Ok(())
                }
            )
            .await
            .is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"before");
        let mut changed = false;
        assert!(batch
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |n| {
                if n > 0 && !changed {
                    changed = true;
                    fs::write(&dst, b"racing").unwrap();
                }
                Ok(())
            })
            .await
            .is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"racing");
        assert_eq!(fs::read_dir(b.path()).unwrap().count(), 1);
        let (decision, _) = choose(&batch, Style::default(), Choice::Replace)
            .await
            .unwrap();
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        batch
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(fs::read(&dst).unwrap(), data);
        assert_eq!(fs::read_dir(b.path()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn same_path_directories_skip_and_cancel_cannot_overwrite() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        fs::write(a.path().join("config.txt"), b"").unwrap();
        fs::create_dir(b.path().join("config.txt")).unwrap();
        let batch = local(a.path(), a.path()).await;
        let (decision, conflict) = choose(&batch, Style::default(), Choice::Skip)
            .await
            .unwrap();
        assert!(matches!(decision, Resolution::Skip));
        assert!(conflict.identical && conflict.same_path && !conflict.can_replace);
        assert!(choose(&batch, Style::default(), Choice::Replace)
            .await
            .is_err());
        let batch = local(a.path(), b.path()).await;
        let (decision, conflict) = choose(&batch, Style::default(), Choice::Cancel)
            .await
            .unwrap();
        assert!(matches!(decision, Resolution::Cancel));
        assert!(!conflict.identical && !conflict.can_replace);
        assert!(choose(&batch, Style::default(), Choice::Replace)
            .await
            .is_err());
        assert!(b.path().join("config.txt").is_dir());
    }

    #[tokio::test]
    async fn cancelling_comparison_and_while_awaiting_an_answer_releases_the_ticket() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        for dir in [&a, &b] {
            fs::write(dir.path().join("config.txt"), vec![0; 530_000]).unwrap();
        }
        let batch = local(a.path(), b.path()).await;
        let pending = Decisions::default();
        let mut seen = false;
        assert!(batch
            .resolve(
                0,
                None,
                Style::default(),
                &pending,
                &mut |phase, bytes, _, conflict| {
                    assert!(conflict.is_none());
                    if phase == "compare" && bytes > 0 {
                        seen = true;
                        return Err("stop".into());
                    }
                    Ok(())
                }
            )
            .await
            .is_err());
        assert!(seen);
        let mut ticket = None;
        assert!(batch
            .resolve(
                0,
                None,
                Style::default(),
                &pending,
                &mut |phase, _, _, conflict| {
                    if let Some(value) = conflict {
                        ticket = Some(value.ticket);
                    }
                    if phase == "poll" && ticket.is_some() {
                        return Err("stop".into());
                    }
                    Ok(())
                }
            )
            .await
            .is_err());
        assert!(pending.answer(&ticket.unwrap(), Choice::Replace).is_err());
        assert!(pending.0.lock().unwrap().is_empty());
    }
    #[tokio::test]
    #[ignore = "requires a disposable Docker OpenSSH server"]
    async fn sftp_conflict_flow_preserves_both_versions_and_verifies_before_publishing() {
        let (_server, session) = crate::session::fixture::disposable_sftp().await;
        let ssh = session.connection.as_ref().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.txt");
        let remote = "/home/tester/config.txt";
        let target = Folder::Remote(session.clone(), "/home/tester".into());
        let original = vec![b'a'; 370_123];
        let updated = vec![b'b'; original.len()];
        fs::write(&path, &original).unwrap();
        let batch = Batch::external(vec![path.clone()], target.clone())
            .await
            .unwrap();
        let pending = Decisions::default();
        let result = batch
            .resolve(
                0,
                None,
                Style::default(),
                &pending,
                &mut |_, _, _, conflict| {
                    assert!(conflict.is_none());
                    Ok(())
                },
            )
            .await
            .unwrap();
        assert!(matches!(result, Resolution::Write { replace: None, .. }));
        batch
            .one(
                0,
                None,
                "config.txt",
                None,
                &mut |_| Ok(()),
                &mut |_| Ok(()),
            )
            .await
            .unwrap();
        let (decision, conflict) = choose(&batch, Style::default(), Choice::Skip)
            .await
            .unwrap();
        assert!(matches!(decision, Resolution::Skip));
        assert!(conflict.identical);
        fs::write(&path, &updated).unwrap();
        let (decision, conflict) = choose(&batch, Style::Underscore, Choice::Duplicate)
            .await
            .unwrap();
        assert!(!conflict.identical);
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        assert_eq!(name, "config_1.txt");
        batch
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(
            ssh.remote_digest("/home/tester/config_1.txt", &mut |_| Ok(()))
                .await
                .unwrap(),
            blake3::hash(&updated)
        );
        let (_, next) = choose(&batch, Style::Underscore, Choice::Skip)
            .await
            .unwrap();
        assert_eq!(next.duplicate_name, "config_2.txt");
        let (decision, _) = choose(&batch, Style::default(), Choice::Replace)
            .await
            .unwrap();
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        let mut copied = 0;
        let mut checked = 0;
        let error = batch
            .one(
                0,
                None,
                &name,
                replace,
                &mut |n| {
                    checked = n;
                    if n > 0 {
                        return Err("verification cancelled".into());
                    }
                    Ok(())
                },
                &mut |n| {
                    copied = n;
                    Ok(())
                },
            )
            .await
            .unwrap_err();
        assert_eq!(error, "verification cancelled");
        assert_eq!(copied, updated.len() as u64);
        assert!(checked > 0);
        assert_eq!(
            ssh.remote_digest(remote, &mut |_| Ok(())).await.unwrap(),
            blake3::hash(&original)
        );
        batch
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(
            ssh.remote_digest(remote, &mut |_| Ok(())).await.unwrap(),
            blake3::hash(&updated)
        );
        let entries = ssh.list(".").await.unwrap();
        assert!(!entries.iter().any(|e| e.name.ends_with(".part")));
        let source = entries
            .into_iter()
            .find(|f| f.name == "config.txt")
            .unwrap();
        let download = Batch {
            origin: Origin::Folder(target),
            target: Folder::Local(dir.path().to_owned()),
            entries: vec![source],
            cutting: None,
        };
        let (decision, conflict) = choose(&download, Style::default(), Choice::Duplicate)
            .await
            .unwrap();
        assert!(conflict.identical);
        let Resolution::Write { name, replace } = decision else {
            panic!()
        };
        assert_eq!(name, "config (1).txt");
        download
            .one(0, None, &name, replace, &mut |_| Ok(()), &mut |_| Ok(()))
            .await
            .unwrap();
        assert_eq!(fs::read(dir.path().join(name)).unwrap(), updated);
        ssh.disconnect().await;
    }
}
