use serde::{Deserialize, Serialize};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    collections::BTreeMap,
    env, fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::Command,
};
use zip::{write::SimpleFileOptions, AesMode, CompressionMethod, ZipArchive, ZipWriter};

pub const PASSWORD_REQUIRED: &str = "PRIVATE_VAULT_PASSWORD_REQUIRED:";
const PRIVATE_DIR: &str = ".h";
const BASELINE_DIR: &str = ".horig";
const ARCHIVE_FILE: &str = ".h.zip";
const ARCHIVE_MARKER: &str = ".notesproject-private-marker";
const SETTINGS_FILE: &str = "private-vaults.json";
const VAULT_ID_FILE: &str = ".notesproject/private-vault-id";
const HOOK_MARKER: &str = "# NotesProject private-vault hook";
// These names are private/generated at every depth, independently of a vault's
// current location. The encrypted .h.zip archive deliberately remains trackable.
const PRIVATE_GIT_EXCLUDES: &[&str] = &[
    "# Bricriu private files (all vault locations)",
    ".h/",
    ".horig/",
    ".h.notesproject-new*",
    ".horig.notesproject-new*",
    ".h.zip.notesproject-tmp*",
    "private-vaults.json",
    "**/.notesproject/private-vault-id",
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrivateVaultInfo {
    pub enabled: bool,
    pub archive_updated: bool,
    pub hooks_installed: bool,
    pub message: String,
}

impl PrivateVaultInfo {
    pub fn disabled() -> Self {
        Self {
            enabled: false,
            archive_updated: false,
            hooks_installed: false,
            message: "No private .h vault is configured.".to_string(),
        }
    }

    pub fn pending() -> Self {
        Self {
            enabled: true,
            archive_updated: false,
            hooks_installed: false,
            message: "Private .h is locked.".to_string(),
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PrivateVaultSettings {
    #[serde(default)]
    default_password: Option<String>,
    #[serde(default)]
    vaults: BTreeMap<String, VaultPassword>,
}

#[derive(Deserialize, Serialize)]
struct VaultPassword {
    password: String,
}

pub fn prepare_on_open(
    root: &Path,
    supplied_password: Option<&str>,
    is_git_repo: bool,
) -> Result<PrivateVaultInfo, String> {
    if !private_artifacts_exist(root) {
        return Ok(PrivateVaultInfo::disabled());
    }

    let settings_path = settings_path()?;
    prepare_on_open_with_settings(root, supplied_password, is_git_repo, &settings_path)
}

fn prepare_on_open_with_settings(
    root: &Path,
    supplied_password: Option<&str>,
    is_git_repo: bool,
    settings_path: &Path,
) -> Result<PrivateVaultInfo, String> {
    let stored = read_password(settings_path, root)?;
    let password = supplied_password
        .filter(|password| !password.is_empty())
        .or(stored.as_deref())
        .ok_or_else(|| {
            format!(
                "{PASSWORD_REQUIRED} Enter the password for {}. It will be stored in the local, git-ignored {} file.",
                root.display(),
                SETTINGS_FILE
            )
        })?;

    let private = root.join(PRIVATE_DIR);
    let archive = root.join(ARCHIVE_FILE);
    if private.exists() && !private.is_dir() {
        return Err(format!("{} must be a directory.", private.display()));
    }

    // A new plaintext .h folder does not need an archive round-trip on open.
    // The first checkpoint or commit will create both .h.zip and .horig.
    if private.is_dir() && !archive.exists() {
        write_password(settings_path, root, password)?;
        let (hooks_installed, warnings) =
            configure_git_integration(root, settings_path, is_git_repo)?;
        let mut message =
            "Private .h folder detected. Its encrypted archive will be created at the next checkpoint or commit."
                .to_string();
        append_warnings(&mut message, &warnings);
        return Ok(PrivateVaultInfo {
            enabled: true,
            archive_updated: false,
            hooks_installed,
            message,
        });
    }

    // A missing working directory on startup is normally a closed/cleaned-up
    // private vault, not an instruction to replace the archive with emptiness.
    let archive_updated = if !private.exists() && archive.is_file() {
        false
    } else {
        preserve_plaintext_changes(root, password)?
    };
    if !archive_updated {
        extract_archive_to_working_copies(root, password)?;
    }

    // Migrate a legacy path-keyed password only after successfully opening it.
    write_password(settings_path, root, password)?;

    let (hooks_installed, warnings) = configure_git_integration(root, settings_path, is_git_repo)?;

    let mut message = if archive_updated {
        "Recovered private .h changes, refreshed .h.zip, and opened the private folder.".to_string()
    } else {
        "Opened the encrypted private .h folder.".to_string()
    };
    append_warnings(&mut message, &warnings);

    Ok(PrivateVaultInfo {
        enabled: true,
        archive_updated,
        hooks_installed,
        message,
    })
}

fn configure_git_integration(
    root: &Path,
    settings_path: &Path,
    is_git_repo: bool,
) -> Result<(bool, Vec<String>), String> {
    let mut hooks_installed = false;
    let mut warnings = Vec::new();
    if is_git_repo {
        ensure_local_git_excludes(root)?;
        match install_git_hooks(root, settings_path) {
            Ok(()) => hooks_installed = true,
            Err(err) => warnings.push(err),
        }
    }
    Ok((hooks_installed, warnings))
}

fn append_warnings(message: &mut String, warnings: &[String]) {
    if !warnings.is_empty() {
        message.push(' ');
        message.push_str(&warnings.join(" "));
    }
}

pub fn sync_if_needed(root: &Path) -> Result<bool, String> {
    if !private_artifacts_exist(root) {
        return Ok(false);
    }
    let settings = settings_path()?;
    sync_if_needed_with_settings(root, &settings)
}

fn sync_if_needed_with_settings(root: &Path, settings_path: &Path) -> Result<bool, String> {
    let password = read_password(settings_path, root)?.ok_or_else(|| {
        format!(
            "{PASSWORD_REQUIRED} No password is configured for {} in {}.",
            root.display(),
            settings_path.display()
        )
    })?;
    preserve_plaintext_changes(root, &password)
}

pub fn maybe_run_cli() -> Option<i32> {
    let args = env::args().collect::<Vec<_>>();
    run_cli(&args)
}

fn run_cli(args: &[String]) -> Option<i32> {
    let marker = args
        .iter()
        .position(|arg| arg == "--private-vault-sync" || arg == "--private-vault-sync-relative")?;
    if args.len() != marker + 4 {
        eprintln!("Bricriu private-vault hook received invalid arguments.");
        return Some(2);
    }

    let root = PathBuf::from(&args[marker + 1]);
    let settings = PathBuf::from(&args[marker + 2]);
    let hook = &args[marker + 3];
    let relative = args[marker] == "--private-vault-sync-relative";
    let result = if relative {
        env::current_dir()
            .map_err(|err| format!("Could not locate Git working directory: {err}"))
            .and_then(|cwd| run_relative_hook(&cwd, &root, &settings, hook))
    } else {
        // Old installed hooks still stage the archive themselves.
        sync_if_needed_with_settings(&root, &settings)
    };
    match result {
        Ok(changed) if hook == "pre-push" && changed => {
            eprintln!("Bricriu refreshed .h.zip. Commit the updated archive before pushing.");
            Some(3)
        }
        Ok(_) => Some(0),
        Err(err) => {
            eprintln!("Bricriu private-vault sync failed: {err}");
            Some(2)
        }
    }
}

fn run_relative_hook(
    cwd: &Path,
    relative_vault: &Path,
    settings: &Path,
    hook: &str,
) -> Result<bool, String> {
    if !matches!(hook, "pre-commit" | "pre-push") {
        return Err("Unknown private-vault hook.".to_string());
    }
    if relative_vault
        .components()
        .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
    {
        return Err("Private-vault hook path must be repository-relative.".to_string());
    }
    let repository = git_worktree_root(cwd)?;
    let root = repository.join(relative_vault).canonicalize().map_err(|err| {
        format!("Could not locate private vault; reopen and unlock its new location in Bricriu: {err}")
    })?;
    if !root.starts_with(&repository) || !root.is_dir() {
        return Err("Private-vault hook path must stay inside the repository.".to_string());
    }
    // Compare native, canonical paths here, avoiding shell/Windows path-format
    // differences. A public checkpoint must skip both sync and archive staging.
    let public_root = env::var_os(crate::git_checkpoint::PUBLIC_CHECKPOINT_ROOT)
        .and_then(|path| PathBuf::from(path).canonicalize().ok());
    if hook == "pre-commit" && public_root.as_deref() == Some(root.as_path()) {
        return Ok(false);
    }
    let changed = sync_if_needed_with_settings(&root, &repository.join(settings))?;
    if hook == "pre-commit" {
        let archive = format!(":(literal){}", git_vault_path(&root, ARCHIVE_FILE)?);
        let output = git_command(&repository)
            .args(["add", "-f", "--", &archive])
            .output()
            .map_err(|err| format!("Could not stage private archive: {err}"))?;
        if !output.status.success() {
            return Err(format!(
                "Could not stage private archive: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
    }
    Ok(changed)
}

pub fn is_configured(root: &Path) -> bool {
    private_artifacts_exist(root)
}

fn private_artifacts_exist(root: &Path) -> bool {
    root.join(PRIVATE_DIR).exists()
        || root.join(BASELINE_DIR).exists()
        || root.join(ARCHIVE_FILE).exists()
}

pub fn is_plaintext_relative_path(path: &str) -> bool {
    let normalized = path.trim().replace('\\', "/");
    let normalized = normalized.trim_matches('/');
    normalized == PRIVATE_DIR
        || normalized.starts_with(&format!("{PRIVATE_DIR}/"))
        || normalized == BASELINE_DIR
        || normalized.starts_with(&format!("{BASELINE_DIR}/"))
}

fn preserve_plaintext_changes(root: &Path, password: &str) -> Result<bool, String> {
    let private = root.join(PRIVATE_DIR);
    let baseline = root.join(BASELINE_DIR);
    let archive = root.join(ARCHIVE_FILE);

    if !private.exists() && !baseline.exists() {
        if archive.exists() {
            return Ok(false);
        }
        return Ok(false);
    }

    if private.exists() && !private.is_dir() {
        return Err(format!("{} must be a directory.", private.display()));
    }
    if baseline.exists() && !baseline.is_dir() {
        return Err(format!("{} must be a directory.", baseline.display()));
    }

    let changed = !archive.exists()
        || !private.exists()
        || !baseline.exists()
        || !directories_equal(&private, &baseline)?;
    if !changed {
        return Ok(false);
    }

    // Archive and baseline must describe the same immutable copy. Otherwise an
    // edit during compression could enter .horig without entering the archive.
    let snapshot = unique_temp_dir("notesproject-private-snapshot")?;
    if private.is_dir() {
        if let Err(err) = copy_directory(&private, &snapshot) {
            let _ = fs::remove_dir_all(&snapshot);
            return Err(err);
        }
    }
    let source = snapshot.as_path();
    let temp_archive = unique_sibling_path(root, ".h.zip.notesproject-tmp");
    let result = (|| {
        let previous_archive = if archive.exists() {
            let bytes = fs::read(&archive).map_err(|err| format!("Could not read private archive: {err}"))?;
            let archived = unique_temp_dir("notesproject-private-compare")?;
            let comparison = (|| {
                extract_encrypted_archive(&archive, &archived, password)?;
                let unchanged_archive = baseline.is_dir() && directories_equal(&archived, &baseline)?;
                if !unchanged_archive && !directories_equal(&archived, source)? {
                    return Err("Both the private working copy and encrypted archive may have changed. Synchronization stopped; both versions have been kept. Reconcile them before checkpointing.".to_string());
                }
                Ok(())
            })();
            let _ = fs::remove_dir_all(&archived);
            comparison?;
            Some(bytes)
        } else { None };
        write_encrypted_archive(source, &temp_archive, password)?;
        // Hooks or sync software may have replaced the archive during compression.
        let current_archive = match fs::read(&archive) {
            Ok(bytes) => Some(bytes),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => return Err(format!("Could not recheck private archive: {err}")),
        };
        if current_archive != previous_archive {
            return Err("Private archive changed during synchronization. Both versions have been kept; retry after reconciliation.".to_string());
        }
        replace_file(&temp_archive, &archive)?;
        replace_baseline_from(source, &baseline)
    })();
    let _ = fs::remove_dir_all(&snapshot);
    if result.is_err() {
        let _ = fs::remove_file(&temp_archive);
    }
    result.map(|_| true)
}

fn extract_archive_to_working_copies(root: &Path, password: &str) -> Result<(), String> {
    let archive = root.join(ARCHIVE_FILE);
    if !archive.is_file() {
        return Err(format!(
            "Private archive {} does not exist.",
            archive.display()
        ));
    }

    let extracted = unique_temp_dir("notesproject-private-extract")?;
    let result = (|| {
        extract_encrypted_archive(&archive, &extracted, password)?;
        replace_directory_from(&extracted, &root.join(PRIVATE_DIR))?;
        replace_baseline_from(&extracted, &root.join(BASELINE_DIR))
    })();
    let _ = fs::remove_dir_all(&extracted);
    result
}

fn write_encrypted_archive(
    source: &Path,
    destination: &Path,
    password: &str,
) -> Result<(), String> {
    let file = fs::File::create(destination)
        .map_err(|err| format!("Could not create private archive: {err}"))?;
    let mut writer = ZipWriter::new(file);
    let options = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Deflated)
        .with_aes_encryption(AesMode::Aes256, password);

    writer
        .start_file(ARCHIVE_MARKER, options)
        .map_err(|err| format!("Could not start private archive marker: {err}"))?;
    writer
        .write_all(b"NotesProject private vault v1\n")
        .map_err(|err| format!("Could not write private archive marker: {err}"))?;

    for entry in directory_entries(source)? {
        let name = path_to_zip_name(&entry.relative)?;
        if entry.is_dir {
            writer
                .add_directory(format!("{name}/"), SimpleFileOptions::default())
                .map_err(|err| format!("Could not add private directory to archive: {err}"))?;
            continue;
        }
        writer
            .start_file(name, options)
            .map_err(|err| format!("Could not add private file to archive: {err}"))?;
        let mut input = fs::File::open(&entry.absolute)
            .map_err(|err| format!("Could not read private file: {err}"))?;
        io::copy(&mut input, &mut writer)
            .map_err(|err| format!("Could not compress private file: {err}"))?;
    }

    let finished = writer
        .finish()
        .map_err(|err| format!("Could not finish private archive: {err}"))?;
    finished
        .sync_all()
        .map_err(|err| format!("Could not flush private archive: {err}"))
}

fn extract_encrypted_archive(
    archive_path: &Path,
    destination: &Path,
    password: &str,
) -> Result<(), String> {
    let file = fs::File::open(archive_path)
        .map_err(|err| format!("Could not open private archive: {err}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|err| format!("Could not read private archive: {err}"))?;
    if archive
        .has_overlapping_files()
        .map_err(|err| format!("Could not validate private archive: {err}"))?
    {
        return Err("Private archive contains overlapping entries.".to_string());
    }

    let user_names = archive
        .file_names()
        .filter(|name| name.trim_end_matches('/') != ARCHIVE_MARKER)
        .collect::<Vec<_>>();
    let strip_private_root = !user_names.is_empty()
        && user_names.iter().all(|name| {
            *name == PRIVATE_DIR
                || name
                    .strip_prefix(PRIVATE_DIR)
                    .map(|rest| rest.starts_with('/'))
                    .unwrap_or(false)
        });

    let mut marker_found = false;
    let mut encrypted_payload_found = false;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index_decrypt(index, password.as_bytes())
            .map_err(|_| {
                format!(
                    "{PASSWORD_REQUIRED} The private-vault password is incorrect or the archive is damaged."
                )
            })?;
        let mut relative = entry
            .enclosed_name()
            .ok_or_else(|| "Private archive contains an unsafe path.".to_string())?;
        validate_archive_relative_path(&relative)?;
        if strip_private_root && relative != Path::new(ARCHIVE_MARKER) {
            relative = relative
                .strip_prefix(PRIVATE_DIR)
                .map_err(|_| "Private archive contains an inconsistent root.".to_string())?
                .to_path_buf();
            if relative.as_os_str().is_empty() {
                continue;
            }
        }
        if relative == Path::new(ARCHIVE_MARKER) {
            if !entry.encrypted() {
                return Err("The private archive marker must be encrypted.".to_string());
            }
            let mut marker = String::new();
            entry.read_to_string(&mut marker).map_err(|_| {
                format!("{PASSWORD_REQUIRED} Could not decrypt the private archive.")
            })?;
            if marker != "NotesProject private vault v1\n" {
                return Err(format!(
                    "{PASSWORD_REQUIRED} The private-vault password is incorrect or the archive is damaged."
                ));
            }
            marker_found = true;
            continue;
        }

        let output = destination.join(&relative);
        if entry.is_symlink() {
            return Err("Private archive may not contain symbolic links.".to_string());
        }
        if entry.is_dir() {
            fs::create_dir_all(&output)
                .map_err(|err| format!("Could not create private directory: {err}"))?;
        } else if entry.is_file() {
            if !entry.encrypted() {
                return Err("Every private archive file must be encrypted.".to_string());
            }
            encrypted_payload_found = true;
            if let Some(parent) = output.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("Could not create private directory: {err}"))?;
            }
            let mut output_file = fs::File::create(&output)
                .map_err(|err| format!("Could not create private file: {err}"))?;
            io::copy(&mut entry, &mut output_file).map_err(|_| {
                format!(
                    "{PASSWORD_REQUIRED} The private-vault password is incorrect or the archive is damaged."
                )
            })?;
        } else {
            return Err("Private archive contains an unsupported entry type.".to_string());
        }
    }

    if !marker_found && !encrypted_payload_found {
        return Err(
            "Private archive has no encrypted files and no recognized private-vault marker."
                .to_string(),
        );
    }
    Ok(())
}

#[derive(Debug)]
struct DirectoryEntry {
    relative: PathBuf,
    absolute: PathBuf,
    is_dir: bool,
}

fn directory_entries(root: &Path) -> Result<Vec<DirectoryEntry>, String> {
    if !root.is_dir() {
        return Err(format!("Private folder {} is missing.", root.display()));
    }
    let mut pending = vec![root.to_path_buf()];
    let mut entries = Vec::new();
    while let Some(directory) = pending.pop() {
        let children = fs::read_dir(&directory)
            .map_err(|err| format!("Could not read private folder: {err}"))?;
        for child in children {
            let child = child.map_err(|err| format!("Could not read private entry: {err}"))?;
            let kind = child
                .file_type()
                .map_err(|err| format!("Could not inspect private entry: {err}"))?;
            if kind.is_symlink() {
                return Err(format!(
                    "Private folder may not contain symbolic links: {}",
                    child.path().display()
                ));
            }
            let absolute = child.path();
            let relative = absolute
                .strip_prefix(root)
                .map_err(|_| "Private path escaped its root.".to_string())?
                .to_path_buf();
            if kind.is_dir() {
                pending.push(absolute.clone());
                entries.push(DirectoryEntry {
                    relative,
                    absolute,
                    is_dir: true,
                });
            } else if kind.is_file() {
                entries.push(DirectoryEntry {
                    relative,
                    absolute,
                    is_dir: false,
                });
            } else {
                return Err("Private folder contains an unsupported entry type.".to_string());
            }
        }
    }
    entries.sort_by(|a, b| a.relative.cmp(&b.relative));
    Ok(entries)
}

fn directories_equal(left: &Path, right: &Path) -> Result<bool, String> {
    if !left.is_dir() || !right.is_dir() {
        return Ok(false);
    }
    let left_entries = directory_entries(left)?;
    let right_entries = directory_entries(right)?;
    if left_entries.len() != right_entries.len() {
        return Ok(false);
    }
    for (left_entry, right_entry) in left_entries.iter().zip(right_entries.iter()) {
        if left_entry.relative != right_entry.relative || left_entry.is_dir != right_entry.is_dir {
            return Ok(false);
        }
        if !left_entry.is_dir && !files_equal(&left_entry.absolute, &right_entry.absolute)? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn files_equal(left: &Path, right: &Path) -> Result<bool, String> {
    let left_meta =
        fs::metadata(left).map_err(|err| format!("Could not inspect private file: {err}"))?;
    let right_meta =
        fs::metadata(right).map_err(|err| format!("Could not inspect baseline file: {err}"))?;
    if left_meta.len() != right_meta.len() {
        return Ok(false);
    }
    let mut left_file =
        fs::File::open(left).map_err(|err| format!("Could not read private file: {err}"))?;
    let mut right_file =
        fs::File::open(right).map_err(|err| format!("Could not read baseline file: {err}"))?;
    let mut left_buffer = [0_u8; 64 * 1024];
    let mut right_buffer = [0_u8; 64 * 1024];
    loop {
        let left_read = left_file
            .read(&mut left_buffer)
            .map_err(|err| format!("Could not compare private file: {err}"))?;
        let right_read = right_file
            .read(&mut right_buffer)
            .map_err(|err| format!("Could not compare baseline file: {err}"))?;
        if left_read != right_read || left_buffer[..left_read] != right_buffer[..right_read] {
            return Ok(false);
        }
        if left_read == 0 {
            return Ok(true);
        }
    }
}

fn replace_baseline_from(source: &Path, baseline: &Path) -> Result<(), String> {
    replace_directory_from(source, baseline)
}

fn replace_directory_from(source: &Path, destination: &Path) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| "Could not resolve private folder parent.".to_string())?;
    let name = destination
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("private");
    let staged = unique_sibling_path(parent, &format!("{name}.notesproject-new"));
    copy_directory(source, &staged)?;

    install_staged_directory(&staged, destination)
}

fn install_staged_directory(staged: &Path, destination: &Path) -> Result<(), String> {
    let parent = destination.parent().ok_or("Could not resolve private folder parent.")?;
    let name = destination.file_name().and_then(|name| name.to_str()).unwrap_or("private");
    // Keep the previous directory until the replacement has actually succeeded.
    // This prefix remains covered by the existing private Git exclusions.
    let backup = unique_sibling_path(parent, &format!("{name}.notesproject-new-backup"));
    let had_previous = destination.exists();
    if had_previous {
        fs::rename(destination, &backup).map_err(|err| format!("Could not preserve previous private folder: {err}"))?;
    }
    if let Err(err) = fs::rename(staged, destination) {
        if had_previous {
            fs::rename(&backup, destination).map_err(|restore| format!(
                "Could not install private folder: {err}. Previous copy is preserved at {} but restoring it failed: {restore}", backup.display()
            ))?;
        }
        return Err(format!("Could not install private folder; previous copy preserved: {err}"));
    }
    if had_previous { let _ = fs::remove_dir_all(&backup); }
    Ok(())
}

fn copy_directory(source: &Path, destination: &Path) -> Result<(), String> {
    fs::create_dir_all(destination)
        .map_err(|err| format!("Could not create private folder copy: {err}"))?;
    for entry in directory_entries(source)? {
        let target = destination.join(&entry.relative);
        if entry.is_dir {
            fs::create_dir_all(&target)
                .map_err(|err| format!("Could not copy private directory: {err}"))?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)
                    .map_err(|err| format!("Could not copy private directory: {err}"))?;
            }
            fs::copy(&entry.absolute, &target)
                .map_err(|err| format!("Could not copy private file: {err}"))?;
        }
    }
    Ok(())
}

fn validate_archive_relative_path(path: &Path) -> Result<(), String> {
    for component in path.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("Private archive contains an unsafe path.".to_string())
            }
        }
    }
    Ok(())
}

