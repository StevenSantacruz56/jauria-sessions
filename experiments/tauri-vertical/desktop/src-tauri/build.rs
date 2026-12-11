//! Build commit of the app (1.4.3), shown in Configuración and in the diagnostic. Same rule as the
//! runner's `runnerCommit` (runner/build.rs): `JAURIA_COMMIT` from the environment wins when it is a
//! valid hash; otherwise the short HEAD of the checkout (10 characters), with `-dirty` when tracked files
//! differ; "unknown" when neither is available. Never fails the build.
use std::{path::PathBuf, process::Command};

fn git(args: &[&str]) -> Option<String> {
    let output = Command::new("git").args(args).current_dir(env!("CARGO_MANIFEST_DIR")).output().ok()?;
    if !output.status.success() { return None; }
    Some(String::from_utf8(output.stdout).ok()?.trim().to_owned()).filter(|s| !s.is_empty())
}

/// Only short hex hashes (optionally `-dirty`) reach the binary.
fn valid(commit: &str) -> bool {
    let hash = commit.strip_suffix("-dirty").unwrap_or(commit);
    (4..=40).contains(&hash.len()) && hash.bytes().all(|b| b.is_ascii_hexdigit())
}

fn commit() -> String {
    let pinned = std::env::var("JAURIA_COMMIT").ok().map(|c| c.trim().to_owned()).filter(|c| valid(c));
    pinned.or_else(|| {
        // Rebuild when HEAD moves: HEAD itself, the index, the branch it points to and packed refs (worktrees included).
        if let Some(dir) = git(&["rev-parse", "--git-dir"]).map(PathBuf::from) {
            let dir = if dir.is_absolute() { dir } else { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(dir) };
            println!("cargo:rerun-if-changed={}", dir.join("HEAD").display());
            println!("cargo:rerun-if-changed={}", dir.join("index").display());
            if let Some(common) = git(&["rev-parse", "--git-common-dir"]).map(PathBuf::from) {
                let common = if common.is_absolute() { common } else { PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(common) };
                println!("cargo:rerun-if-changed={}", common.join("packed-refs").display());
                if let Some(head) = git(&["symbolic-ref", "-q", "HEAD"]) { println!("cargo:rerun-if-changed={}", common.join(head).display()); }
            }
        }
        let hash = git(&["rev-parse", "--short=10", "HEAD"])?;
        let dirty = Command::new("git").args(["diff", "--quiet", "HEAD", "--"]).current_dir(env!("CARGO_MANIFEST_DIR"))
            .status().is_ok_and(|s| s.code() == Some(1));
        Some(if dirty { format!("{hash}-dirty") } else { hash }).filter(|c| valid(c))
    }).unwrap_or_else(|| "unknown".to_owned())
}

fn main() {
    println!("cargo:rerun-if-env-changed=JAURIA_COMMIT");
    println!("cargo:rustc-env=JAURIA_APP_COMMIT={}", commit());
    tauri_build::build()
}
