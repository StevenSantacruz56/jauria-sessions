use serde_json::Value;
use std::{fs, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust { Trusted, Untrusted, Unknown, Session }

fn flag(projects: &Value, path: &Path) -> Option<bool> {
    projects.get(path.to_string_lossy().as_ref())
        .and_then(|v| v.get("hasTrustDialogAccepted")).and_then(Value::as_bool)
}

/// Mirrors Claude Code: a folder is trusted when it or any parent was accepted. The home
/// folder is never saved as trusted (Claude asks at every launch there), so it is
/// `Session`: the person answers in the terminal and no warning is needed.
fn from_json(json: &str, cwd: &Path, home: Option<&Path>) -> Trust {
    let at_home = home == Some(cwd);
    let Ok(value) = serde_json::from_str::<Value>(json) else { return if at_home { Trust::Session } else { Trust::Unknown } };
    let projects = value.get("projects").unwrap_or(&Value::Null);
    if cwd.ancestors().any(|p| flag(projects, p) == Some(true)) { return Trust::Trusted; }
    if at_home { return Trust::Session; }
    match flag(projects, cwd) {
        Some(false) => Trust::Untrusted,
        _ => Trust::Unknown,
    }
}

pub fn read(home: &Path, cwd: &Path) -> Trust {
    let Ok(cwd) = fs::canonicalize(cwd) else { return Trust::Unknown };
    if !cwd.is_dir() { return Trust::Unknown; }
    let home_real = fs::canonicalize(home).ok();
    let Ok(json) = fs::read_to_string(home.join(".claude.json")) else {
        return if home_real.as_deref() == Some(cwd.as_path()) { Trust::Session } else { Trust::Unknown };
    };
    from_json(&json, &cwd, home_real.as_deref())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_only_the_canonical_folders_boolean() {
        let root = std::env::temp_dir().join(format!("jauria-trust-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("folder")).unwrap();
        std::os::unix::fs::symlink(root.join("folder"), root.join("alias")).unwrap();
        // ~/.claude.json indexes projects by canonical path (macOS may map /var to /private/var).
        let key = fs::canonicalize(root.join("folder")).unwrap().to_string_lossy().to_string();
        let config = root.join(".claude.json");
        let write_flag = |flag: Value| {
            let mut projects = serde_json::Map::new();
            projects.insert(key.clone(), flag);
            fs::write(&config, serde_json::json!({"projects": projects}).to_string()).unwrap();
        };
        write_flag(serde_json::json!({"hasTrustDialogAccepted": false, "other": "ignored"}));
        assert_eq!(read(&root, &root.join("folder")), Trust::Untrusted);
        assert_eq!(read(&root, &root.join("alias")), Trust::Untrusted);
        write_flag(serde_json::json!({"hasTrustDialogAccepted": true}));
        assert_eq!(read(&root, &root.join("alias")), Trust::Trusted);
        write_flag(serde_json::json!({}));
        assert_eq!(read(&root, &root.join("folder")), Trust::Unknown);
        fs::write(&config, "{").unwrap();
        assert_eq!(read(&root, &root.join("folder")), Trust::Unknown);
        fs::remove_file(&config).unwrap();
        assert_eq!(read(&root, &root.join("folder")), Trust::Unknown);
        // A parent accepted in Claude covers its subfolders, as Claude Code does.
        fs::create_dir_all(root.join("folder/sub")).unwrap();
        write_flag(serde_json::json!({"hasTrustDialogAccepted": true}));
        assert_eq!(read(&root, &root.join("folder/sub")), Trust::Trusted);
        // The home folder is asked at every launch and never saved: no warning.
        let home_key = fs::canonicalize(&root).unwrap().to_string_lossy().to_string();
        fs::write(&config, serde_json::json!({"projects": {home_key: {"hasTrustDialogAccepted": false}}}).to_string()).unwrap();
        assert_eq!(read(&root, &root), Trust::Session);
        fs::write(&config, "{").unwrap();
        assert_eq!(read(&root, &root), Trust::Session, "a damaged config still asks at home");
        assert_eq!(read(&root, &root.join("folder")), Trust::Unknown);
        fs::remove_dir_all(&root).unwrap();
    }
}
