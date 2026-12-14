//! QT Chart backend: market data from OKX for the chart window, alert notifications, and the window itself.
//! The page can call only the commands below, and only those listed in capabilities/default.json
//! (build.rs declares them; anything else is refused).

mod bars;
mod chips;
mod mcp;
mod okx;
mod prefs;
mod store;
mod stream;
mod sync;
mod toast;
mod trade;
mod window;
mod ws;

use okx::{Candle, Client, Instrument, Pair};
use std::collections::HashMap;
use std::path::PathBuf;
use store::Store;
use stream::Live;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use trade::{Account, AmendReq, ClosedPos, KeyStatus, OrderInfo, OrderReq, Placed, Trader};

struct AppState {
    client: Client,
    live: Live,
    /// Where prefs.json lives.
    config_dir: PathBuf,
    store: Store,
    trader: Trader,
    /// Following the OKX account (sync.rs).
    sync: sync::Syncer,
    /// Paces the 籌碼 requests of every chart (chips.rs).
    chips: chips::Chips,
}

fn check(inst_id: &str, bar: &str) -> Result<(), String> {
    if okx::valid_inst(inst_id) && okx::valid_bar(bar) {
        Ok(())
    } else {
        Err(format!("不支援的商品或週期：{inst_id} {bar}"))
    }
}

/// Live USDT perpetuals, most traded first.
#[tauri::command]
async fn list_instruments(state: State<'_, AppState>) -> Result<Vec<Instrument>, String> {
    state.client.instruments().await
}

/// About `count` bars ending now, or ending just before `before` (UTC ms), oldest first.
#[tauri::command]
async fn get_candles(
    state: State<'_, AppState>,
    inst_id: String,
    bar: String,
    before: Option<i64>,
    count: Option<usize>,
) -> Result<Vec<Candle>, String> {
    check(&inst_id, &bar)?;
    let spec = bars::spec(&bar).ok_or_else(|| format!("不支援的週期：{bar}"))?;
    let count = count.unwrap_or(500).clamp(1, 3000);
    if spec.hist_n == 1 {
        return state.client.candles(&inst_id, spec.hist, before, count).await;
    }
    // put together from shorter OKX bars: one extra bar's worth, so the oldest one is whole
    let n = spec.hist_n as usize;
    let parts = state.client.candles(&inst_id, spec.hist, before, (count * n + n - 1).min(8000)).await?;
    let mut out = bars::group(&spec, &parts, bars::okx_sec(spec.hist), true);
    if out.len() > count {
        out.drain(..out.len() - count);
    }
    Ok(out)
}

/// 籌碼 for the panes under the chart: one page, oldest first. `kind`: "oi" (open interest), "ls" (long / short
/// account ratio) on an OKX statistics `period`, or "funding" (settled rates; no period). Without `end`: the newest
/// rows; with it (UTC ms): the rows before that time.
#[tauri::command]
async fn get_chips(
    state: State<'_, AppState>,
    inst_id: String,
    kind: String,
    period: String,
    end: Option<i64>,
) -> Result<Vec<chips::Point>, String> {
    let k = chips::Kind::parse(&kind).ok_or_else(|| format!("不支援的籌碼資料：{kind}"))?;
    if !okx::valid_inst(&inst_id) || (k != chips::Kind::Funding && !chips::valid_period(&period)) {
        return Err(format!("不支援的商品或週期：{inst_id} {period}"));
    }
    state.chips.get(&state.client, &inst_id, k, &period, end).await
}

/// Live candles ("candle" events) for exactly these symbols and timeframes: the charts on screen, the
/// symbols with alerts (1m), the tabs. Replaces the previous list; an empty list stops.
#[tauri::command]
fn set_streams(app: AppHandle, state: State<'_, AppState>, pairs: Vec<Pair>) -> Result<(), String> {
    if pairs.len() > stream::MAX_PAIRS {
        return Err(format!("最多同時接收 {} 組即時報價", stream::MAX_PAIRS));
    }
    if let Some(bad) = pairs.iter().find(|p| !p.valid()) {
        return Err(format!("不支援的商品或週期：{} {}", bad.inst_id, bad.bar));
    }
    state.live.set(app, state.client.clone(), pairs);
    Ok(())
}

