//! Serialize each in-process read/modify/save/publish transaction. Network work and
//! password hashing happen outside this lock. Only edit the fields owned by the caller.
use crate::config::{save_config, AppConfig};
use std::sync::{Mutex, MutexGuard};

pub(crate) fn read_config(config: &Mutex<AppConfig>) -> Result<MutexGuard<'_, AppConfig>, String> {
    config.lock().map_err(|e| format!("读取配置失败：{e}"))
}

pub(crate) fn update_config<T>(
    config: &Mutex<AppConfig>,
    change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
) -> Result<T, String> {
    transact(config, change, save_config)
}

fn transact<T>(
    config: &Mutex<AppConfig>,
    change: impl FnOnce(&mut AppConfig) -> Result<T, String>,
    save: impl FnOnce(&AppConfig) -> Result<(), String>,
) -> Result<T, String> {
    let mut current = read_config(config)?;
    let mut next = current.clone();
    let value = change(&mut next)?;
    if next != *current {
        save(&next)?;
        *current = next;
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slow_webdav_edit_keeps_other_changes_in_memory_and_on_disk() {
        let config = Mutex::new(AppConfig::default());
        let mut webdav = read_config(&config).unwrap().webdav.clone();
        webdav.listen_port = 32123;
        transact(
            &config,
            |cfg| {
                cfg.auto_check_updates = true;
                Ok(())
            },
            |_| Ok(()),
        )
        .unwrap();
        let mut disk = String::new();
        transact(
            &config,
            |cfg| {
                cfg.webdav = webdav;
                Ok(())
            },
            |next| {
                disk = toml::to_string(next).unwrap();
                Ok(())
            },
        )
        .unwrap();
        let saved: AppConfig = toml::from_str(&disk).unwrap();
        assert_eq!(saved, *read_config(&config).unwrap());
        assert!(saved.auto_check_updates);
        assert_eq!(saved.webdav.listen_port, 32123);
    }

    #[test]
    fn failed_saves_are_not_published_and_noops_do_not_write() {
        let config = Mutex::new(AppConfig::default());
        let result = transact(
            &config,
            |cfg| {
                cfg.auto_start = true;
                Ok(())
            },
            |_| Err("disk full".into()),
        );
        assert!(result.is_err());
        assert!(!read_config(&config).unwrap().auto_start);
        transact(&config, |_| Ok(()), |_| panic!("unnecessary write")).unwrap();
    }
}