fn path_to_zip_name(path: &Path) -> Result<String, String> {
    let mut parts = Vec::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return Err("Private folder contains an unsafe path.".to_string());
        };
        let part = part
            .to_str()
            .ok_or_else(|| "Private filenames must be valid UTF-8.".to_string())?;
        parts.push(part);
    }
    Ok(parts.join("/"))
}

fn replace_file(source: &Path, destination: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let source = source
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let destination = destination
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect::<Vec<_>>();
        let ok = unsafe {
            MoveFileExW(
                source.as_ptr(),
                destination.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            return Err(format!(
                "Could not replace private archive: {}",
                io::Error::last_os_error()
            ));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        fs::rename(source, destination)
            .map_err(|err| format!("Could not replace private archive: {err}"))
    }
}

fn settings_path() -> Result<PathBuf, String> {
    let current =
        env::current_dir().map_err(|err| format!("Could not locate private settings: {err}"))?;
    if current.join("package.json").is_file() {
        return Ok(current.join(SETTINGS_FILE));
    }
    if let Some(parent) = current.parent() {
        if parent.join("package.json").is_file() {
            return Ok(parent.join(SETTINGS_FILE));
        }
    }
    Ok(current.join(SETTINGS_FILE))
}

fn read_password(settings_path: &Path, root: &Path) -> Result<Option<String>, String> {
    if !settings_path.exists() {
        return Ok(None);
    }
    let raw = fs::read_to_string(settings_path)
        .map_err(|err| format!("Could not read {}: {err}", settings_path.display()))?;
    let settings = serde_json::from_str::<PrivateVaultSettings>(&raw)
        .map_err(|err| format!("Could not parse {}: {err}", settings_path.display()))?;
    let id_key = read_vault_id(root)?.map(|id| format!("id:{id}"));
    Ok(id_key
        .as_ref()
        .and_then(|key| settings.vaults.get(key))
        .or_else(|| settings.vaults.get(&vault_key(root)))
        .map(|entry| entry.password.clone())
        .or(settings.default_password)
        .filter(|password| !password.is_empty()))
}

fn write_password(settings_path: &Path, root: &Path, password: &str) -> Result<(), String> {
    let mut settings = if settings_path.exists() {
        let raw = fs::read_to_string(settings_path)
            .map_err(|err| format!("Could not read {}: {err}", settings_path.display()))?;
        serde_json::from_str::<PrivateVaultSettings>(&raw)
            .map_err(|err| format!("Could not parse {}: {err}", settings_path.display()))?
    } else {
        PrivateVaultSettings::default()
    };
    let key = format!("id:{}", ensure_vault_id(root)?);
    if settings
        .vaults
        .get(&key)
        .map(|entry| entry.password.as_str())
        == Some(password)
    {
        return Ok(());
    }
    settings.vaults.insert(
        key,
        VaultPassword {
            password: password.to_string(),
        },
    );
    let payload = serde_json::to_string_pretty(&settings)
        .map_err(|err| format!("Could not serialize private settings: {err}"))?;
    fs::write(settings_path, format!("{payload}\n"))
        .map_err(|err| format!("Could not write {}: {err}", settings_path.display()))?;
    restrict_settings_permissions(settings_path)
}

fn read_vault_id(root: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(root.join(VAULT_ID_FILE)) {
        Ok(value) => {
            let id = value.trim();
            if id.is_empty()
                || id.len() > 100
                || !id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
            {
                return Err("Invalid local private-vault identifier.".to_string());
            }
            Ok(Some(id.to_string()))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!(
            "Could not read local private-vault identifier: {err}"
        )),
    }
}

fn ensure_vault_id(root: &Path) -> Result<String, String> {
    if let Some(id) = read_vault_id(root)? {
        return Ok(id);
    }
    // An opaque local identifier, never a password or an encryption key.
    // Exclude it before writing it so ordinary Git staging leaves it local.
    if git_worktree_root(root).is_ok() {
        ensure_local_git_excludes(root)?;
    }
    let path = root.join(VAULT_ID_FILE);
    fs::create_dir_all(path.parent().unwrap())
        .map_err(|err| format!("Could not create vault metadata directory: {err}"))?;
    let id = format!("{:x}-{:x}", timestamp(), std::process::id());
    let mut file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
            return read_vault_id(root)?
                .ok_or("Missing local private-vault identifier.".to_string());
        }
        Err(err) => {
            return Err(format!(
                "Could not create local private-vault identifier: {err}"
            ))
        }
    };
    writeln!(file, "{id}")
        .and_then(|_| file.sync_all())
        .map_err(|err| format!("Could not write local private-vault identifier: {err}"))?;
    Ok(id)
}

