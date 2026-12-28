use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager, RunEvent, WebviewWindow};

struct SidecarProcess {
    child: Child,
    port: u16,
    shutdown_token: String,
    #[cfg(windows)]
    job_handle: isize,
}

impl Drop for SidecarProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}

impl SidecarProcess {
    fn terminate(&mut self) {
        if let Ok(None) = self.child.try_wait() {
            if self.port > 0 {
                let _ = http_request(
                    "POST",
                    self.port,
                    "/api/desktop/shutdown",
                    Some(&self.shutdown_token),
                    Duration::from_millis(1500),
                );
            }
            let deadline = Instant::now() + Duration::from_millis(3500);
            while Instant::now() < deadline {
                match self.child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => thread::sleep(Duration::from_millis(80)),
                    Err(_) => break,
                }
            }
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::Foundation::CloseHandle;
            if self.job_handle != 0 {
                CloseHandle(self.job_handle as _);
                self.job_handle = 0;
            }
        }
    }
}

type SharedSidecar = Arc<Mutex<Option<SidecarProcess>>>;

fn token_hex() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let seed = nanos ^ (pid.rotate_left(17)) ^ 0x9e3779b97f4a7c15u128;
    format!(
        "{:032x}{:016x}",
        seed,
        seed.wrapping_mul(6364136223846793005).rotate_left(29)
    )
}

fn reserve_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .and_then(|l| l.local_addr())
        .map(|a| a.port())
        .unwrap_or(0)
}

fn http_request(
    method: &str,
    port: u16,
    path: &str,
    token: Option<&str>,
    timeout: Duration,
) -> std::io::Result<String> {
    let addr = format!("127.0.0.1:{port}");
    let mut stream = TcpStream::connect(&addr)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    let token_header = match token {
        Some(t) => format!("x-detexam-shutdown-token: {t}\r\n"),
        None => String::new(),
    };
    write!(
        stream,
        "{method} {path} HTTP/1.0\r\nHost: {addr}\r\n{token_header}Content-Length: 0\r\n\r\n"
    )?;
    stream.flush()?;
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    Ok(buf)
}

fn http_ok(port: u16, path: &str) -> bool {
    http_request("GET", port, path, None, Duration::from_millis(800))
        .map(|s| s.starts_with("HTTP/1.") && s.get(9..12) == Some("200"))
        .unwrap_or(false)
}

fn host_triple() -> String {
    if cfg!(target_os = "windows") {
        format!("{}-pc-windows-msvc", std::env::consts::ARCH)
    } else if cfg!(target_os = "macos") {
        format!("{}-apple-darwin", std::env::consts::ARCH)
    } else {
        format!("{}-unknown-linux-gnu", std::env::consts::ARCH)
    }
}

fn existing_file(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|p| p.is_file()).cloned()
}

fn resource_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .resource_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

fn src_tauri_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn resolve_node_binary(resource_root: &Path) -> PathBuf {
    if let Ok(custom) = std::env::var("DETEXAM_NODE_BIN") {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return p;
        }
    }
    let exe_name = if cfg!(target_os = "windows") {
        "detexam-node.exe"
    } else {
        "detexam-node"
    };
    let tripled_name = format!(
        "detexam-node-{}{}",
        host_triple(),
        if cfg!(target_os = "windows") {
            ".exe"
        } else {
            ""
        }
    );
    let mut candidates = Vec::new();
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(exe_dir) = current_exe.parent() {
            // Production externalBin location (next to main executable, target suffix stripped).
            candidates.push(exe_dir.join(exe_name));
            candidates.push(exe_dir.join(&tripled_name));
            // Dev target/debug layout.
            candidates.push(
                exe_dir
                    .join("..")
                    .join("..")
                    .join("src-tauri")
                    .join("binaries")
                    .join(&tripled_name),
            );
        }
    }
    candidates.push(resource_root.join("binaries").join(exe_name));
    candidates.push(src_tauri_dir().join("binaries").join(&tripled_name));
    if let Some(found) = existing_file(&candidates) {
        return found;
    }
    PathBuf::from(if cfg!(target_os = "windows") {
        "node.exe"
    } else {
        "node"
    })
}

struct ServerLaunch {
    port: u16,
    handle: SidecarProcess,
}

