//! The release executable is both the per-user installer and the installed app.
mod instance;
mod registration;
mod shell;

use instance::{InstallLock, Instance};
use std::{
    env, fs, io,
    os::windows::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::Duration,
};
use windows::{
    core::w,
    Win32::{
        System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
        UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
    },
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub enum Startup {
    Run(Option<Instance>),
    Exit,
}

pub fn start() -> Startup {
    if tauri::is_dev() {
        return Startup::Run(None);
    }
    match bootstrap() {
        Ok(Startup::Run(_)) if tauri::webview_version().is_err() => {
            if shell::confirm("HomeNet 需要 Microsoft Edge WebView2 运行时。现在打开官方下载页面？安装后请重新打开 HomeNet。") {
                unsafe { ShellExecuteW(None, w!("open"), w!("https://developer.microsoft.com/microsoft-edge/webview2/#download-section"), None, None, SW_SHOWNORMAL); }
            }
            Startup::Exit
        }
        Ok(startup) => startup,
        Err(err) => {
            shell::error(&format!("无法完成 HomeNet 操作。\n\n{err}"));
            std::process::exit(1);
        }
    }
}

fn bootstrap() -> Result<Startup> {
    let source = env::current_exe()?;
    if source
        .file_name()
        .is_some_and(|file| file.eq_ignore_ascii_case("HomeNet.exe"))
        && source.with_file_name("HomeNet.portable").is_file()
    {
        return Ok(Startup::Run(None));
    }
    let _lock = InstallLock::acquire()?;
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
    }
    let result = dispatch(&source);
    unsafe {
        CoUninitialize();
    }
    result
}

fn dispatch(source: &Path) -> Result<Startup> {
    // Tauri passes /S /R /UPDATE /ARGS ... and older unsigned clients pass /S.
    let args: Vec<_> = env::args_os()
        .skip(1)
        .take_while(|s| s != "/ARGS")
        .collect();
    let silent = args
        .iter()
        .any(|s| s.eq_ignore_ascii_case("/S") || s.eq_ignore_ascii_case("/UPDATE"));
    let installed = registration::current()?;
    let in_place = installed
        .as_ref()
        .is_some_and(|app| same_path(source, &app.exe));
    if args.iter().any(|s| s == "--uninstall") {
        if in_place && (silent || shell::confirm("卸载 HomeNet？应用将退出，个人设置会保留。"))
        {
            uninstall(source)?;
        }
        return Ok(Startup::Exit);
    }
    if in_place {
        if instance::show_running()? {
            return Ok(Startup::Exit);
        }
        return Ok(Startup::Run(Some(Instance::new()?)));
    }
    let target = if let Some(ref current) = installed {
        if current.exe.is_file()
            && !crate::commands::is_release_version_newer(&current.version, VERSION)
        {
            if !instance::show_running()? {
                launch(&current.exe)?;
            }
            return Ok(Startup::Exit);
        }
        current.exe.clone()
    } else {
        let default = dirs_next::data_local_dir()
            .ok_or("找不到本地应用目录")?
            .join(r"Programs\HomeNet");
        let dir = if silent {
            default
        } else if let Some(dir) = shell::choose_directory(&default)? {
            dir
        } else {
            return Ok(Startup::Exit);
        };
        let target = dir.join("HomeNet.exe");
        if target.try_exists()? && !same_path(source, &target) {
            return Err("所选目录已存在未注册的 HomeNet.exe，请选择其他目录。".into());
        }
        target
    };
    install(source, &target, installed.is_some_and(|app| app.legacy))?;
    Ok(Startup::Exit)
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b || fs::canonicalize(a).is_ok_and(|p| fs::canonicalize(b).is_ok_and(|q| p == q))
}

fn launch(exe: &Path) -> io::Result<()> {
    Command::new(exe)
        .current_dir(exe.parent().unwrap())
        .spawn()?;
    Ok(())
}