#[cfg(unix)]
fn restrict_settings_permissions(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600))
        .map_err(|err| format!("Could not restrict private settings permissions: {err}"))
}

#[cfg(not(unix))]
fn restrict_settings_permissions(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn vault_key(root: &Path) -> String {
    let value = root.to_string_lossy().replace('\\', "/");
    #[cfg(windows)]
    {
        value.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        value
    }
}

fn ensure_local_git_excludes(root: &Path) -> Result<(), String> {
    let git_dir = git_path(root, ".")?;
    let info = git_dir.join("info");
    fs::create_dir_all(&info)
        .map_err(|err| format!("Could not create Git info directory: {err}"))?;
    let exclude = info.join("exclude");
    let existing = fs::read_to_string(&exclude).unwrap_or_default();
    let required = PRIVATE_GIT_EXCLUDES;
    if required
        .iter()
        .all(|line| existing.lines().any(|item| item == *line))
    {
        return Ok(());
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude)
        .map_err(|err| format!("Could not update Git exclude file: {err}"))?;
    if !existing.is_empty() && !existing.ends_with('\n') {
        writeln!(file).map_err(|err| format!("Could not update Git exclude file: {err}"))?;
    }
    for line in required {
        if !existing.lines().any(|item| item == *line) {
            writeln!(file, "{line}")
                .map_err(|err| format!("Could not update Git exclude file: {err}"))?;
        }
    }
    Ok(())
}

fn install_git_hooks(root: &Path, settings_path: &Path) -> Result<(), String> {
    let configured_hooks = git_command(root)
        .args(["config", "--get", "core.hooksPath"])
        .output()
        .map_err(|err| format!("Could not inspect Git hook configuration: {err}"))?;
    if configured_hooks.status.success()
        && !String::from_utf8_lossy(&configured_hooks.stdout)
            .trim()
            .is_empty()
    {
        return Err(
            "Git core.hooksPath is already configured; Bricriu left it untouched, so command-line commits and pushes need equivalent private-vault hooks there."
                .to_string(),
        );
    }

    let hooks = git_path(root, "hooks")?;
    fs::create_dir_all(&hooks)
        .map_err(|err| format!("Could not create Git hooks folder: {err}"))?;
    let executable = env::current_exe()
        .map_err(|err| format!("Could not locate the Bricriu executable: {err}"))?;
    install_hook(&hooks, "pre-commit", root, settings_path, &executable)?;
    install_hook(&hooks, "pre-push", root, settings_path, &executable)
}

// Older installed wrappers always synchronize .h and force-add .h.zip. Upgrade
// only this vault's generated action, retaining any user's preceding hook.
pub fn prepare_public_checkpoint(root: &Path) -> Result<(), String> {
    let hook = git_path(root, "hooks/pre-commit")?;
    if !hook.is_file() {
        return Ok(());
    }
    let bytes =
        fs::read(&hook).map_err(|err| format!("Could not read private-vault hook: {err}"))?;
    let Ok(body) = String::from_utf8(bytes) else {
        // A user's binary hook is not one of our shell wrappers.
        return Ok(());
    };
    if !body.contains(HOOK_MARKER) || body.contains(crate::git_checkpoint::PUBLIC_CHECKPOINT_ROOT) {
        return Ok(());
    }
    let needle = format!("--private-vault-sync {} ", shell_quote(root));
    let Some(sync_offset) = body.find(&needle) else {
        return Ok(());
    };
    let start = body[..sync_offset]
        .rfind('\n')
        .map_or(0, |offset| offset + 1);
    let updated = format!(
        "{}{}",
        &body[..start],
        public_checkpoint_guard(root, &body[start..])
    );
    let parent = hook
        .parent()
        .ok_or("Could not locate private-vault hook folder.")?;
    let temporary = unique_sibling_path(parent, ".pre-commit.notesproject-tmp");
    fs::write(&temporary, updated)
        .map_err(|err| format!("Could not update private-vault hook: {err}"))?;
    if let Err(err) = make_executable(&temporary).and_then(|_| replace_file(&temporary, &hook)) {
        let _ = fs::remove_file(&temporary);
        return Err(err);
    }
    Ok(())
}

fn public_checkpoint_guard(root: &Path, action: &str) -> String {
    format!(
        "if [ \"${{{}:-}}\" != {} ]; then\n{}\nfi\n",
        crate::git_checkpoint::PUBLIC_CHECKPOINT_ROOT,
        shell_quote(root),
        action.trim_end()
    )
}

fn install_hook(
    hooks: &Path,
    name: &str,
    root: &Path,
    settings_path: &Path,
    executable: &Path,
) -> Result<(), String> {
    let repository = git_worktree_root(root)?;
    let prefix = git_vault_prefix(root)?;
    // Settings/executable paths outside the repository refer to the local app
    // installation. Paths inside it should follow a move of the repository.
    let portable_path = |path: &Path| -> Result<PathBuf, String> {
        let absolute = std::path::absolute(path)
            .map_err(|err| format!("Could not resolve private hook path: {err}"))?;
        // Match the canonical worktree spelling, including Windows drive/UNC
        // prefixes. Settings need not exist yet, but their parent must exist.
        let absolute = match absolute.canonicalize() {
            Ok(path) => path,
            Err(err) if err.kind() == io::ErrorKind::NotFound => absolute
                .parent()
                .ok_or("Private hook path has no parent.".to_string())?
                .canonicalize()
                .map_err(|err| format!("Could not resolve private hook directory: {err}"))?
                .join(
                    absolute
                        .file_name()
                        .ok_or("Private hook path has no filename.".to_string())?,
                ),
            Err(err) => return Err(format!("Could not resolve private hook path: {err}")),
        };
        Ok(absolute
            .strip_prefix(&repository)
            .unwrap_or(&absolute)
            .to_path_buf())
    };
    let executable = portable_path(executable)?;
    let executable_arg = if executable.is_relative() {
        hook_path_quote(&Path::new(".").join(&executable))
    } else {
        hook_path_quote(&executable)
    };
    let sync = format!(
        "{} --private-vault-sync-relative {} {} {}",
        executable_arg,
        shell_quote_value(if prefix.is_empty() { "." } else { &prefix }),
        hook_path_quote(&portable_path(settings_path)?),
        name
    );
    let hook = hooks.join(name);
    let backup = hooks.join(format!("{name}.notesproject-existing"));
    let mut preserved_existing = false;
    if hook.exists() {
        let existing = fs::read_to_string(&hook).unwrap_or_default();
        if !existing.contains(HOOK_MARKER) {
            if backup.exists() {
                return Err(format!(
                    "Could not install the {name} hook because both it and its compatibility backup already exist."
                ));
            }
            fs::rename(&hook, &backup)
                .map_err(|err| format!("Could not preserve existing {name} hook: {err}"))?;
            preserved_existing = true;
        }
    }

    let original = if backup.exists() {
        format!(
            "\"$(dirname \"$0\")/{}\" \"$@\" || exit $?\n",
            backup
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or_default()
        )
    } else {
        String::new()
    };
    // Git invokes these hooks from the worktree root. The Rust command resolves
    // that root at runtime and owns sync, public-checkpoint skipping and staging.
    let body = format!("#!/bin/sh\n{HOOK_MARKER}\n{original}{sync} || exit $?\n");
    let temporary = unique_sibling_path(hooks, &format!(".{name}.notesproject-tmp"));
    if let Err(err) = fs::write(&temporary, body) {
        if preserved_existing && !hook.exists() {
            let _ = fs::rename(&backup, &hook);
        }
        return Err(format!("Could not write {name} hook: {err}"));
    }
    if let Err(err) = make_executable(&temporary).and_then(|_| replace_file(&temporary, &hook)) {
        let _ = fs::remove_file(&temporary);
        if preserved_existing && !hook.exists() {
            let _ = fs::rename(&backup, &hook);
        }
        return Err(err);
    }
    Ok(())
}

fn git_path(root: &Path, name: &str) -> Result<PathBuf, String> {
    let output = git_command(root)
        .args(["rev-parse", "--git-path", name])
        .output()
        .map_err(|err| format!("Could not locate Git metadata: {err}"))?;
    if !output.status.success() {
        return Err("Could not locate Git metadata for private-vault hooks.".to_string());
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let path = PathBuf::from(value);
    Ok(if path.is_absolute() {
        path
    } else {
        root.join(path)
    })
}

fn git_worktree_root(root: &Path) -> Result<PathBuf, String> {
    let output = git_command(root)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .map_err(|err| format!("Could not locate Git worktree: {err}"))?;
    if !output.status.success() {
        return Err("Could not locate Git worktree for private-vault paths.".to_string());
    }
    PathBuf::from(String::from_utf8_lossy(&output.stdout).trim().to_string())
        .canonicalize()
        .map_err(|err| format!("Could not resolve Git worktree: {err}"))
}

fn git_vault_prefix(root: &Path) -> Result<String, String> {
    let worktree = git_worktree_root(root)?;
    let vault = root
        .canonicalize()
        .map_err(|err| format!("Could not resolve vault path: {err}"))?;
    let relative = vault
        .strip_prefix(&worktree)
        .map_err(|_| "Vault is outside its detected Git worktree.".to_string())?;
    path_to_zip_name(relative)
}

fn git_vault_path(root: &Path, name: &str) -> Result<String, String> {
    let prefix = git_vault_prefix(root)?;
    Ok(if prefix.is_empty() {
        name.to_string()
    } else {
        format!("{prefix}/{name}")
    })
}

fn git_command(root: &Path) -> Command {
    let mut command = Command::new("git");
    command.current_dir(root);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

#[cfg(unix)]
fn make_executable(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let mut permissions = fs::metadata(path)
        .map_err(|err| format!("Could not inspect Git hook: {err}"))?
        .permissions();
    permissions.set_mode(permissions.mode() | 0o111);
    fs::set_permissions(path, permissions)
        .map_err(|err| format!("Could not make Git hook executable: {err}"))
}

#[cfg(not(unix))]
fn make_executable(_path: &Path) -> Result<(), String> {
    Ok(())
}

fn shell_quote(path: &Path) -> String {
    shell_quote_value(&path.to_string_lossy())
}

fn hook_path_quote(path: &Path) -> String {
    let value = path.to_string_lossy();
    #[cfg(windows)]
    let value = {
        let value = value.replace('\\', "/");
        if let Some(unc) = value.strip_prefix("//?/UNC/") {
            format!("//{unc}")
        } else {
            value.strip_prefix("//?/").unwrap_or(&value).to_string()
        }
    };
    shell_quote_value(&value)
}

fn shell_quote_value(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn unique_temp_dir(prefix: &str) -> Result<PathBuf, String> {
    let base = env::temp_dir();
    for counter in 0..1000_u32 {
        let candidate = base.join(format!(
            "{prefix}-{}-{}-{counter}",
            std::process::id(),
            timestamp()
        ));
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        match builder.create(&candidate) {
            Ok(()) => return Ok(candidate),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Could not create private temporary folder: {err}")),
        }
    }
    Err("Could not allocate a private temporary folder.".to_string())
}

fn unique_sibling_path(parent: &Path, prefix: &str) -> PathBuf {
    for counter in 0..1000_u32 {
        let candidate = parent.join(format!("{prefix}-{}-{counter}", timestamp()));
        if !candidate.exists() {
            return candidate;
        }
    }
    parent.join(format!("{prefix}-fallback"))
}

fn timestamp() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real Git hooks invoke this small shim, which runs our actual CLI handler
    // in a child test process without starting a Tauri window.
    fn hook_executable(root: &Path) -> PathBuf {
        let path = root.join("private-hook-test.sh");
        fs::write(&path, format!(
            "#!/bin/sh\nexport BRICRIU_TEST_HOOK_FLAG=\"$1\" BRICRIU_TEST_HOOK_VAULT=\"$2\" BRICRIU_TEST_HOOK_SETTINGS=\"$3\" BRICRIU_TEST_HOOK_NAME=\"$4\"\nexec {} --exact private_vault::tests::hook_cli_process --nocapture\n",
            hook_path_quote(&env::current_exe().unwrap())
        )).unwrap();
        make_executable(&path).unwrap();
        path
    }

    #[test]
    fn hook_cli_process() {
        let Ok(flag) = env::var("BRICRIU_TEST_HOOK_FLAG") else {
            return;
        };
        let args = vec![
            "bricriu-test".to_string(),
            flag,
            env::var("BRICRIU_TEST_HOOK_VAULT").unwrap(),
            env::var("BRICRIU_TEST_HOOK_SETTINGS").unwrap(),
            env::var("BRICRIU_TEST_HOOK_NAME").unwrap(),
        ];
        std::process::exit(run_cli(&args).unwrap());
    }

    fn git(root: &Path, args: &[&str]) -> String {
        let output = git_command(root).args(args).output().unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    fn init_git(root: &Path) {
        git(root, &["init", "-b", "inuse"]);
        git(root, &["config", "user.name", "Private Vault Test"]);
        git(root, &["config", "user.email", "private@example.invalid"]);
        git(root, &["config", "commit.gpgSign", "false"]);
    }

    fn test_root(name: &str) -> PathBuf {
        let path = env::temp_dir().join(format!(
            "notesproject-private-test-{name}-{}-{}",
            std::process::id(),
            timestamp()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn encrypted_archive_round_trip_and_wrong_password() {
        let root = test_root("round-trip");
        let source = root.join(PRIVATE_DIR);
        fs::create_dir_all(source.join("nested/empty")).unwrap();
        fs::write(source.join("secret.md"), "top secret\n").unwrap();
        fs::write(source.join("nested/note.md"), "nested\n").unwrap();
        let archive = root.join(ARCHIVE_FILE);

        write_encrypted_archive(&source, &archive, "correct horse battery staple").unwrap();
        let extracted = root.join("extracted");
        fs::create_dir(&extracted).unwrap();
        extract_encrypted_archive(&archive, &extracted, "correct horse battery staple").unwrap();
        assert!(directories_equal(&source, &extracted).unwrap());

        let wrong = root.join("wrong");
        fs::create_dir(&wrong).unwrap();
        assert!(extract_encrypted_archive(&archive, &wrong, "wrong password").is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn accepts_encrypted_zip_with_h_as_its_root_folder() {
        let root = test_root("external-root");
        let archive_path = root.join(ARCHIVE_FILE);
        let file = fs::File::create(&archive_path).unwrap();
        let mut archive = ZipWriter::new(file);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .with_aes_encryption(AesMode::Aes256, "external password");
        archive.start_file(".h/secret.md", options).unwrap();
        archive.write_all(b"external secret").unwrap();
        archive.finish().unwrap();

        let extracted = root.join("extracted");
        fs::create_dir(&extracted).unwrap();
        extract_encrypted_archive(&archive_path, &extracted, "external password").unwrap();
        assert_eq!(
            fs::read_to_string(extracted.join("secret.md")).unwrap(),
            "external secret"
        );
        assert!(!extracted.join(PRIVATE_DIR).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn sync_only_rewrites_when_working_copy_deviates() {
        let root = test_root("sync");
        let private = root.join(PRIVATE_DIR);
        fs::create_dir(&private).unwrap();
        fs::write(private.join("secret.md"), "v1").unwrap();

        assert!(preserve_plaintext_changes(&root, "test password").unwrap());
        assert!(!preserve_plaintext_changes(&root, "test password").unwrap());
        fs::write(private.join("secret.md"), "v2").unwrap();
        assert!(preserve_plaintext_changes(&root, "test password").unwrap());
        assert_eq!(
            fs::read_to_string(root.join(BASELINE_DIR).join("secret.md")).unwrap(),
            "v2"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn conflicting_private_archive_and_working_edits_are_both_preserved() {
        let root = test_root("two-writers");
        let private = root.join(PRIVATE_DIR);
        fs::create_dir(&private).unwrap();
        fs::write(private.join("secret.md"), "baseline").unwrap();
        preserve_plaintext_changes(&root, "password").unwrap();
        let external = root.join("external-copy");
        fs::create_dir(&external).unwrap();
        fs::write(external.join("secret.md"), "remote changes").unwrap();
        write_encrypted_archive(&external, &root.join(ARCHIVE_FILE), "password").unwrap();
        let archive = fs::read(root.join(ARCHIVE_FILE)).unwrap();
        fs::write(private.join("secret.md"), "local changes").unwrap();
        assert!(preserve_plaintext_changes(&root, "password").unwrap_err().contains("both versions"));
        assert_eq!(fs::read(root.join(ARCHIVE_FILE)).unwrap(), archive);
        assert_eq!(fs::read_to_string(private.join("secret.md")).unwrap(), "local changes");
        assert_eq!(fs::read_to_string(root.join(BASELINE_DIR).join("secret.md")).unwrap(), "baseline");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_private_directory_install_restores_the_previous_copy() {
        let root = test_root("directory-rollback");
        let private = root.join(PRIVATE_DIR);
        fs::create_dir(&private).unwrap();
        fs::write(private.join("secret.md"), "keep this").unwrap();
        assert!(install_staged_directory(&root.join("missing-stage"), &private).is_err());
        assert_eq!(fs::read_to_string(private.join("secret.md")).unwrap(), "keep this");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn opening_a_new_private_folder_defers_archive_until_sync() {
        let root = test_root("deferred-first-archive");
        let private = root.join(PRIVATE_DIR);
        fs::create_dir(&private).unwrap();
        fs::write(private.join("secret.md"), "new private note").unwrap();
        let settings = root.join("test-private-vaults.json");

        let info =
            prepare_on_open_with_settings(&root, Some("test password"), false, &settings).unwrap();
        assert!(info.enabled);
        assert!(!info.archive_updated);
        assert!(!root.join(ARCHIVE_FILE).exists());
        assert!(!root.join(BASELINE_DIR).exists());
        assert_eq!(
            fs::read_to_string(private.join("secret.md")).unwrap(),
            "new private note"
        );

        assert!(sync_if_needed_with_settings(&root, &settings).unwrap());
        assert!(root.join(ARCHIVE_FILE).is_file());
        assert!(root.join(BASELINE_DIR).is_dir());
        assert_eq!(
            fs::read_to_string(root.join(BASELINE_DIR).join("secret.md")).unwrap(),
            "new private note"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn directory_comparison_includes_empty_directories() {
        let root = test_root("compare");
        let left = root.join("left");
        let right = root.join("right");
        fs::create_dir_all(left.join("empty")).unwrap();
        fs::create_dir_all(&right).unwrap();
        assert!(!directories_equal(&left, &right).unwrap());
        fs::create_dir(right.join("empty")).unwrap();
        assert!(directories_equal(&left, &right).unwrap());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn installs_hooks_and_preserves_an_existing_hook() {
        let root = test_root("hooks");
        let initialized = Command::new("git")
            .current_dir(&root)
            .arg("init")
            .output()
            .unwrap();
        assert!(initialized.status.success());
        let hooks = git_path(&root, "hooks").unwrap();
        fs::create_dir_all(&hooks).unwrap();
        let original = hooks.join("pre-commit");
        fs::write(&original, "#!/bin/sh\necho original\n").unwrap();
        let settings = root.join("test-private-vaults.json");

        install_git_hooks(&root, &settings).unwrap();
        assert_eq!(
            fs::read_to_string(hooks.join("pre-commit.notesproject-existing")).unwrap(),
            "#!/bin/sh\necho original\n"
        );
        let wrapper = fs::read_to_string(&original).unwrap();
        assert!(wrapper.contains(HOOK_MARKER));
        assert!(wrapper.contains("--private-vault-sync-relative '.'"));
        assert!(fs::read_to_string(hooks.join("pre-push"))
            .unwrap()
            .contains("pre-push"));

        install_git_hooks(&root, &settings).unwrap();
        assert_eq!(
            fs::read_to_string(hooks.join("pre-commit.notesproject-existing")).unwrap(),
            "#!/bin/sh\necho original\n"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn public_checkpoint_skips_only_private_sync_in_new_and_legacy_hooks() {
        for legacy in [false, true] {
            let root = test_root(if legacy {
                "public-legacy-hook"
            } else {
                "public-hook"
            });
            let git = |args: &[&str]| {
                let output = git_command(&root).args(args).output().unwrap();
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                output
            };
            git(&["init"]);
            git(&["config", "user.name", "Checkpoint Test"]);
            git(&["config", "user.email", "checkpoint@example.invalid"]);
            git(&["config", "commit.gpgSign", "false"]);
            git(&["config", "core.hooksPath", ".git/hooks"]);
            fs::write(root.join("public.md"), "public").unwrap();
            fs::create_dir(root.join(".h")).unwrap();
            fs::write(root.join(".h/secret.md"), "private").unwrap();
            let hooks = git_path(&root, "hooks").unwrap();
            let original = hooks.join("pre-commit");
            let user_hook = "#!/bin/sh\nprintf ran > .git/user-hook-ran\n";
            fs::write(&original, user_hook).unwrap();
            make_executable(&original).unwrap();
            install_hook(
                &hooks,
                "pre-commit",
                &root,
                &root.join("missing-passwords.json"),
                &hook_executable(&root),
            )
            .unwrap();
            if legacy {
                let body = format!(
                    "#!/bin/sh\n{HOOK_MARKER}\n\"$(dirname \"$0\")/pre-commit.notesproject-existing\" \"$@\" || exit $?\n{} --private-vault-sync {} {} pre-commit || exit $?\ngit add -f -- '.h.zip' || exit $?\n",
                    shell_quote(&root.join("private-sync-must-not-run")),
                    shell_quote(&root), shell_quote(&root.join("missing-passwords.json"))
                );
                fs::write(&original, body).unwrap();
            }
            prepare_public_checkpoint(&root).unwrap();
            assert!(crate::git_checkpoint::checkpoint_public(&root).unwrap());
            assert_eq!(
                fs::read_to_string(root.join(".git/user-hook-ran")).unwrap(),
                "ran"
            );
            assert!(!root.join(".h.zip").exists());
            assert_eq!(
                fs::read_to_string(hooks.join("pre-commit.notesproject-existing")).unwrap(),
                user_hook
            );
            // Ordinary commits must still attempt the private sync.
            let normal = git_command(&root)
                .args(["commit", "--allow-empty", "-m", "normal"])
                .output()
                .unwrap();
            assert!(!normal.status.success());
            let head = git(&["rev-parse", "HEAD"]).stdout;
            fs::write(
                hooks.join("pre-commit.notesproject-existing"),
                "#!/bin/sh\nexit 23\n",
            )
            .unwrap();
            fs::write(root.join("public.md"), "changed public note").unwrap();
            assert!(crate::git_checkpoint::checkpoint_public(&root).is_err());
            assert_eq!(git(&["rev-parse", "HEAD"]).stdout, head);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn nested_vault_uses_repository_relative_git_paths() {
        let repository = test_root("nested-git-paths");
        let vault = repository.join("mydocs");
        fs::create_dir(&vault).unwrap();
        let initialized = Command::new("git")
            .current_dir(&repository)
            .arg("init")
            .output()
            .unwrap();
        assert!(initialized.status.success());
        let settings = repository.join("test-private-vaults.json");

        ensure_local_git_excludes(&vault).unwrap();
        install_git_hooks(&vault, &settings).unwrap();

        let git_dir = git_path(&vault, ".").unwrap();
        let exclude = fs::read_to_string(git_dir.join("info/exclude")).unwrap();
        assert!(exclude.lines().any(|line| line == ".h/"));
        assert!(exclude.lines().any(|line| line == ".horig/"));
        assert!(!exclude.contains("mydocs"));

        let hook = fs::read_to_string(git_dir.join("hooks/pre-commit")).unwrap();
        assert!(hook.contains("--private-vault-sync-relative 'mydocs' 'test-private-vaults.json'"));
        assert!(!hook.contains(repository.to_str().unwrap()));
        fs::remove_dir_all(repository).unwrap();
    }

    #[test]
    fn private_exclusions_survive_vault_rename_without_unlocking() {
        let repository = test_root("ignore-after-rename");
        init_git(&repository);
        let vault = repository.join("mydocs");
        fs::create_dir(&vault).unwrap();
        let exclude = git_path(&vault, "info/exclude")
            .unwrap()
            .canonicalize()
            .unwrap();
        let old_rules = "# User rule\nlocal-cache/\n# Older Bricriu rule\n/mydocs/.h/\n";
        fs::write(&exclude, old_rules).unwrap();
        ensure_local_git_excludes(&vault).unwrap();
        let updated = fs::read_to_string(&exclude).unwrap();
        assert!(updated.starts_with(old_rules));
        ensure_local_git_excludes(&vault).unwrap();
        assert_eq!(fs::read_to_string(&exclude).unwrap(), updated);

        let private_paths = [
            ".h/secret.md",
            ".horig/secret.md",
            ".notesproject/track/.h/secret.json",
            ".notesproject/private-vault-id",
            ".h.notesproject-new-1/secret.md",
            ".horig.notesproject-new-1/secret.md",
            ".h.zip.notesproject-tmp-1",
            "private-vaults.json",
            "nested/.h/secret.md",
        ];
        for relative in private_paths {
            let path = vault.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "private test data").unwrap();
        }
        fs::write(vault.join(".h.zip"), "encrypted archive fixture").unwrap();
        fs::write(vault.join("public.md"), "public note").unwrap();
        fs::write(
            repository.join("private-vaults.json"),
            "local password fixture",
        )
        .unwrap();
        let renamed = repository.join("new location/renamed docs [1]");
        fs::create_dir_all(renamed.parent().unwrap()).unwrap();
        fs::rename(&vault, &renamed).unwrap();
        // No reopening, unlocking, or rule regeneration after the rename.
        for relative in private_paths {
            git(&renamed, &["check-ignore", "--", relative]);
        }
        git(&repository, &["add", "-A"]);
        let staged = git(&repository, &["diff", "--cached", "--name-only"]);
        assert_eq!(
            staged.lines().collect::<Vec<_>>(),
            vec![
                "new location/renamed docs [1]/.h.zip",
                "new location/renamed docs [1]/public.md",
            ]
        );
        assert_eq!(fs::read_to_string(&exclude).unwrap(), updated);
        fs::remove_dir_all(repository).unwrap();
    }

    #[test]
    fn hooks_and_saved_password_follow_a_moved_repository() {
        // Include shell metacharacters and pathspec globs to exercise literal
        // argument handling as well as root and nested vaults.
        for prefix in ["", "my docs' [1]"] {
            let parent = test_root("move-repository");
            let repository = parent.join("old repo");
            let vault = repository.join(prefix);
            fs::create_dir_all(vault.join(PRIVATE_DIR)).unwrap();
            init_git(&repository);
            fs::write(
                repository.join(".gitignore"),
                "private-vaults.json\nprivate-hook-test.sh\n",
            )
            .unwrap();
            fs::write(vault.join(".h/secret.md"), "v1").unwrap();
            let settings = repository.join("private-vaults.json");
            // A legacy absolute-path entry must migrate without re-entering it.
            fs::write(
                &settings,
                serde_json::to_vec(&serde_json::json!({
                    "vaults": { vault_key(&vault): { "password": "test password" } }
                }))
                .unwrap(),
            )
            .unwrap();
            prepare_on_open_with_settings(&vault, None, true, &settings).unwrap();
            assert!(read_vault_id(&vault).unwrap().is_some());
            let executable = hook_executable(&repository);
            let hooks = git_path(&vault, "hooks").unwrap();
            for name in ["pre-commit", "pre-push"] {
                install_hook(&hooks, name, &vault, &settings, &executable).unwrap();
            }
            let moved = parent.join("new repo's location");
            fs::rename(&repository, &moved).unwrap();
            let vault = moved.join(prefix);
            let settings = moved.join("private-vaults.json");
            assert_eq!(
                read_password(&settings, &vault).unwrap().as_deref(),
                Some("test password")
            );
            fs::write(vault.join("public.md"), "public").unwrap();
            git(&vault, &["add", "--", "public.md"]);
            git(&vault, &["commit", "-m", "after move"]);
            let archive = git_vault_path(&vault, ARCHIVE_FILE).unwrap();
            let tracked = git(&moved, &["ls-files"]);
            assert!(tracked.lines().any(|line| line == archive));
            assert!(!tracked.contains("secret.md"));
            assert!(!tracked.contains("private-vault-id"));
            assert!(
                git(&vault, &["check-ignore", "--", VAULT_ID_FILE]).contains("private-vault-id")
            );
            assert!(git(&vault, &["check-ignore", "--", ".h/secret.md"]).contains("secret.md"));

            // Locked public checkpoints still leave the archive untouched.
            let before = fs::read(vault.join(ARCHIVE_FILE)).unwrap();
            fs::write(vault.join(".h/secret.md"), "v2").unwrap();
            fs::write(vault.join("public.md"), "updated").unwrap();
            assert!(crate::git_checkpoint::checkpoint_public(&vault).unwrap());
            assert_eq!(fs::read(vault.join(ARCHIVE_FILE)).unwrap(), before);

            let remote = parent.join("remote.git");
            git(&moved, &["init", "--bare", remote.to_str().unwrap()]);
            git(
                &moved,
                &["remote", "add", "origin", remote.to_str().unwrap()],
            );
            let push = git_command(&vault)
                .args(["push", "origin", "inuse"])
                .output()
                .unwrap();
            assert!(!push.status.success());
            assert!(String::from_utf8_lossy(&push.stderr).contains("Commit the updated archive"));
            let extracted = parent.join("extracted");
            fs::create_dir(&extracted).unwrap();
            extract_encrypted_archive(&vault.join(ARCHIVE_FILE), &extracted, "test password")
                .unwrap();
            assert_eq!(
                fs::read_to_string(extracted.join("secret.md")).unwrap(),
                "v2"
            );
            git(&vault, &["commit", "--allow-empty", "-m", "archive update"]);
            git(&vault, &["push", "origin", "inuse"]);

            if !prefix.is_empty() {
                let renamed = moved.join("renamed vault");
                fs::rename(&vault, &renamed).unwrap();
                assert_eq!(
                    read_password(&settings, &renamed).unwrap().as_deref(),
                    Some("test password")
                );
                // Reopening the vault updates its relative registration.
                prepare_on_open_with_settings(&renamed, None, true, &settings).unwrap();
                install_hook(
                    &git_path(&renamed, "hooks").unwrap(),
                    "pre-commit",
                    &renamed,
                    &settings,
                    &moved.join("private-hook-test.sh"),
                )
                .unwrap();
                git(
                    &renamed,
                    &["commit", "--allow-empty", "-m", "renamed vault"],
                );
            }
            fs::remove_dir_all(parent).unwrap();
        }
    }

    #[test]
    fn relative_hook_rejects_paths_outside_the_repository() {
        let root = test_root("invalid-hook-path");
        init_git(&root);
        for path in [root.clone(), PathBuf::from("../outside")] {
            assert!(
                run_relative_hook(&root, &path, Path::new("missing.json"), "pre-commit").is_err()
            );
        }
        assert!(
            run_relative_hook(&root, Path::new("."), Path::new("missing.json"), "unknown").is_err()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn failed_unlock_does_not_migrate_password_or_create_identifier() {
        let root = test_root("failed-migration");
        fs::create_dir(root.join(PRIVATE_DIR)).unwrap();
        fs::write(root.join(".h/secret.md"), "secret").unwrap();
        preserve_plaintext_changes(&root, "correct password").unwrap();
        let settings = root.join("private-vaults.json");
        let original = serde_json::to_vec(&serde_json::json!({
            "vaults": { vault_key(&root): { "password": "correct password" } }
        }))
        .unwrap();
        fs::write(&settings, &original).unwrap();
        assert!(
            prepare_on_open_with_settings(&root, Some("wrong password"), false, &settings).is_err()
        );
        assert_eq!(fs::read(&settings).unwrap(), original);
        assert!(read_vault_id(&root).unwrap().is_none());
        prepare_on_open_with_settings(&root, None, false, &settings).unwrap();
        assert!(read_vault_id(&root).unwrap().is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn shell_hook_paths_support_windows_canonical_paths() {
        assert_eq!(
            hook_path_quote(Path::new(r"\\?\C:\notes app\bricriu.exe")),
            "'C:/notes app/bricriu.exe'"
        );
        assert_eq!(
            hook_path_quote(Path::new(r"\\?\UNC\server\share\bricriu.exe")),
            "'//server/share/bricriu.exe'"
        );
    }

    #[test]
    fn recognizes_only_private_plaintext_paths() {
        assert!(is_plaintext_relative_path(".h"));
        assert!(is_plaintext_relative_path(".h/secret.md"));
        assert!(is_plaintext_relative_path(r".horig\secret.md"));
        assert!(!is_plaintext_relative_path(".h.zip"));
        assert!(!is_plaintext_relative_path("notes/.h/secret.md"));
    }

    #[test]
    fn vault_password_overrides_the_default_password() {
        let root = test_root("default-password");
        let settings = root.join("private-vaults.json");
        fs::write(
            &settings,
            r#"{
  "defaultPassword": "default secret",
  "vaults": {}
}"#,
        )
        .unwrap();

        assert_eq!(
            read_password(&settings, &root).unwrap().as_deref(),
            Some("default secret")
        );
        write_password(&settings, &root, "vault secret").unwrap();
        assert_eq!(
            read_password(&settings, &root).unwrap().as_deref(),
            Some("vault secret")
        );
        assert!(fs::read_to_string(&settings)
            .unwrap()
            .contains("\"defaultPassword\": \"default secret\""));
        fs::remove_dir_all(root).unwrap();
    }
}