fn spawn_server(
    app: &AppHandle,
    log_lines: &Arc<Mutex<VecDeque<String>>>,
    log_file: &Arc<Mutex<Option<fs::File>>>,
) -> Result<ServerLaunch, String> {
    let res_root = resource_dir(app);
    let server_dir_candidates = [
        res_root.join("server"),
        src_tauri_dir().join("resources").join("server"),
    ];
    let server_dir = server_dir_candidates
        .iter()
        .find(|d| d.join("index.mjs").is_file())
        .cloned()
        .ok_or_else(|| {
            format!(
                "未找到内置服务端文件（已检查 {}），请先运行 npm run desktop:prebuild",
                server_dir_candidates[0].display()
            )
        })?;
    let server_entry = server_dir.join("index.mjs");

    let web_dist_candidates = [
        res_root.join("web").join("dist"),
        src_tauri_dir().join("resources").join("web").join("dist"),
        src_tauri_dir()
            .parent()
            .unwrap_or(Path::new("."))
            .join("web")
            .join("dist"),
    ];
    let web_dist = web_dist_candidates
        .iter()
        .find(|d| d.join("index.html").is_file())
        .cloned()
        .ok_or_else(|| "未找到前端构建产物 web/dist，请先运行 npm run build".to_string())?;

    let node_bin = resolve_node_binary(&res_root);

    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法确定应用数据目录：{e}"))?;
    fs::create_dir_all(&data_dir)
        .map_err(|e| format!("无法创建数据目录 {}：{e}", data_dir.display()))?;

    let blora_candidates = [
        res_root.join("blora").join(if cfg!(target_os = "windows") {
            "blora.exe"
        } else {
            "blora"
        }),
        src_tauri_dir()
            .join("resources")
            .join("blora")
            .join(if cfg!(target_os = "windows") {
                "blora.exe"
            } else {
                "blora"
            }),
    ];
    let blora_bin = std::env::var("BLORA_BIN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| existing_file(&blora_candidates));

    let shutdown_token = token_hex();
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&server_entry)
        .current_dir(&data_dir)
        .env("NODE_ENV", "production")
        .env("HOST", "127.0.0.1")
        .env("PORT", "0")
        .env("DETEXAM_DATA_DIR", &data_dir)
        .env("DETEXAM_WEB_DIST", &web_dist)
        .env("DETEXAM_BLORA_WEB_PORT", reserve_port().to_string())
        .env("DETEXAM_BLORA_WEB_PROXY_PORT", "0")
        .env("DETEXAM_BLORA_PROXY_HOST", "127.0.0.1")
        .env("DETEXAM_SHUTDOWN_TOKEN", &shutdown_token)
        .env("DETEXAM_DESKTOP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if let Some(bin) = &blora_bin {
        cmd.env("BLORA_BIN", bin);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW so console windows don't flash on Windows.
        cmd.creation_flags(0x08000000);
    }

    push_log(
        log_lines,
        log_file,
        format!("Spawning {:?} {:?}", node_bin, server_entry),
    );
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动内置 Node 运行时（{}）：{e}", node_bin.display()))?;

    let stdout = child.stdout.take().ok_or("无法读取服务端 stdout")?;
    let stderr = child.stderr.take().ok_or("无法读取服务端 stderr")?;
    let (ready_tx, ready_rx) = mpsc::channel::<Result<u16, String>>();

    spawn_log_reader(stdout, log_lines.clone(), log_file.clone(), Some(ready_tx));
    spawn_log_reader(stderr, log_lines.clone(), log_file.clone(), None);

    let handle_child = child;
    #[cfg(windows)]
    let job_handle = assign_to_job(&handle_child);

    let mut handle = SidecarProcess {
        child: handle_child,
        port: 0,
        shutdown_token,
        #[cfg(windows)]
        job_handle,
    };

    let deadline = Instant::now() + Duration::from_secs(45);
    let mut final_port: Option<u16> = None;
    while Instant::now() < deadline {
        match ready_rx.recv_timeout(Duration::from_millis(250)) {
            Ok(Ok(p)) => {
                final_port = Some(p);
                break;
            }
            Ok(Err(e)) => {
                handle.terminate();
                return Err(format!("内置服务启动失败：{e}"));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(Some(status)) = handle.child.try_wait() {
                    handle.terminate();
                    return Err(format!("内置服务提前退出（{status}）"));
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }

    let port = match final_port {
        Some(p) if p > 0 => p,
        _ => {
            handle.terminate();
            return Err("等待内置服务就绪超时（45 秒）".to_string());
        }
    };
    handle.port = port;

    let health_deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < health_deadline {
        if http_ok(port, "/api/status") {
            return Ok(ServerLaunch { port, handle });
        }
        thread::sleep(Duration::from_millis(200));
    }

    handle.terminate();
    Err(format!("内置服务端口 {port} 未通过健康检查"))
}

fn push_log(
    lines: &Arc<Mutex<VecDeque<String>>>,
    file: &Arc<Mutex<Option<fs::File>>>,
    msg: String,
) {
    if let Ok(mut g) = lines.lock() {
        g.push_back(msg.clone());
        while g.len() > 80 {
            g.pop_front();
        }
    }
    if let Ok(mut f) = file.lock() {
        if let Some(fh) = f.as_mut() {
            let _ = writeln!(fh, "{msg}");
            let _ = fh.flush();
        }
    }
}

fn spawn_log_reader<R: std::io::Read + Send + 'static>(
    reader: R,
    lines: Arc<Mutex<VecDeque<String>>>,
    file: Arc<Mutex<Option<fs::File>>>,
    ready_tx: Option<mpsc::Sender<Result<u16, String>>>,
) {
    thread::spawn(move || {
        let buf = BufReader::new(reader);
        for line in buf.lines() {
            let Ok(text) = line else { break };
            if let Some(rest) = text.strip_prefix("DETEXAM_READY ") {
                if let Some(tx) = &ready_tx {
                    let parsed = serde_json::from_str::<serde_json::Value>(rest)
                        .ok()
                        .and_then(|v| v.get("port").and_then(|p| p.as_u64()))
                        .map(|p| p as u16);
                    match parsed {
                        Some(port) if port > 0 => {
                            let _ = tx.send(Ok(port));
                        }
                        _ => {
                            let _ = tx.send(Err(format!("就绪行解析失败：{text}")));
                        }
                    }
                }
            }
            push_log(&lines, &file, text);
        }
    });
}

fn show_boot_error(window: &WebviewWindow, msg: &str) {
    let js_str = serde_json::to_string(msg).unwrap_or_else(|_| "\"unknown\"".to_string());
    let _ = window.eval(format!(
        "window.detexamBootError && window.detexamBootError({js_str});"
    ));
}

#[cfg(windows)]
fn assign_to_job(child: &Child) -> isize {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return 0;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        ) == 0
        {
            CloseHandle(job);
            return 0;
        }
        if windows_sys::Win32::System::JobObjects::AssignProcessToJobObject(
            job,
            child.as_raw_handle() as _,
        ) == 0
        {
            CloseHandle(job);
            return 0;
        }
        job as isize
    }
}

