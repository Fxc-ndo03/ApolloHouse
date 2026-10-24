//! Tauri commands for Apollo Desktop

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};
use std::time::SystemTime;
use uuid::Uuid;

use crate::sidecar::SidecarManager;
use crate::state::{AppSettings, AppState, ConnectionStatus, OrbState};

/// Orb window commands
#[tauri::command]
pub async fn show_orb_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn hide_orb_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn show_chat_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("chat") {
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn hide_chat_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("chat") {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn show_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn hide_settings_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("settings") {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Sidecar management commands
#[tauri::command]
pub async fn start_sidecar(
    app: AppHandle,
    state: State<'_, AppState>,
    sidecar: State<'_, SidecarManager>,
    settings: State<'_, Mutex<AppSettings>>,
) -> Result<(), String> {
    let config = settings.lock().unwrap().clone();
    let wake_words = config.wake_words.clone();
    let use_vosk = config.use_vosk_wake;
    let model_dir = config.wake_model_dir.clone();
    let input_device = config.input_device_name.clone();
    let output_device = config.output_device_name.clone();

    sidecar
        .start(
            wake_words,
            use_vosk,
            model_dir,
            app.clone(),
            Some(input_device),
            Some(output_device),
        )
        .await
        .map_err(|e| e.to_string())?;

    state.set_connection_status(ConnectionStatus::Connecting).await;
    eprintln!("[apollo] comando start_sidecar ejecutado, sidecar conectando");
    Ok(())
}

#[tauri::command]
pub async fn stop_sidecar(
    state: State<'_, AppState>,
    sidecar: State<'_, SidecarManager>,
) -> Result<(), String> {
    sidecar.stop().await.map_err(|e| e.to_string())?;
    state.set_connection_status(ConnectionStatus::Disconnected).await;
    Ok(())
}

#[tauri::command]
pub async fn get_sidecar_status(state: State<'_, AppState>) -> Result<SidecarStatus, String> {
    let status = state.get_sidecar_status().await;
    eprintln!(
        "[apollo] comando get_sidecar_status ejecutado: running={} conn={:?}",
        status.running, status.connection_status
    );
    Ok(status)
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SidecarStatus {
    pub running: bool,
    pub connection_status: ConnectionStatus,
    pub current_orb_state: OrbState,
}

/// PC Commands (sent via PcBridge) - these are invoked from frontend to send to sidecar
#[tauri::command]
pub async fn pc_open_app(app: AppHandle, app_name: String, args: Option<String>) -> Result<(), String> {
    send_pc_command(&app, "apps_open", serde_json::json!({ "appName": app_name, "args": args })).await.map(|_| ())
}

// Native Windows command execution (called from sidecar or frontend)
#[tauri::command]
pub async fn execute_pc_open_app(app_name: String, args: Option<String>) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        let target = resolve_app_target(&app_name);
        eprintln!("[pc] abrir '{app_name}' -> {target:?}");

        let (launch_path, launch_args) = match &target {
            AppTarget::StoreAppId(_) => (
                "explorer.exe".to_string(),
                Some(target.launch_argument()),
            ),
            _ => (
                target.launch_path().to_string(),
                args.clone().filter(|a| !a.trim().is_empty()),
            ),
        };
        let mut cmd = Command::new("powershell");
        cmd.creation_flags(0x08000000);
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command"]);

        let ps_script = match launch_args {
            Some(given_args) => format!(
                "Start-Process -FilePath '{}' -ArgumentList '{}' -ErrorAction Stop",
                launch_path.replace("'", "''"),
                given_args.replace("'", "''")
            ),
            None => format!(
                "Start-Process -FilePath '{}' -ErrorAction Stop",
                launch_path.replace("'", "''")
            ),
        };
        cmd.arg(&ps_script);

        match cmd.output() {
            Ok(output) => {
                if output.status.success() {
                    Ok(serde_json::json!({ "ok": true, "app": app_name }))
                } else {
                    let err = String::from_utf8_lossy(&output.stderr);
                    Ok(serde_json::json!({ "ok": false, "error": err.to_string() }))
                }
            }
            Err(e) => Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({ "ok": false, "error": "Solo soportado en Windows" }))
    }
}

/// Adónde apunta un nombre de app, resuelto dinámicamente para no mantener
/// una tabla por aplicación: App Paths del registro, accesos del menú inicio
/// y apps de la tienda (UWP). En ese orden.
#[cfg(target_os = "windows")]
#[derive(Debug, Clone, PartialEq, Eq)]
enum AppTarget {
    DirectPath(String),
    StartMenuShortcut(String),
    StoreAppId(String),
}

#[cfg(target_os = "windows")]
impl AppTarget {
    fn launch_path(&self) -> &str {
        match self {
            AppTarget::DirectPath(path) => path,
            AppTarget::StartMenuShortcut(path) => path,
            AppTarget::StoreAppId(_) => "explorer.exe",
        }
    }

    fn launch_argument(&self) -> String {
        match self {
            AppTarget::StoreAppId(app_id) => format!("shell:AppsFolder\\{app_id}"),
            _ => String::new(),
        }
    }
}

/// Normaliza lo que el modelo manda ("el Bloc de Notas", "Discord.exe") a un
/// nombre canónico en minúsculas para buscarlo en el sistema.
pub(crate) fn normalize_app_name(raw_name: &str) -> String {
    let cleaned = raw_name
        .trim()
        .to_lowercase()
        .trim_end_matches(".exe")
        .trim()
        .to_string();
    let without_article = cleaned
        .strip_prefix("el ")
        .or_else(|| cleaned.strip_prefix("la "))
        .or_else(|| cleaned.strip_prefix("los "))
        .or_else(|| cleaned.strip_prefix("las "))
        .or_else(|| cleaned.strip_prefix("un "))
        .or_else(|| cleaned.strip_prefix("una "))
        .unwrap_or(&cleaned)
        .to_string();
    match without_article.as_str() {
        "bloc de notas" | "bloc" | "notas" | "notepad" => "notepad".to_string(),
        "navegador" | "browser" | "navegar" | "brave" => "brave".to_string(),
        "edge" | "msedge" | "microsoft edge" => "msedge".to_string(),
        "chrome" | "google chrome" => "chrome".to_string(),
        "firefox" => "firefox".to_string(),
        "explorador" | "explorador de archivos" | "archivos" | "carpeta" | "carpetas"
        | "explorer" => "explorer".to_string(),
        "calculadora" | "calc" => "calc".to_string(),
        "spotify" | "musica" | "música" => "spotify".to_string(),
        "codigo" | "código" | "vscode" | "visual studio code" | "code" => "code".to_string(),
        "terminal" | "consola" | "powershell" => "powershell".to_string(),
        "configuracion" | "configuración" | "ajustes" => "ms-settings:".to_string(),
        _ => without_article,
    }
}

#[cfg(target_os = "windows")]
fn expand_env_vars(raw_path: &str) -> String {
    let mut expanded = String::with_capacity(raw_path.len());
    let mut rest = raw_path;
    while let Some(start) = rest.find('%') {
        expanded.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        match after.find('%') {
            Some(end) => {
                let var_name = &after[..end];
                expanded.push_str(
                    &std::env::var(var_name).unwrap_or_else(|_| format!("%{var_name}%")),
                );
                rest = &after[end + 1..];
            }
            None => {
                expanded.push('%');
                rest = after;
            }
        }
    }
    expanded.push_str(rest);
    expanded
}

#[cfg(target_os = "windows")]
fn lookup_app_paths(exe_name: &str) -> Option<String> {
    use windows_registry::{CURRENT_USER, LOCAL_MACHINE};
    let candidates = if exe_name.to_lowercase().ends_with(".exe") {
        vec![exe_name.to_string()]
    } else {
        vec![format!("{exe_name}.exe"), exe_name.to_string()]
    };
    for hive in [LOCAL_MACHINE, CURRENT_USER] {
        for candidate in &candidates {
            let key_path = format!(
                r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{candidate}"
            );
            if let Ok(key) = hive.open(&key_path) {
                if let Ok(target) = key.get_string("") {
                    let expanded = expand_env_vars(target.trim());
                    if !expanded.is_empty() {
                        return Some(expanded);
                    }
                }
            }
        }
    }
    None
}

/// 3 = igual, 2 = prefijo (en cualquier dirección), 1 = contiene, 0 = nada.
fn score_start_menu_match(query: &str, shortcut_stem: &str) -> u8 {
    let query = query.trim().to_lowercase();
    let stem = shortcut_stem.trim().to_lowercase();
    if query.is_empty() || stem.is_empty() {
        return 0;
    }
    if query == stem {
        return 3;
    }
    if stem.starts_with(&query) || query.starts_with(&stem) {
        return 2;
    }
    if stem.contains(&query) || query.contains(&stem) {
        return 1;
    }
    0
}

#[cfg(target_os = "windows")]
fn find_start_menu_shortcut(query: &str) -> Option<String> {
    use std::path::PathBuf;
    fn collect_shortcuts(directory: PathBuf, found: &mut Vec<(String, String)>, depth: u8) {
        if depth == 0 {
            return;
        }
        let entries = match std::fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(_) => return,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_shortcuts(path, found, depth - 1);
            } else if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("lnk")) {
                let stem = path
                    .file_stem()
                    .and_then(|stem| stem.to_str())
                    .unwrap_or("")
                    .to_string();
                found.push((stem, path.to_string_lossy().to_string()));
            }
        }
    }

    let mut menu_roots = Vec::new();
    if let Some(roaming) = dirs::data_dir() {
        menu_roots.push(roaming.join("Microsoft").join("Windows").join("Start Menu").join("Programs"));
    }
    if let Ok(program_data) = std::env::var("PROGRAMDATA") {
        menu_roots.push(
            PathBuf::from(program_data)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs"),
        );
    }
    let mut candidates: Vec<(String, String)> = Vec::new();
    for root in menu_roots {
        collect_shortcuts(root, &mut candidates, 5);
    }
    candidates.sort_by(|left, right| {
        score_start_menu_match(query, &right.0)
            .cmp(&score_start_menu_match(query, &left.0))
            .then_with(|| left.0.len().cmp(&right.0.len()))
    });
    let best = candidates.first()?;
    if score_start_menu_match(query, &best.0) == 0 {
        return None;
    }
    Some(best.1.clone())
}

