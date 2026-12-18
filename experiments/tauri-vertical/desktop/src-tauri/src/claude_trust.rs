use serde_json::Value;
use std::{fs, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Trust { Trusted, Untrusted, Unknown }

fn from_json(json: &str, cwd: &Path) -> Trust {
    let Ok(value) = serde_json::from_str::<Value>(json) else { return Trust::Unknown };
    match value.get("projects").and_then(|v| v.get(cwd.to_string_lossy().as_ref()))
        .and_then(|v| v.get("hasTrustDialogAccepted")).and_then(Value::as_bool) {
        Some(true) => Trust::Trusted,
        Some(false) => Trust::Untrusted,
        None => Trust::Unknown,
    }
}

pub fn read(home: &Path, cwd: &Path) -> Trust {
    let Ok(cwd) = fs::canonicalize(cwd) else { return Trust::Unknown };
    if !cwd.is_dir() { return Trust::Unknown; }
    let Ok(json) = fs::read_to_string(home.join(".claude.json")) else { return Trust::Unknown };
    from_json(&json, &cwd)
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
        fs::remove_dir_all(&root).unwrap();
    }
}
