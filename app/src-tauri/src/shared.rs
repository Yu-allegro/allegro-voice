//! Two alternating slots of consecutive RGBA frames. COM objects stay on the WebView thread.
//! The writer owns a separate read-only view until the job is dropped.
use anyhow::{ensure, Result};
use std::{io, os::windows::io::AsRawHandle, process::ChildStdin};
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2Environment12, ICoreWebView2_17, COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
};
use windows_core::{Interface, HSTRING};
use windows_sys::Win32::{
    Foundation::ERROR_IO_PENDING,
    Storage::FileSystem::WriteFile,
    System::{
        Memory::{MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, MEMORY_MAPPED_VIEW_ADDRESS},
        IO::{GetOverlappedResult, OVERLAPPED},
    },
};

pub struct Frames {
    view: MEMORY_MAPPED_VIEW_ADDRESS,
    stride: usize,
}

// SAFETY: The mapping is process-wide, owns its view and has no COM affinity.
// No Rust reference to memory writable by another process is ever created.
unsafe impl Send for Frames {}

impl Frames {
    pub fn post(webview: tauri::webview::PlatformWebview, id: &str, stride: usize) -> Result<Self> {
        ensure!(
            (1..=3840 * 2160 * 4).contains(&stride),
            "帧大小超出共享缓冲区上限"
        );
        let size = 2 * stride;
        // SAFETY: called by with_webview on the UI thread. The borrowed section
        // handle is valid until buffer drops. Each process retains its own view.
        unsafe {
            let env: ICoreWebView2Environment12 = webview.environment().cast()?;
            let core: ICoreWebView2_17 = webview.controller().CoreWebView2()?.cast()?;
            let buffer = env.CreateSharedBuffer(size as u64)?;
            let mut handle = Default::default();
            buffer.FileMappingHandle(&mut handle)?;
            let view = MapViewOfFile(handle.0, FILE_MAP_READ, 0, 0, size);
            if view.Value.is_null() {
                return Err(io::Error::last_os_error().into());
            }
            let frames = Self { view, stride };
            let tag = HSTRING::from(serde_json::to_string(id)?);
            core.PostSharedBufferToScript(
                &buffer,
                COREWEBVIEW2_SHARED_BUFFER_ACCESS_READ_WRITE,
                &tag,
            )?;
            Ok(frames)
        }
    }

    pub fn write(&self, pipe: &mut ChildStdin, index: usize, len: usize) -> io::Result<()> {
        if len == 0 || len > self.stride {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let handle = pipe.as_raw_handle();
        let start = (index % 2) * self.stride;
        let mut sent = 0;
        // SAFETY: both slots lie in the live mapping. Keep the pipe, view and
        // OVERLAPPED alive until the OS completes each write, even on cancel.
        unsafe {
            while sent < len {
                let mut op = OVERLAPPED::default();
                let mut n = 0;
                if WriteFile(
                    handle,
                    self.view.Value.cast::<u8>().add(start + sent),
                    (len - sent) as u32,
                    &mut n,
                    &mut op,
                ) == 0
                {
                    let err = io::Error::last_os_error();
                    if err.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                        return Err(err);
                    }
                    if GetOverlappedResult(handle, &op, &mut n, 1) == 0 {
                        return Err(io::Error::last_os_error());
                    }
                }
                if n == 0 {
                    return Err(io::ErrorKind::WriteZero.into());
                }
                sent += n as usize;
            }
        }
        Ok(())
    }
}
impl Drop for Frames {
    fn drop(&mut self) {
        // SAFETY: this is the sole owner and write never leaves pending I/O.
        unsafe {
            UnmapViewOfFile(self.view);
        }
    }
}