#[cfg(target_os = "windows")]
fn find_store_app_id(query: &str) -> Option<String> {
    use std::process::Command;
    let safe_query = query.replace("'", "").replace('"', "").replace(';', "");
    let script = format!(
        "Get-StartApps | Where-Object {{ $_.Name -like '*{safe_query}*' }} | Select-Object -First 3 Name, AppID | ConvertTo-Json -Compress"
    );
    let output = Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let payload: serde_json::Value = serde_json::from_slice(&output.stdout).ok()?;
    let entries: Vec<serde_json::Value> = match payload {
        serde_json::Value::Array(items) => items,
        single => vec![single],
    };
    entries.into_iter().find_map(|entry| {
        entry
            .get("AppID")
            .and_then(|id| id.as_str())
            .map(|id| id.to_string())
    })
}

#[cfg(target_os = "windows")]
fn resolve_app_target(app_name: &str) -> AppTarget {
    let trimmed = app_name.trim();
    if trimmed.contains(['\\', '/'])
        || trimmed.to_lowercase().ends_with(".exe")
        || trimmed.to_lowercase().ends_with(".lnk")
        || trimmed.to_lowercase().ends_with(".msc")
    {
        return AppTarget::DirectPath(trimmed.to_string());
    }
    if let Some(registered_path) = lookup_app_paths(trimmed) {
        return AppTarget::DirectPath(registered_path);
    }
    if let Some(shortcut_path) = find_start_menu_shortcut(trimmed) {
        return AppTarget::StartMenuShortcut(shortcut_path);
    }
    if let Some(store_id) = find_store_app_id(trimmed) {
        return AppTarget::StoreAppId(store_id);
    }
    AppTarget::DirectPath(trimmed.to_string())
}