fn install(source: &Path, target: &Path, legacy: bool) -> Result<()> {
    let dir = target.parent().unwrap();
    if target.try_exists()? && !target.is_file() {
        return Err("目标 HomeNet.exe 不是可替换的文件。".into());
    }
    if dir.join("HomeNet.portable").exists() {
        return Err("所选目录包含 HomeNet 便携版，请选择其他目录。".into());
    }
    fs::create_dir_all(dir)?;
    let staging = tempfile::Builder::new()
        .prefix(".homenet-")
        .tempdir_in(dir)?;
    let staged = staging.path().join("HomeNet.exe");
    let backup = staging.path().join("previous.exe");
    let link = shell::shortcut_path()?;
    let old_link = staging.path().join("previous.lnk");
    if link.try_exists()? {
        fs::copy(&link, &old_link)?;
    }
    let registry = registration::Backup::capture()?;
    let replace = !same_path(source, target);
    if replace {
        fs::copy(source, &staged)?;
        instance::stop_running()?;
        if target.try_exists()? {
            // A pre-migration client can take a moment to release the image after /S.
            for _ in 0..50 {
                if fs::rename(target, &backup).is_ok() {
                    break;
                }
                thread::sleep(Duration::from_millis(100));
            }
            if !backup.exists() {
                return Err("请退出 HomeNet 并确认安装目录可写后重试。".into());
            }
        }
    }
    let result = (|| -> Result<()> {
        if replace {
            fs::rename(&staged, target)?;
        }
        shell::shortcut(target, &link)?;
        registration::register(target)?;
        launch(target)?;
        Ok(())
    })();
    if let Err(err) = result {
        if replace && !staged.exists() {
            let _ = fs::remove_file(target);
        }
        let restore_failed = backup.exists() && fs::rename(&backup, target).is_err();
        let recovery = restore_failed.then(|| staging.keep());
        if old_link.exists() {
            let _ = fs::copy(old_link, link);
        } else {
            let _ = fs::remove_file(link);
        }
        registry.restore()?;
        if let Some(path) = recovery {
            return Err(format!("{err}\n原程序保存在 {}", path.display()).into());
        }
        return Err(err);
    }
    if legacy {
        let _ = fs::remove_file(dir.join("uninstall.exe"));
    }
    Ok(())
}

fn uninstall(exe: &Path) -> Result<()> {
    instance::stop_running()?;
    let link = shell::shortcut_path()?;
    let system =
        PathBuf::from(env::var_os("SystemRoot").ok_or("找不到 Windows 系统目录")?).join("System32");
    let dir = exe.parent().unwrap();
    let file = format!("HomeNet-{}.tmp", uuid::Uuid::new_v4());
    let pending = dir.join(&file);
    let registry = registration::Backup::capture()?;
    // A running image can be renamed but not deleted. Give it a unique name so
    // a delayed cleanup can never remove a subsequent installation.
    fs::rename(exe, &pending)?;
    let result = (|| -> Result<()> {
        if link.try_exists()? {
            fs::remove_file(&link)?;
        }
        registration::remove(exe)?;
        // Only the generated ASCII name enters the command. Expand the directory
        // after cmd has parsed metacharacters, including spaces and ampersands.
        Command::new(system.join("cmd.exe"))
            .current_dir(&system)
            .creation_flags(0x08000000)
            .env("HOMENET_DIRECTORY", dir)
            .args(["/D", "/V:ON", "/C"])
            .raw_arg(format!(
                concat!(
                    "for /L %i in (1,1,10) do @(",
                    "ping.exe -n 2 127.0.0.1 >nul & ",
                    r#"del /q "!HOMENET_DIRECTORY!\{}" 2>nul & "#,
                    r#"if not exist "!HOMENET_DIRECTORY!\{}" (rd "!HOMENET_DIRECTORY!" 2>nul & exit /b 0))"#,
                ), file, file
            )).spawn()?;
        Ok(())
    })();
    if result.is_err() {
        fs::rename(pending, exe)?;
        registry.restore()?;
        shell::shortcut(exe, &link)?;
    }
    result
}