#[tauri::command]
fn desktop_update_env(app: tauri::AppHandle) -> serde_json::Value {
    let os = std::env::consts::OS;
    let is_appimage = std::env::var("APPIMAGE").map(|v| !v.is_empty()).unwrap_or(false);
    let can_auto_install = os == "windows" || (os == "linux" && is_appimage);
    serde_json::json!({
        "os": os,
        "isAppImage": is_appimage,
        "canAutoInstall": can_auto_install,
        "appVersion": app.package_info().version.to_string()
    })
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("only http/https URLs are allowed".to_string());
    }
    #[cfg(target_os = "windows")]
    let result = Command::new("rundll32")
        .args(["url.dll,FileProtocolHandler", &url])
        .spawn();
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(&url).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = Command::new("xdg-open").arg(&url).spawn();
    result.map(|_| ()).map_err(|e| format!("无法打开链接：{e}"))
}

pub fn run() {
    let sidecar_slot: SharedSidecar = Arc::new(Mutex::new(None));
    let setup_slot = sidecar_slot.clone();
    let cleanup_slot = sidecar_slot.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![desktop_update_env, open_external_url])
        .setup(move |app| {
            let handle = app.handle().clone();
            thread::spawn(move || {
                let log_lines: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
                let log_file_handle: Arc<Mutex<Option<fs::File>>> = Arc::new(Mutex::new(None));
                if let Ok(data_dir) = handle.path().app_data_dir() {
                    let _ = fs::create_dir_all(&data_dir);
                    if let Ok(f) = fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(data_dir.join("server.log"))
                    {
                        if let Ok(mut guard) = log_file_handle.lock() {
                            *guard = Some(f);
                        }
                    }
                }

                match spawn_server(&handle, &log_lines, &log_file_handle) {
                    Ok(launch) => {
                        let url_str = format!("http://127.0.0.1:{}/", launch.port);
                        if let Ok(mut slot) = setup_slot.lock() {
                            *slot = Some(launch.handle);
                        }
                        let nav_handle = handle.clone();
                        let _ = handle.run_on_main_thread(move || {
                            if let Some(window) = nav_handle.get_webview_window("main") {
                                if let Ok(url) = url_str.parse() {
                                    let _ = window.navigate(url);
                                }
                            }
                        });
                    }
                    Err(err) => {
                        let recent = log_lines
                            .lock()
                            .ok()
                            .map(|g| g.iter().cloned().collect::<Vec<_>>().join("\n"))
                            .unwrap_or_default();
                        let full_msg = if recent.is_empty() {
                            err
                        } else {
                            format!("{err}\n\n近期日志：\n{recent}")
                        };
                        let err_handle = handle.clone();
                        let _ = handle.run_on_main_thread(move || {
                            if let Some(window) = err_handle.get_webview_window("main") {
                                show_boot_error(&window, &full_msg);
                            }
                        });
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build DetExam Tauri application");

    app.run(move |_app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            if let Ok(mut slot) = cleanup_slot.lock() {
                if let Some(mut proc) = slot.take() {
                    proc.terminate();
                }
            }
        }
    });
}
