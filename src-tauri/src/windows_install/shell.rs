use super::Result;
use std::{
    ffi::OsString,
    os::windows::ffi::OsStringExt,
    path::{Path, PathBuf},
};
use windows::{
    core::{w, Interface, HSTRING, PCWSTR, PWSTR},
    Win32::{
        Foundation::ERROR_CANCELLED,
        System::Com::{CoCreateInstance, CoTaskMemFree, IPersistFile, CLSCTX_INPROC_SERVER},
        UI::{
            Controls::{
                TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOG_BUTTON,
                TDF_ALLOW_DIALOG_CANCELLATION, TDF_SIZE_TO_CONTENT,
            },
            Shell::{
                FOLDERID_Programs, FileOpenDialog, IFileOpenDialog, IShellLinkW,
                SHGetKnownFolderPath, ShellLink, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS,
                KF_FLAG_CREATE, SIGDN_FILESYSPATH,
            },
            WindowsAndMessaging::{
                MessageBoxW, IDYES, MB_ICONERROR, MB_ICONQUESTION, MB_OK, MB_YESNO,
            },
        },
    },
};

pub fn error(message: &str) {
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(message),
            w!("HomeNet"),
            MB_ICONERROR | MB_OK,
        );
    }
}

pub fn confirm(message: &str) -> bool {
    unsafe {
        MessageBoxW(
            None,
            &HSTRING::from(message),
            w!("HomeNet"),
            MB_ICONQUESTION | MB_YESNO,
        ) == IDYES
    }
}

pub fn choose_directory(default: &Path) -> Result<Option<PathBuf>> {
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: 100,
            pszButtonText: w!("安装"),
        },
        TASKDIALOG_BUTTON {
            nButtonID: 101,
            pszButtonText: w!("更改位置…"),
        },
        TASKDIALOG_BUTTON {
            nButtonID: 2,
            pszButtonText: w!("取消"),
        },
    ];
    let path = HSTRING::from(default.as_os_str());
    let config = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_SIZE_TO_CONTENT,
        pszWindowTitle: w!("HomeNet"),
        pszMainInstruction: w!("将 HomeNet 安装到此文件夹？"),
        pszContent: PCWSTR(path.as_ptr()),
        pszFooter: w!("安装完成后，可以删除下载的安装文件。"),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: 100,
        ..Default::default()
    };
    loop {
        let mut clicked = 0;
        unsafe {
            TaskDialogIndirect(&config, Some(&mut clicked), None, None)?;
        }
        match clicked {
            100 => return Ok(Some(default.into())),
            101 => unsafe {
                let picker: IFileOpenDialog =
                    CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
                picker.SetOptions(picker.GetOptions()? | FOS_FORCEFILESYSTEM | FOS_PICKFOLDERS)?;
                picker.SetTitle(w!("选择 HomeNet 安装位置"))?;
                picker.SetOkButtonLabel(w!("安装"))?;
                if let Err(err) = picker.Show(None) {
                    if err.code() == ERROR_CANCELLED.to_hresult() {
                        continue;
                    }
                    return Err(err.into());
                }
                let mut dir = take_path(picker.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?);
                if !dir
                    .file_name()
                    .is_some_and(|name| name.eq_ignore_ascii_case("HomeNet"))
                {
                    dir.push("HomeNet");
                }
                return Ok(Some(dir));
            },
            _ => return Ok(None),
        }
    }
}

// Both shell APIs return a string allocated by the COM task allocator.
unsafe fn take_path(value: PWSTR) -> PathBuf {
    let path = OsString::from_wide(value.as_wide());
    CoTaskMemFree(Some(value.0.cast()));
    path.into()
}

pub fn shortcut_path() -> Result<PathBuf> {
    let programs = unsafe {
        take_path(SHGetKnownFolderPath(
            &FOLDERID_Programs,
            KF_FLAG_CREATE,
            None,
        )?)
    };
    Ok(programs.join("HomeNet.lnk"))
}

pub fn shortcut(exe: &Path, path: &Path) -> Result<()> {
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
        link.SetPath(&HSTRING::from(exe.as_os_str()))?;
        link.SetWorkingDirectory(&HSTRING::from(exe.parent().unwrap().as_os_str()))?;
        let file: IPersistFile = link.cast()?;
        file.Save(&HSTRING::from(path.as_os_str()), true)?;
    }
    Ok(())
}
