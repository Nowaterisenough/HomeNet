use super::Result;
use std::{
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    thread,
    time::Duration,
};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, HANDLE, WAIT_ABANDONED, WAIT_EVENT, WAIT_OBJECT_0},
        System::Threading::{
            CreateEventW, CreateMutexW, OpenEventW, ReleaseMutex, SetEvent, WaitForMultipleObjects,
            WaitForSingleObject, EVENT_MODIFY_STATE, INFINITE,
        },
    },
};

const SHOW: PCWSTR = w!("Local\\com.nowat.homenet.show");
const STOP: PCWSTR = w!("Local\\com.nowat.homenet.stop");

// Serialize the decision and the swap, including concurrent shortcut launches.
pub struct InstallLock(OwnedHandle);

impl InstallLock {
    pub fn acquire() -> Result<Self> {
        unsafe {
            let mutex = CreateMutexW(None, false, w!("Local\\com.nowat.homenet.install"))?;
            let handle = OwnedHandle::from_raw_handle(mutex.0);
            match WaitForSingleObject(mutex, 30_000) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self(handle)),
                _ => Err("另一个 HomeNet 安装进程仍在运行，请稍后重试。".into()),
            }
        }
    }
}

impl Drop for InstallLock {
    fn drop(&mut self) {
        unsafe {
            let _ = ReleaseMutex(HANDLE(self.0.as_raw_handle()));
        }
    }
}

fn signal(name: PCWSTR) -> Result<bool> {
    unsafe {
        let handle = match OpenEventW(EVENT_MODIFY_STATE, false, name) {
            Ok(event) => event,
            Err(err) if err.code() == ERROR_FILE_NOT_FOUND.to_hresult() => return Ok(false),
            Err(err) => return Err(err.into()),
        };
        let _owned = OwnedHandle::from_raw_handle(handle.0);
        SetEvent(handle)?;
    }
    Ok(true)
}

pub fn show_running() -> Result<bool> {
    signal(SHOW)
}

pub fn stop_running() -> Result<()> {
    for _ in 0..100 {
        if !signal(STOP)? {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(100));
    }
    Err("请先从系统托盘退出 HomeNet，再重试。".into())
}

pub struct Instance {
    show: OwnedHandle,
    stop: OwnedHandle,
}

impl Instance {
    pub fn new() -> Result<Self> {
        unsafe {
            Ok(Self {
                show: OwnedHandle::from_raw_handle(CreateEventW(None, false, false, SHOW)?.0),
                stop: OwnedHandle::from_raw_handle(CreateEventW(None, false, false, STOP)?.0),
            })
        }
    }

    pub fn listen(self, app: tauri::AppHandle) {
        thread::spawn(move || {
            let events = [
                HANDLE(self.stop.as_raw_handle()),
                HANDLE(self.show.as_raw_handle()),
            ];
            loop {
                match unsafe { WaitForMultipleObjects(&events, false, INFINITE) } {
                    WAIT_OBJECT_0 => {
                        app.exit(0);
                        break;
                    }
                    WAIT_EVENT(1) => crate::tray::show_main_window(&app),
                    _ => break,
                }
            }
        });
    }
}