#[tauri::command]
pub async fn execute_pc_focus_app(app_name: String) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let ps_script = format!(
            r#"
            Add-Type @"
            using System;
            using System.Runtime.InteropServices;
            public class WinAPI {{
                [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
                [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
                [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
            }}
"@
            $processes = Get-Process -Name '{}' -ErrorAction SilentlyContinue
            foreach ($p in $processes) {{
                if ($p.MainWindowHandle -ne 0) {{
                    if ([WinAPI]::IsIconic($p.MainWindowHandle)) {{
                        [WinAPI]::ShowWindowAsync($p.MainWindowHandle, 9) # SW_RESTORE
                    }}
                    [WinAPI]::SetForegroundWindow($p.MainWindowHandle)
                    break
                }}
            }}
            "#,
            app_name.replace("'", "''")
        );

        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_script]);

        match cmd.output() {
            Ok(output) => {
                if output.status.success() {
                    Ok(serde_json::json!({ "ok": true, "app": app_name }))
                } else {
                    let err = String::from_utf8_lossy(&output.stderr);
                    Ok(serde_json::json!({ "ok": false, "error": err.to_string() }))
                }
            }
            Err(e) => Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({ "ok": false, "error": "Solo soportado en Windows" }))
    }
}

#[tauri::command]
pub async fn execute_pc_close_app(app_name: String) -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let ps_script = format!(
            "Stop-Process -Name '{}' -Force -ErrorAction SilentlyContinue",
            app_name.replace("'", "''")
        );

        let mut cmd = Command::new("powershell");
        cmd.args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", &ps_script]);

        match cmd.output() {
            Ok(output) => {
                if output.status.success() {
                    Ok(serde_json::json!({ "ok": true, "app": app_name }))
                } else {
                    let err = String::from_utf8_lossy(&output.stderr);
                    Ok(serde_json::json!({ "ok": false, "error": err.to_string() }))
                }
            }
            Err(e) => Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({ "ok": false, "error": "Solo soportado en Windows" }))
    }
}

#[tauri::command]
pub async fn execute_pc_lock_screen() -> Result<serde_json::Value, String> {
    #[cfg(target_os = "windows")]
    {
        use std::process::Command;
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["user32.dll", "LockWorkStation"]);

        match cmd.output() {
            Ok(output) => {
                if output.status.success() {
                    Ok(serde_json::json!({ "ok": true }))
                } else {
                    let err = String::from_utf8_lossy(&output.stderr);
                    Ok(serde_json::json!({ "ok": false, "error": err.to_string() }))
                }
            }
            Err(e) => Ok(serde_json::json!({ "ok": false, "error": e.to_string() })),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(serde_json::json!({ "ok": false, "error": "Solo soportado en Windows" }))
    }
}

