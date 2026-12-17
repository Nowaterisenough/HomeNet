use std::{env, fs, path::PathBuf, process::Command};

fn main() {
    // CI generates exactly one feed for both bundles, the updater manifest and GitHub.
    // Local source builds can also carry an offline copy without a GitHub token.
    let bundled = PathBuf::from("../release-notes/changelog.json");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let target = out.join("changelog.json");
    println!("cargo:rerun-if-changed=../release-notes/changelog.json");
    println!("cargo:rerun-if-changed=../tools/release");
    if bundled.is_file() {
        fs::copy(bundled, &target).expect("copy release history");
    } else {
        let tag = format!("v{}", env::var("CARGO_PKG_VERSION").unwrap());
        let generated = std::path::Path::new("../.git").exists()
            && Command::new(if cfg!(windows) { "python" } else { "python3" })
                .current_dir("..")
                .args([
                    "-B",
                    "tools/release/build_notes.py",
                    "--tag",
                    &tag,
                    "--local",
                    "--out",
                ])
                .arg(&out)
                .status()
                .is_ok_and(|s| s.success());
        if !generated {
            fs::write(target, r#"{"schema":1,"releases":[]}"#)
                .expect("write empty release history");
        }
    }
    let windows = tauri_build::WindowsAttributes::new()
        .app_manifest(include_str!("windows.manifest"));
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("build Tauri resources");
}
