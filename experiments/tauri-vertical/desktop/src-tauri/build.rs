use std::process::Command;

/// Short commit of the source the app is built from (1.4.3), shown in Configuración and in the
/// diagnostic. `JAURIA_COMMIT` overrides it (a build without Git, a reproducible build); without
/// either the app says «unknown». Never fails the build.
fn commit() -> String {
    if let Ok(value) = std::env::var("JAURIA_COMMIT") {
        let value = value.trim();
        if !value.is_empty() && value.len() <= 40 && value.bytes().all(|b| b.is_ascii_hexdigit()) { return value.to_ascii_lowercase(); }
    }
    let git = |args: &[&str]| Command::new("git").args(args).output().ok().filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok()).map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    // Rebuild when HEAD moves (a checkout, or a commit on the current branch), worktrees included.
    for path in ["HEAD", "packed-refs"] {
        if let Some(file) = git(&["rev-parse", "--git-path", path]) { println!("cargo:rerun-if-changed={file}"); }
    }
    if let Some(branch) = git(&["symbolic-ref", "-q", "HEAD"]) {
        if let Some(file) = git(&["rev-parse", "--git-path", &branch]) { println!("cargo:rerun-if-changed={file}"); }
    }
    git(&["rev-parse", "--short=7", "HEAD"]).filter(|s| s.bytes().all(|b| b.is_ascii_hexdigit())).unwrap_or_else(|| "unknown".into())
}

fn main() {
    println!("cargo:rerun-if-env-changed=JAURIA_COMMIT");
    println!("cargo:rustc-env=JAURIA_APP_COMMIT={}", commit());
    tauri_build::build()
}