#[tauri::command]
pub async fn pc_focus_app(app: AppHandle, app_name: String) -> Result<(), String> {
    send_pc_command(&app, "apps_focus", serde_json::json!({ "appName": app_name })).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_close_app(app: AppHandle, app_name: String) -> Result<(), String> {
    send_pc_command(&app, "apps_close", serde_json::json!({ "appName": app_name })).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_lock_screen(app: AppHandle) -> Result<(), String> {
    send_pc_command(&app, "lock_screen", serde_json::json!({})).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_list_apps(app: AppHandle) -> Result<serde_json::Value, String> {
    send_pc_command(&app, "apps_list", serde_json::json!({})).await
}

#[tauri::command]
pub async fn pc_spotify_play(app: AppHandle) -> Result<(), String> {
    send_pc_command(&app, "spotify_play", serde_json::json!({})).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_spotify_pause(app: AppHandle) -> Result<(), String> {
    send_pc_command(&app, "spotify_pause", serde_json::json!({})).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_spotify_next(app: AppHandle) -> Result<(), String> {
    send_pc_command(&app, "spotify_next", serde_json::json!({})).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_spotify_previous(app: AppHandle) -> Result<(), String> {
    send_pc_command(&app, "spotify_previous", serde_json::json!({})).await.map(|_| ())
}

#[tauri::command]
pub async fn pc_spotify_get_state(app: AppHandle) -> Result<serde_json::Value, String> {
    send_pc_command(&app, "spotify_get_state", serde_json::json!({})).await
}

async fn send_pc_command(
    app: &AppHandle,
    command_type: &str,
    extra: serde_json::Value,
) -> Result<serde_json::Value, String> {
    // Emit to sidecar which forwards to PcBridge
    let id = Uuid::new_v4().to_string();
    let mut fields = serde_json::Map::new();
    fields.insert(
        "type".to_string(),
        serde_json::Value::String(command_type.to_string()),
    );
    fields.insert("id".to_string(), serde_json::Value::String(id.clone()));
    if let serde_json::Value::Object(extra_fields) = extra {
        fields.extend(extra_fields);
    }
    fields.insert(
        "ts".to_string(),
        serde_json::Value::Number(chrono::Utc::now().timestamp_millis().into()),
    );
    let message = serde_json::Value::Object(fields);

    app.emit("pc-command", message).map_err(|e| e.to_string())?;

    // For now return success; the sidecar will handle the actual WebSocket send
    Ok(serde_json::json!({ "id": id, "sent": true }))
}

/// Settings
#[tauri::command]
pub async fn get_settings(settings: State<'_, Mutex<AppSettings>>) -> Result<AppSettingsData, String> {
    let s = settings.lock().unwrap();
    let secret_diag = if s.device_shared_secret.is_empty() { "(vacio)" } else { "(ok)" };
    eprintln!(
        "[apollo] comando get_settings ejecutado: url={} secret={secret_diag}",
        if s.worker_url.is_empty() { "(vacia)" } else { "(ok)" }
    );
    Ok(AppSettingsData {
        worker_url: s.worker_url.clone(),
        device_shared_secret: s.device_shared_secret.clone(),
        wake_words: s.wake_words.clone(),
        use_vosk_wake: s.use_vosk_wake,
        wake_model_dir: s.wake_model_dir.clone(),
        response_output_target: s.response_output_target.clone(),
        autostart_enabled: s.autostart_enabled,
        tts_provider: s.tts_provider.clone(),
        tts_voice: s.tts_voice.clone(),
        tts_language: s.tts_language.clone(),
        tts_speed: s.tts_speed,
        input_device_name: s.input_device_name.clone(),
        output_device_name: s.output_device_name.clone(),
        device_preferences: s.device_preferences.clone(),
    })
}

#[tauri::command]
pub async fn update_settings(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    data: AppSettingsData,
) -> Result<(), String> {
    let mut updated = settings.lock().unwrap().clone();
    let had_secret = !updated.device_shared_secret.is_empty();
    let new_secret = data.device_shared_secret.clone();
    updated.worker_url = data.worker_url;
    // Solo sobrescribir el secret si viene no vacío. Si viene vacío y ya existía,
    // preservar el secret existente para no destruir la configuración persistida.
    if !new_secret.is_empty() {
        updated.device_shared_secret = new_secret;
    } else if had_secret {
        // Secret existente se preserva — no se sobrescribe con vacío
    }
    updated.wake_words = data.wake_words;
    updated.use_vosk_wake = data.use_vosk_wake;
    updated.wake_model_dir = data.wake_model_dir;
    updated.response_output_target = data.response_output_target;
    updated.autostart_enabled = data.autostart_enabled;
    updated.tts_provider = data.tts_provider;
    updated.tts_voice = data.tts_voice;
    updated.tts_language = data.tts_language;
    updated.tts_speed = data.tts_speed;
    if !data.input_device_name.trim().is_empty() {
        updated.input_device_name = data.input_device_name;
    }
    if !data.output_device_name.trim().is_empty() {
        updated.output_device_name = data.output_device_name;
    }
    updated.device_preferences = data.device_preferences;
    updated.save(&app).await.map_err(|e| e.to_string())?;
    *settings.lock().unwrap() = updated.clone();
    eprintln!("[apollo] update_settings: secret={}", if updated.device_shared_secret.is_empty() { "(vacio)" } else { "(ok)" });
    Ok(())
}

// ---------------------------------------------------------------------------
// FASE 2.3 — cuenta multiusuario
// ---------------------------------------------------------------------------

#[derive(Serialize)]
pub struct AccountStatus {
    pub authenticated: bool,
    pub account_id: String,
    pub email: String,
    pub session_present: bool,
    pub session_valid: bool,
}

#[derive(Deserialize)]
pub struct AccountCredentials {
    pub email: String,
    pub password: String,
}

fn account_settings_snapshot(settings: &State<'_, Mutex<AppSettings>>) -> AppSettings {
    settings.lock().unwrap().clone()
}

/// Estado de la cuenta local: sesión viva en Credential Manager + accountId.
#[tauri::command]
pub async fn account_status(
    settings: State<'_, Mutex<AppSettings>>,
) -> Result<AccountStatus, String> {
    let stored = account_settings_snapshot(&settings);
    let session_token = crate::secret_store::read_session_token()
        .ok()
        .filter(|token| !token.is_empty());
    let session_present = session_token.is_some();
    let account_id = stored.account_id.trim().to_string();
    let email = stored.account_email.trim().to_string();
    let session_valid = match (
        session_token.as_deref(),
        crate::account::AccountAuthClient::from_worker_url(&stored.worker_url),
    ) {
        (Some(token), Some(client)) if !account_id.is_empty() => client
            .resolve_session_account(token)
            .map(|resolved| resolved.as_deref() == Some(account_id.as_str()))
            .unwrap_or(false),
        _ => false,
    };
    Ok(AccountStatus {
        authenticated: session_valid,
        account_id,
        email,
        session_present,
        session_valid,
    })
}

/// Registro + login (según el backend, ambos emiten sesión) y enrolamiento
/// del dispositivo con la cuenta autenticada.
async fn authenticate_and_enroll(
    app: &AppHandle,
    settings: &State<'_, Mutex<AppSettings>>,
    credentials: &AccountCredentials,
    is_registration: bool,
) -> Result<AccountStatus, String> {
    let stored = account_settings_snapshot(settings);
    let client = crate::account::AccountAuthClient::from_worker_url(&stored.worker_url)
        .ok_or_else(|| "la URL del Worker no es valida".to_string())?;
    let issued = if is_registration {
        client.register(&credentials.email, &credentials.password)
    } else {
        client.login(&credentials.email, &credentials.password)
    }
    .map_err(|error| format!("{error:?}"))?;
    let device_id = if stored.installation_id.trim().is_empty() {
        format!("desktop:{}", uuid::Uuid::new_v4())
    } else {
        stored.installation_id.clone()
    };
    let enrolled = client
        .enroll_device(&issued.session_token, &device_id, "desktop", &device_id)
        .map_err(|error| match error {
            crate::account::AccountAuthError::Unreachable => {
                "no se pudo contactar al Worker para enrolar esta PC".to_string()
            }
            crate::account::AccountAuthError::SessionExpired => {
                "el Worker rechazó la sesión; volvé a iniciar sesión".to_string()
            }
            _ => "el Worker no confirmó el enrolamiento de esta PC".to_string(),
        })?;
    if !enrolled {
        return Err("el Worker no confirmó el enrolamiento de esta PC".to_string());
    }
    // No guardar una sesión si esta instalación no quedó vinculada a la cuenta.
    let store_outcome = crate::secret_store::store_session_token(&issued.session_token);
    if store_outcome != crate::secret_store::SecretStoreOutcome::Ok {
        return Err("el almacen seguro no esta disponible".to_string());
    }
    let mut updated = stored;
    updated.account_id = issued.account_id.clone();
    updated.account_email = credentials.email.trim().to_lowercase();
    if updated.installation_id.trim().is_empty() {
        updated.installation_id = device_id;
    }
    updated.save(app).await.map_err(|e| e.to_string())?;
    *settings.lock().unwrap() = updated;
    Ok(AccountStatus {
        authenticated: true,
        account_id: issued.account_id,
        email: credentials.email.trim().to_lowercase(),
        session_present: true,
        session_valid: true,
    })
}

#[tauri::command]
pub async fn account_register(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    credentials: AccountCredentials,
) -> Result<AccountStatus, String> {
    authenticate_and_enroll(&app, &settings, &credentials, true).await
}

#[tauri::command]
pub async fn account_login(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    credentials: AccountCredentials,
) -> Result<AccountStatus, String> {
    authenticate_and_enroll(&app, &settings, &credentials, false).await
}

/// Logout LOCAL: borra sesión y cuenta de este equipo. NO toca la cuenta del
/// servidor, la memoria, ni otros dispositivos. La sesión del servidor se
/// revoca además del lado remoto cuando es posible.
#[tauri::command]
pub async fn account_logout(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    pcbridge: State<'_, crate::pcbridge::PcBridgeManager>,
    cloudcore: State<'_, crate::cloudcore::CloudCoreManager>,
) -> Result<AccountStatus, String> {
    // Los sockets conservan su identidad en memoria: cerrarlos antes de
    // revocar/borrar la sesión impide ejecutar acciones de la cuenta saliente.
    pcbridge.stop().await;
    cloudcore.stop().await;
    let stored = account_settings_snapshot(&settings);
    if let Ok(token) = crate::secret_store::read_session_token() {
        if let Some(client) = crate::account::AccountAuthClient::from_worker_url(&stored.worker_url) {
            // Revocar en el servidor es best-effort: el logout local no puede
            // quedar bloqueado por un Worker inalcanzable.
            let _ = client.logout(&token);
        }
    }
    let _ = crate::secret_store::delete_session_token();
    let mut updated = account_settings_snapshot(&settings);
    updated.account_id = String::new();
    updated.account_email = String::new();
    updated.save(&app).await.map_err(|e| e.to_string())?;
    *settings.lock().unwrap() = updated;
    Ok(AccountStatus {
        authenticated: false,
        account_id: String::new(),
        email: String::new(),
        session_present: false,
        session_valid: false,
    })
}

/// Obtiene las preferencias de dispositivo guardadas.
#[tauri::command]
pub async fn get_device_preferences(settings: State<'_, Mutex<AppSettings>>) -> Result<crate::state::DevicePreferences, String> {
    let s = settings.lock().unwrap();
    Ok(s.device_preferences.clone())
}

/// Actualiza la preferencia de dispositivo.
#[tauri::command]
pub async fn update_device_preference(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    device_type: String,
    device_name: String,
    device_index: i32,
) -> Result<(), String> {
    let mut updated = settings.lock().unwrap().clone();
    if device_type == "input" {
        updated.device_preferences.input_device_name = device_name.clone();
        updated.device_preferences.input_device_index = device_index;
        updated.input_device_name = device_name.clone();
    } else if device_type == "output" {
        updated.device_preferences.output_device_name = device_name.clone();
        updated.device_preferences.output_device_index = device_index;
        updated.output_device_name = device_name.clone();
    }
    updated.device_preferences.last_validated = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().as_secs_f64();
    updated.save(&app).await.map_err(|e| e.to_string())?;
    *settings.lock().unwrap() = updated.clone();
    eprintln!("[apollo] update_device_preference: type={} name={} index={}", device_type, device_name, device_index);
    Ok(())
}

/// Establece el device_shared_secret directamente (para setup inicial o recuperación).
/// Siempre sobrescribe — el secret nunca se pierde una vez guardado.
#[tauri::command]
pub async fn set_device_shared_secret(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    secret: String,
) -> Result<(), String> {
    let mut stored = settings.lock().unwrap().clone();
    stored.device_shared_secret = secret;
    stored.save(&app).await.map_err(|e| e.to_string())?;
    *settings.lock().unwrap() = stored.clone();
    let secret_diag = if stored.device_shared_secret.is_empty() { "(vacio)" } else { "(ok)" };
    eprintln!("[apollo] set_device_shared_secret: secret={secret_diag}");
    Ok(())
}

/// Aplica el target de salida de audio al instante (radios de Settings).
#[tauri::command]
pub async fn set_response_output_target(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    target: String,
) -> Result<(), String> {
    if target != "pc" && target != "server" {
        return Err(format!("target '{target}' inválido (pc o server)"));
    }
    {
        let mut stored = settings.lock().unwrap().clone();
        stored.response_output_target = target.clone();
        stored.save(&app).await.map_err(|e| e.to_string())?;
        *settings.lock().unwrap() = stored;
    }
    Ok(())
}

/// Autostart con Windows (tauri-plugin-autostart + persistencia en settings)
#[tauri::command]
pub fn get_autostart_enabled(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_autostart_enabled(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    enabled: bool,
) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let manager = app.autolaunch();
    if enabled {
        manager.enable()
    } else {
        manager.disable()
    }
    .map_err(|e| e.to_string())?;
    let mut stored = settings.lock().unwrap().clone();
    stored.autostart_enabled = enabled;
    stored.save(&app).await.map_err(|e| e.to_string())?;
    *settings.lock().unwrap() = stored;
    Ok(())
}

#[tauri::command]
pub async fn set_mic_muted(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    sidecar: State<'_, SidecarManager>,
    muted: bool,
) -> Result<(), String> {
    {
        let mut stored = settings.lock().unwrap().clone();
        stored.mic_muted = muted;
        stored.save(&app).await.map_err(|e| e.to_string())?;
        *settings.lock().unwrap() = stored;
    }
    sidecar
        .send_json(&serde_json::json!({ "action": "set_mic_muted", "muted": muted }))
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn set_tts_muted(
    app: AppHandle,
    settings: State<'_, Mutex<AppSettings>>,
    sidecar: State<'_, SidecarManager>,
    muted: bool,
) -> Result<(), String> {
    {
        let mut stored = settings.lock().unwrap().clone();
        stored.tts_muted = muted;
        stored.save(&app).await.map_err(|e| e.to_string())?;
        *settings.lock().unwrap() = stored;
    }
    sidecar
        .send_json(&serde_json::json!({ "action": "set_tts_muted", "muted": muted }))
        .await
        .or_else(|_| {
            // sidecar puede no estar aún; el estado persiste igual y se aplica al conectar
            Ok::<(), String>(())
        })?;
    Ok(())
}

/// Companion del PcBridge DO (comandos por voz hacia esta PC)
#[tauri::command]
pub async fn start_pcbridge(
    app: AppHandle,
    bridge: State<'_, crate::pcbridge::PcBridgeManager>,
    settings: State<'_, Mutex<AppSettings>>,
) -> Result<(), String> {
    let config = settings.lock().unwrap().clone();
    let secret_diag = if config.device_shared_secret.is_empty() { "(vacio)" } else { "(ok)" };
    eprintln!("[apollo] pcbridge: start config worker={} secret={secret_diag}", !config.worker_url.is_empty());
    // FASE 2.4: con sesión de cuenta el bridge va autenticado con Bearer y
    // declara su deviceId persistente en el hello; sin sesión, camino legacy.
    let session_token = crate::secret_store::read_session_token().ok().filter(|t| !t.is_empty());
    if config.worker_url.is_empty()
        || config.device_shared_secret.is_empty() && session_token.is_none()
    {
        return Err("Worker URL y Device Shared Secret son requeridos".into());
    }
    let device_id = if config.account_id.trim().is_empty() {
        None
    } else {
        Some(
            if config.installation_id.trim().is_empty() {
                format!("desktop:{}", uuid::Uuid::new_v4())
            } else {
                config.installation_id.clone()
            },
        )
    };
    bridge
        .start(
            app.clone(),
            config.worker_url,
            config.device_shared_secret,
            session_token,
            device_id,
        )
        .await;
    Ok(())
}

#[tauri::command]
pub async fn stop_pcbridge(
    bridge: State<'_, crate::pcbridge::PcBridgeManager>,
) -> Result<(), String> {
    bridge.stop().await;
    Ok(())
}

#[tauri::command]
pub async fn pcbridge_status(
    bridge: State<'_, crate::pcbridge::PcBridgeManager>,
) -> Result<PcBridgeStatus, String> {
    Ok(PcBridgeStatus {
        running: bridge.is_running(),
        connected: bridge.is_connected(),
        authorization_rejected: bridge.is_authorization_rejected(),
    })
}

/// Cloud Core management commands (direct WebSocket to Worker)
#[tauri::command]
pub async fn start_cloud_core(
    app: AppHandle,
    bridge: State<'_, crate::cloudcore::CloudCoreManager>,
    settings: State<'_, Mutex<AppSettings>>,
) -> Result<(), String> {
    let config = settings.lock().unwrap().clone();
    let secret_diag = if config.device_shared_secret.is_empty() { "(vacio)" } else { "(ok)" };
    eprintln!("[apollo] cloudcore: start config worker={} secret={secret_diag}", !config.worker_url.is_empty());
    if config.worker_url.is_empty() || config.device_shared_secret.is_empty() {
        return Err("Worker URL y Device Shared Secret son requeridos".into());
    }
    let device_id = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "apollo-desktop".to_string());
    bridge
        .start(
            app.clone(),
            config.worker_url,
            crate::cloudcore::ConversationAuth::LegacyDeviceSecret(config.device_shared_secret),
            device_id,
        )
        .await;
    Ok(())
}

#[tauri::command]
pub async fn stop_cloud_core(
    bridge: State<'_, crate::cloudcore::CloudCoreManager>,
) -> Result<(), String> {
    bridge.stop().await;
    Ok(())
}

#[tauri::command]
pub async fn cloud_core_status(
    bridge: State<'_, crate::cloudcore::CloudCoreManager>,
) -> Result<CloudCoreStatus, String> {
    Ok(CloudCoreStatus {
        running: bridge.is_running(),
        connected: bridge.is_connected(),
    })
}

#[tauri::command]
pub async fn send_text_to_cloud_core(
    bridge: State<'_, crate::cloudcore::CloudCoreManager>,
    settings: State<'_, std::sync::Mutex<AppSettings>>,
    text: String,
    request_id: Option<String>,
) -> Result<(), String> {
    if !bridge.is_connected() {
        eprintln!("[text-debug] cloudcore-send=error not-connected");
        return Err("Apollo no está conectado al Worker (reintentando conexión). Probá de nuevo en unos segundos.".to_string());
    }
    let config = settings.lock().unwrap().clone();
    let tts_config = Some(crate::cloudcore::TtsConfig {
        provider: config.tts_provider,
        voice: config.tts_voice,
        language: config.tts_language,
        speed: config.tts_speed,
    });
    let result = bridge.send_text(&text, tts_config, None, None, request_id).await;
    match &result {
        Ok(request_id) => eprintln!("[text-debug] cloudcore-send=ok request_id={}", request_id),
        Err(e) => eprintln!("[text-debug] cloudcore-send=error {e}"),
    }
    result.map(|_| ()).map_err(|e| e.to_string())
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct CloudCoreStatus {
    pub running: bool,
    pub connected: bool,
}

/// Manual push-to-talk hacia el sidecar (empujon manual, no reemplaza al wake word)
#[tauri::command]
pub async fn manual_listen_start(
    sidecar: State<'_, SidecarManager>,
) -> Result<(), String> {
    sidecar
        .send_action("start_listening")
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn manual_listen_stop(
    sidecar: State<'_, SidecarManager>,
) -> Result<(), String> {
    sidecar
        .send_action("stop_listening")
        .await
        .map_err(|e| e.to_string())
}

/// Texto y confirmaciones UI -> Worker via stdin del sidecar.
/// (El evento Tauri 'pc-command' no cruza procesos: esto si llega.)
#[tauri::command]
pub async fn send_text_to_sidecar(
    sidecar: State<'_, SidecarManager>,
    text: String,
) -> Result<(), String> {
    sidecar
        .send_json(&serde_json::json!({ "action": "send_text", "text": text }))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn send_confirm_to_sidecar(
    sidecar: State<'_, SidecarManager>,
    ok: bool,
) -> Result<(), String> {
    sidecar
        .send_json(&serde_json::json!({ "action": "send_confirm", "ok": ok }))
        .await
        .map_err(|e| e.to_string())
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PcBridgeStatus {
    pub running: bool,
    pub connected: bool,
    pub authorization_rejected: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AppSettingsData {
    pub worker_url: String,
    #[serde(default)]
    pub device_shared_secret: String,
    pub wake_words: Vec<String>,
    pub use_vosk_wake: bool,
    pub wake_model_dir: Option<String>,
    pub response_output_target: String,
    pub autostart_enabled: bool,
    pub tts_provider: String,
    pub tts_voice: String,
    pub tts_language: String,
    pub tts_speed: f64,
    #[serde(default = "crate::state::default_input_device_name")]
    pub input_device_name: String,
    #[serde(default = "crate::state::default_output_device_name")]
    pub output_device_name: String,
    #[serde(default)]
    pub device_preferences: crate::state::DevicePreferences,
}

/// Protocol message handler (called from sidecar)
#[tauri::command]
pub async fn on_protocol_message(
    app: AppHandle,
    state: State<'_, AppState>,
    message: ProtocolMessage,
) -> Result<(), String> {
    match message {
        ProtocolMessage::UiState(msg) => {
            state.set_orb_state(OrbState::from_ui_state(&msg.state)).await;
            app.emit("orb-state-change", &msg.state).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::TtsStart(msg) => {
            state.set_orb_state(OrbState::Speaking).await;
            app.emit("tts-start", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::TtsEnd => {
            state.set_orb_state(OrbState::Idle).await;
            app.emit("tts-end", ()).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::TtsAborted => {
            state.set_orb_state(OrbState::Idle).await;
            app.emit("tts-aborted", ()).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::TurnEnd(msg) => {
            app.emit("turn-end", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::ConfirmRequest(msg) => {
            app.emit("confirm-request", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::Error(msg) => {
            state.set_orb_state(OrbState::Error).await;
            app.emit("error", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::PlayEffect(msg) => {
            app.emit("play-effect", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::AlarmRing(msg) => {
            state.set_orb_state(OrbState::Alarm).await;
            app.emit("alarm-ring", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::SetResponseOutputTarget(msg) => {
            app.emit("response-output-target", msg).map_err(|e| e.to_string())?;
        }
        ProtocolMessage::ConnectionState(msg) => {
            let status = match msg.state.as_str() {
                "disconnected" => ConnectionStatus::Disconnected,
                "connecting" => ConnectionStatus::Connecting,
                "connected" => ConnectionStatus::Connected,
                "authenticated" => ConnectionStatus::Authenticated,
                "error" => ConnectionStatus::Error(msg.error.unwrap_or_else(|| "unknown".to_string())),
                _ => ConnectionStatus::Disconnected,
            };
            state.set_connection_status(status).await;
        }
    }
    Ok(())
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(tag = "type")]
pub enum ProtocolMessage {
    UiState(UiStateMessage),
    TtsStart(TtsStartMessage),
    TtsEnd,
    TtsAborted,
    TurnEnd(TurnEndMessage),
    ConfirmRequest(ConfirmRequestMessage),
    Error(ErrorMessage),
    PlayEffect(PlayEffectMessage),
    AlarmRing(AlarmRingMessage),
    SetResponseOutputTarget(SetResponseOutputTargetMessage),
    ConnectionState(ConnectionStateMessage),
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct UiStateMessage {
    pub state: String,
    pub speech_mode: String,
    pub caption: Option<String>,
    pub focus_remaining_sec: Option<u32>,
    pub emotion: Option<String>,
    pub accent_color: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TtsStartMessage {
    pub format: String,
    pub bytes: Option<u64>,
    pub sequence: Option<u64>,
    pub sample_rate: Option<u32>,
    pub channels: Option<u32>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct TurnEndMessage {
    pub expects_reply: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConfirmRequestMessage {
    pub id: String,
    pub summary: String,
    pub expires_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ErrorMessage {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct PlayEffectMessage {
    pub name: String,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AlarmRingMessage {
    pub id: String,
    pub label: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SetResponseOutputTargetMessage {
    pub target: String,
    pub ts: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ConnectionStateMessage {
    pub state: String,
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_spanish_names_to_executables() {
        assert_eq!(normalize_app_name("bloc de notas"), "notepad");
        assert_eq!(normalize_app_name("El Bloc de Notas"), "notepad");
        assert_eq!(normalize_app_name("Discord.exe"), "discord");
        assert_eq!(normalize_app_name("  Spotify  "), "spotify");
        assert_eq!(normalize_app_name("la calculadora"), "calc");
        assert_eq!(normalize_app_name("Brave"), "brave");
    }

    #[test]
    fn scores_start_menu_matches_by_closeness() {
        assert_eq!(score_start_menu_match("discord", "Discord"), 3);
        assert_eq!(score_start_menu_match("dis", "Discord"), 2);
        assert_eq!(score_start_menu_match("cord", "Discord"), 1);
        assert_eq!(score_start_menu_match("brave", "Spotify"), 0);
        assert_eq!(score_start_menu_match("", "Spotify"), 0);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn expands_percent_env_vars() {
        std::env::set_var("APOLLO_TEST_VAR", "C:\\Test");
        assert_eq!(
            expand_env_vars("%APOLLO_TEST_VAR%\\app.exe"),
            "C:\\Test\\app.exe"
        );
        assert_eq!(expand_env_vars("sin variables"), "sin variables");
        std::env::remove_var("APOLLO_TEST_VAR");
    }
}
