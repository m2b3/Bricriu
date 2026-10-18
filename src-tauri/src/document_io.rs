use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};

static WRITES: Mutex<()> = Mutex::new(());
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, PartialEq)]
pub enum SaveOutcome {
    Saved,
    Conflict(String),
}

pub fn save_checked(path: &Path, body: &str, expected: &str) -> Result<SaveOutcome, String> {
    let _guard = WRITES.lock().map_err(|_| "Document write lock failed.")?;
    let current = fs::read_to_string(path).map_err(|err| format!("Could not read note: {err}"))?;
    if current != expected {
        return Ok(SaveOutcome::Conflict(current));
    }
    staged_write(path, body, Some(expected))
}

pub fn write_atomic(path: &Path, body: &str) -> Result<(), String> {
    let _guard = WRITES.lock().map_err(|_| "Document write lock failed.")?;
    staged_write(path, body, None).map(|_| ())
}

fn staged_write(path: &Path, body: &str, expected: Option<&str>) -> Result<SaveOutcome, String> {
    let parent = path.parent().ok_or("Could not resolve note folder.")?;
    fs::create_dir_all(parent).map_err(|err| format!("Could not create folder: {err}"))?;
    let permissions = match fs::metadata(path) {
        Ok(metadata) => {
            if metadata.permissions().readonly() {
                return Err("The destination is read-only; it was not replaced.".into());
            }
            Some(metadata.permissions())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => return Err(format!("Could not inspect destination: {err}")),
    };
    let (temp, mut file) = loop {
        let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".bricriu-{}-{sequence}.tmp", std::process::id()));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => break (candidate, file),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Could not create temporary note: {err}")),
        }
    };
    let result = (|| {
        if let Some(permissions) = permissions {
            file.set_permissions(permissions)
                .map_err(|err| format!("Could not preserve permissions: {err}"))?;
        }
        file.write_all(body.as_bytes())
            .map_err(|err| format!("Could not write temporary note: {err}"))?;
        file.sync_all()
            .map_err(|err| format!("Could not flush temporary note: {err}"))?;
        drop(file);
        // Recheck after staging, when the original is still intact. This also
        // catches external deletion during a save. Uncooperative external
        // writers can still race the final rename; this is not a filesystem CAS.
        if let Some(expected) = expected {
            let current =
                fs::read_to_string(path).map_err(|err| format!("Could not recheck note: {err}"))?;
            if current != expected {
                return Ok(SaveOutcome::Conflict(current));
            }
        }
        replace_file(&temp, path)?;
        #[cfg(unix)]
        fs::File::open(parent)
            .and_then(|dir| dir.sync_all())
            .map_err(|err| format!("Note replaced, but folder flush failed: {err}"))?;
        Ok(SaveOutcome::Saved)
    })();
    // Never truncate or delete the original if staging/rechecking fails.
    let _ = fs::remove_file(&temp);
    result
}

pub fn write_new(path: &Path, body: &str) -> Result<(), String> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|err| {
            format!("Could not create new note (existing files are never replaced): {err}")
        })?;
    file.write_all(body.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|err| format!("Could not finish new note; keep the editor open: {err}"))
}

pub fn write_unique_copy(path: &Path, body: &str) -> Result<PathBuf, String> {
    let parent = path.parent().ok_or("Could not resolve recovery folder.")?;
    let stem = path
        .file_stem()
        .ok_or("Could not resolve recovery filename.")?
        .to_string_lossy();
    let extension = path.extension().unwrap_or_default().to_string_lossy();
    for index in 0u64.. {
        let candidate = if index == 0 {
            path.to_path_buf()
        } else {
            parent.join(format!("{stem}.{index}.{extension}"))
        };
        let mut file = match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Could not create recovery copy: {err}")),
        };
        file.write_all(body.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|err| {
                format!("Could not finish recovery copy; keep the editor open: {err}")
            })?;
        return Ok(candidate);
    }
    unreachable!()
}

#[cfg(not(windows))]
pub fn replace_file(source: &Path, target: &Path) -> Result<(), String> {
    fs::rename(source, target).map_err(|err| format!("Could not replace note: {err}"))
}

#[cfg(windows)]
pub fn replace_file(source: &Path, target: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let result = unsafe {
        MoveFileExW(
            source.as_ptr(),
            target.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(format!(
            "Could not replace note: {}",
            io::Error::last_os_error()
        ))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "bricriu-io-test-{}-{}",
                std::process::id(),
                TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn parallel_saves_cannot_both_replace_the_same_baseline() {
        let dir = Temp::new();
        let path = dir.0.join("note.md");
        fs::write(&path, "baseline").unwrap();
        let barrier = Arc::new(Barrier::new(3));
        let threads: Vec<_> = ["first", "second"]
            .into_iter()
            .map(|body| {
                let barrier = barrier.clone();
                let path = path.clone();
                std::thread::spawn(move || {
                    barrier.wait();
                    save_checked(&path, body, "baseline").unwrap()
                })
            })
            .collect();
        barrier.wait();
        let results: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(
            results
                .iter()
                .filter(|result| **result == SaveOutcome::Saved)
                .count(),
            1
        );
        assert_eq!(
            results
                .iter()
                .filter(|result| matches!(result, SaveOutcome::Conflict(_)))
                .count(),
            1
        );
    }

    #[test]
    fn changed_or_deleted_files_are_never_overwritten_or_recreated() {
        let dir = Temp::new();
        let path = dir.0.join("note.md");
        fs::write(&path, "outside edits").unwrap();
        assert_eq!(
            save_checked(&path, "local edits", "old").unwrap(),
            SaveOutcome::Conflict("outside edits".into())
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "outside edits");
        fs::remove_file(&path).unwrap();
        assert!(save_checked(&path, "local edits", "old").is_err());
        assert!(!path.exists());
    }

    #[test]
    fn recovery_copies_and_new_notes_never_replace_existing_files() {
        let dir = Temp::new();
        let path = dir.0.join("note.track-merge.md");
        let first = write_unique_copy(&path, "first conflict").unwrap();
        let second = write_unique_copy(&path, "second conflict").unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read_to_string(&first).unwrap(), "first conflict");
        assert_eq!(fs::read_to_string(&second).unwrap(), "second conflict");
        assert!(write_new(&first, "overwrite").is_err());
        assert_eq!(fs::read_to_string(&first).unwrap(), "first conflict");
    }

    #[test]
    fn atomic_write_keeps_the_original_when_replacement_is_invalid() {
        let dir = Temp::new();
        let path = dir.0.join("note.md");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("keep.md"), "keep").unwrap();
        assert!(write_atomic(&path, "new").is_err());
        assert_eq!(fs::read_to_string(path.join("keep.md")).unwrap(), "keep");
    }

    #[cfg(unix)]
    #[test]
    fn replacement_preserves_private_file_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = Temp::new();
        let path = dir.0.join("note.md");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        write_atomic(&path, "new").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}