/// An alert went off: flash the taskbar button when the window is in the background, and show a Windows
/// notification when `system` is on (with the system sound when `sound` is on); clicking it opens `inst_id`
/// (toast.rs). Text is cut to a sane length.
#[tauri::command]
fn alert_notify(
    app: AppHandle, window: WebviewWindow, title: String, body: String, system: bool, sound: bool, inst_id: Option<String>,
) -> Result<(), String> {
    if !window.is_focused().unwrap_or(false) {
        let _ = window.request_user_attention(Some(tauri::UserAttentionType::Critical));
    }
    if !system {
        return Ok(());
    }
    let title: String = title.chars().take(80).collect();
    let body: String = body.chars().take(300).collect();
    let inst_id = inst_id.filter(|s| s.len() <= 40 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')).unwrap_or_default();
    toast::show(&app, &window, &title, &body, sound, inst_id)
}

/// Everything saved (settings, drawings, alerts), read once when the page starts.
#[tauri::command]
fn store_load(state: State<'_, AppState>) -> Result<HashMap<String, String>, String> {
    state.store.load()
}

/// Save one value right away. Runs on the main thread, so saves land in the order they were made.
#[tauri::command]
fn store_set(state: State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    state.store.set(&key, &value)
}

#[tauri::command]
fn store_remove(state: State<'_, AppState>, key: String) -> Result<(), String> {
    state.store.remove(&key)
}

/// Is an OKX API key set (and its first and last characters)? The secret itself never comes back to the page.
#[tauri::command]
fn trade_status(state: State<'_, AppState>) -> KeyStatus {
    state.trader.status()
}

/// Check the key on the account, then keep it sealed with the unlock password. Returns the account.
#[tauri::command]
async fn trade_set_keys(
    app: AppHandle, state: State<'_, AppState>, key: String, secret: String, passphrase: String, demo: bool, password: String,
) -> Result<Account, String> {
    let account = state.trader.set_keys(key, secret, passphrase, demo, password).await?;
    state.sync.restart(&app); // follow the new key's account
    Ok(account)
}

/// Unlock the key with its password for this run ("解鎖密碼不對" when wrong).
#[tauri::command]
async fn trade_unlock(app: AppHandle, state: State<'_, AppState>, password: String) -> Result<KeyStatus, String> {
    let st = state.trader.unlock(password).await?;
    state.sync.restart(&app);
    Ok(st)
}

/// Forget the unlocked key until the password is entered again.
#[tauri::command]
fn trade_lock(app: AppHandle, state: State<'_, AppState>) -> Result<KeyStatus, String> {
    let st = state.trader.lock()?;
    state.sync.restart(&app);
    Ok(st)
}

/// Set the unlock password of a key saved without one, or change it (`current` needed then).
#[tauri::command]
async fn trade_set_password(state: State<'_, AppState>, current: Option<String>, password: String) -> Result<KeyStatus, String> {
    state.trader.set_password(current, password).await
}

#[tauri::command]
fn trade_clear_keys(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.trader.clear()?;
    state.sync.restart(&app);
    Ok(())
}

/// Follow the OKX account (positions, their stop-loss / take-profit orders, order changes: "okx_sync"
/// events), or stop.
#[tauri::command]
fn trade_sync(app: AppHandle, state: State<'_, AppState>, on: bool) {
    state.sync.set(&app, on);
}

/// Closed positions of a symbol, newest first: how one that was open ended.
#[tauri::command]
async fn trade_closed_positions(state: State<'_, AppState>, inst_id: String) -> Result<Vec<ClosedPos>, String> {
    state.trader.closed_positions(&inst_id).await
}

/// Move the trigger prices of a stop-loss / take-profit on OKX; an order still waiting can get a new price and
/// size with them.
#[tauri::command]
async fn trade_amend_stops(state: State<'_, AppState>, req: AmendReq) -> Result<(), String> {
    state.trader.amend_stops(req).await
}

/// USDT equity, what is free, the position mode.
#[tauri::command]
async fn trade_account(state: State<'_, AppState>) -> Result<Account, String> {
    state.trader.account().await
}

/// Open a position: set the leverage, then a limit / post-only / market order with its stop-loss attached.
#[tauri::command]
async fn trade_place(state: State<'_, AppState>, order: OrderReq) -> Result<Placed, String> {
    state.trader.place(order).await
}

#[tauri::command]
async fn trade_order(state: State<'_, AppState>, inst_id: String, ord_id: String) -> Result<OrderInfo, String> {
    state.trader.order(&inst_id, &ord_id).await
}

#[tauri::command]
async fn trade_cancel(state: State<'_, AppState>, inst_id: String, ord_id: String) -> Result<(), String> {
    state.trader.cancel(&inst_id, &ord_id).await
}

/// Whether the web view may use the graphics card (takes effect at the next start).
#[tauri::command]
fn gpu_pref(state: State<'_, AppState>) -> bool {
    prefs::load(&state.config_dir).gpu
}

#[tauri::command]
fn set_gpu_pref(state: State<'_, AppState>, on: bool) -> Result<(), String> {
    let mut p = prefs::load(&state.config_dir);
    p.gpu = on;
    prefs::save(&state.config_dir, &p)
}

/// 清除所有資料: the tabs, drawings, alerts, settings and Pine scripts (the store folder), the OKX API key, the AI
/// connection's token (mcp.json), the GPU choice (prefs.json) and the web view's own storage and cache; then the
/// app starts again, as on the first run. `fresh`: what the emptied store starts with (the page's note that the
/// web view's old storage is not to be copied in again). Nothing is saved from here on: the page still holds the
/// old values until the new start.
#[tauri::command]
fn wipe_data(app: AppHandle, state: State<'_, AppState>, mcp: State<'_, mcp::Mcp>, fresh: HashMap<String, String>) -> Result<(), String> {
    state.store.close();
    state.sync.set(&app, false);
    // every step, even after one fails: as much as can be is gone
    let failed: Vec<String> = [mcp.forget(&app), state.trader.clear(), prefs::remove(&state.config_dir), state.store.wipe(&fresh)]
        .into_iter()
        .filter_map(Result::err)
        .collect();
    if let Some(w) = app.get_webview_window("main") {
        // older versions kept everything in the web view's storage; this finishes on its own, in a moment
        if let Err(e) = w.clear_all_browsing_data() {
            eprintln!("web view storage not cleared: {e}");
        }
    }
    if !failed.is_empty() {
        return Err(failed.join("，"));
    }
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(1500));
        app.request_restart();
    });
    Ok(())
}

