use super::{Result, VERSION};
use std::{
    io,
    path::{Path, PathBuf},
};
use winreg::{
    enums::{HKEY_CURRENT_USER, KEY_SET_VALUE},
    RegKey, RegValue,
};

const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\HomeNet";
const APP_PATH: &str = r"Software\Microsoft\Windows\CurrentVersion\App Paths\HomeNet.exe";
const RUN: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";

pub struct Installed {
    pub exe: PathBuf,
    pub version: String,
    pub legacy: bool,
}

pub fn current() -> Result<Option<Installed>> {
    let key = match RegKey::predef(HKEY_CURRENT_USER).open_subkey(UNINSTALL) {
        Ok(key) => key,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err.into()),
    };
    // Tauri NSIS surrounds InstallLocation with double quotes, even for simple paths.
    let location: String = key.get_value("InstallLocation")?;
    let dir = Path::new(location.trim_matches('"'));
    if !dir.is_absolute() || dir.parent().is_none() {
        return Err("HomeNet 的安装路径无效。".into());
    }
    let uninstall: String = key.get_value("UninstallString").unwrap_or_default();
    let legacy = uninstall
        .trim_matches('"')
        .eq_ignore_ascii_case(&dir.join("uninstall.exe").to_string_lossy());
    Ok(Some(Installed {
        exe: dir.join("HomeNet.exe"),
        version: key.get_value("DisplayVersion").unwrap_or_default(),
        legacy,
    }))
}

pub fn register(exe: &Path) -> Result<()> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    let (app, _) = user.create_subkey(APP_PATH)?;
    app.set_value("", &exe.as_os_str())?;
    let (entry, _) = user.create_subkey(UNINSTALL)?;
    let command = format!("\"{}\" --uninstall", exe.display());
    entry.set_value("DisplayName", &"HomeNet")?;
    entry.set_value("DisplayIcon", &format!("\"{}\",0", exe.display()))?;
    entry.set_value("Publisher", &"NoWat")?;
    entry.set_value("InstallLocation", &exe.parent().unwrap().as_os_str())?;
    entry.set_value("UninstallString", &command)?;
    entry.set_value("QuietUninstallString", &format!("{command} /S"))?;
    entry.set_value(
        "EstimatedSize",
        &(exe.metadata()?.len().div_ceil(1024) as u32),
    )?;
    entry.set_value("NoModify", &1u32)?;
    entry.set_value("NoRepair", &1u32)?;
    entry.set_value("DisplayVersion", &VERSION)?;
    Ok(())
}

pub fn remove(exe: &Path) -> Result<()> {
    let user = RegKey::predef(HKEY_CURRENT_USER);
    if let Ok(run) = user.open_subkey(RUN) {
        let command: String = run.get_value("HomeNet").unwrap_or_default();
        if command
            .trim_matches('"')
            .eq_ignore_ascii_case(&exe.to_string_lossy())
        {
            user.open_subkey_with_flags(RUN, KEY_SET_VALUE)?
                .delete_value("HomeNet")?;
        }
    }
    for path in [APP_PATH, UNINSTALL] {
        if let Err(err) = user.delete_subkey(path) {
            if err.kind() != io::ErrorKind::NotFound {
                return Err(err.into());
            }
        }
    }
    Ok(())
}

// Retain the previous NSIS values until the installed process has been started.
pub struct Backup(Vec<(&'static str, Vec<(String, RegValue)>)>);

impl Backup {
    pub fn capture() -> Result<Self> {
        let user = RegKey::predef(HKEY_CURRENT_USER);
        let mut entries = Vec::new();
        for path in [APP_PATH, UNINSTALL] {
            let values = match user.open_subkey(path) {
                Ok(key) => key.enum_values().collect::<io::Result<_>>()?,
                Err(err) if err.kind() == io::ErrorKind::NotFound => Vec::new(),
                Err(err) => return Err(err.into()),
            };
            entries.push((path, values));
        }
        Ok(Self(entries))
    }

    pub fn restore(self) -> Result<()> {
        let user = RegKey::predef(HKEY_CURRENT_USER);
        for (path, values) in self.0 {
            if user.open_subkey(path).is_ok() {
                user.delete_subkey(path)?;
            }
            if !values.is_empty() {
                let (key, _) = user.create_subkey(path)?;
                for (name, value) in values {
                    key.set_raw_value(name, &value)?;
                }
            }
        }
        Ok(())
    }
}