/// Open https://www.tradingview.com/ in the default browser. The chart library's licence asks for a link to
/// TradingView where users see it (the status bar credit). The address is fixed: nothing else can be opened.
#[tauri::command]
fn open_tradingview() -> Result<(), String> {
    const URL: &str = "https://www.tradingview.com/";
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", URL]);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(URL);
        c
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(URL);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("開不了瀏覽器：{e}"))
}

/// `--mcp-stdio`: the MCP server over stdin / stdout, for AI apps that start a program (mcp.rs).
pub fn mcp_stdio() {
    mcp::stdio()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let config_dir = app.path().app_config_dir()?;
            let data_dir = app.path().app_data_dir()?;
            let store = Store::new(data_dir.join("store"));
            // outside the store folder: the page can't read it back
            let trader = Trader::new(data_dir.join("okx-api.bin"));
            let prefs = prefs::load(&config_dir);
            app.manage(AppState { client: Client::new(), live: Live::default(), config_dir, store, trader, sync: sync::Syncer::default(), chips: chips::Chips::default() });
            app.manage(mcp::Mcp::default());
            window::create(app.handle(), prefs)?;
            toast::init(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_instruments,
            get_candles,
            get_chips,
            set_streams,
            alert_notify,
            store_load,
            store_set,
            store_remove,
            trade_status,
            trade_set_keys,
            trade_unlock,
            trade_lock,
            trade_set_password,
            trade_clear_keys,
            trade_account,
            trade_place,
            trade_order,
            trade_cancel,
            trade_sync,
            trade_closed_positions,
            trade_amend_stops,
            gpu_pref,
            set_gpu_pref,
            open_tradingview,
            wipe_data,
            mcp::mcp_status,
            mcp::mcp_start,
            mcp::mcp_stop,
            mcp::mcp_new_token,
            mcp::mcp_reply,
            mcp::window_attention
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
