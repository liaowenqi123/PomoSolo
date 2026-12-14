//! 数据管理模块（Rust 重写）
//! 
//! 对应 Electron 版的 src/modules/dataManager.js
//! 管理 data.json / garden_data.json / settings.json

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

/// 菜园子单次文件读/写锁（防文件撕裂）。
///
/// ⚠️ 只覆盖一次 `fs::read` 或一次 `fs::write`，**不覆盖**「读→改→写」整段；
/// 需要原子读改写时必须通过 [`with_garden_file`] / [`with_garden_data`] 持有
/// 下面的 `GARDEN_RMW_LOCK`。
static GARDEN_LOCK: Mutex<()> = Mutex::new(());

/// 菜园子「读→改→写」串行事务锁（async）。
///
/// 所有会写 `garden_data.json` 的命令都必须把整段 read→modify→write 包在
/// [`with_garden_file`] / [`with_garden_data`]（或显式持有本锁）内，否则并发命令
/// （如 `garden_update_focus` 与 `garden_record_focus`、`garden_grow` 与
/// `garden_harvest`、快速 buy/sell）会基于同一旧快照互相覆盖，造成丢账/复制作物。
///
/// 锁顺序固定为「先 GARDEN_RMW_LOCK（async），后 GARDEN_LOCK（std）」，不存在反向
/// 获取；闭包内禁止再次调用 `with_garden_*`（会重入死锁）。
static GARDEN_RMW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// 获取数据目录
fn get_data_dir(app: &AppHandle) -> PathBuf {
    let mut path = app.path().app_data_dir().unwrap_or_else(|_| {
        dirs::data_dir().unwrap_or_else(|| PathBuf::from("."))
    });
    path.push("PomoSolo");
    path.push("data");
    let _ = fs::create_dir_all(&path);
    path
}

/// 读取 JSON 文件
pub fn read_json_file(path: &Path) -> Result<Value, String> {
    if !path.exists() {
        return Ok(serde_json::json!({}));
    }
    let content = fs::read_to_string(path).map_err(|e| e.to_string())?;
    if content.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    match serde_json::from_str(&content) {
        Ok(value) => Ok(value),
        Err(e) => {
            // 数据文件损坏时先尽力保留原始内容（固定 .corrupt.bak，不覆盖已有备份），
            // 避免调用方回退默认值后直接写回把用户数据永久覆盖。
            let backup = backup_corrupt_file(path);
            Err(format!("{}（损坏文件已备份到 {}）", e, backup.display()))
        }
    }
}

/// 损坏 JSON 的备份路径：`<file>.corrupt.bak`（与源文件同目录）
fn corrupt_backup_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".corrupt.bak");
    PathBuf::from(os)
}

/// 尽力备份损坏文件到 `<file>.corrupt.bak`；已存在备份时不覆盖（保留第一次损坏现场）。
fn backup_corrupt_file(path: &Path) -> PathBuf {
    let backup = corrupt_backup_path(path);
    if !backup.exists() {
        let _ = fs::copy(path, &backup);
    }
    backup
}

/// 写入 JSON 文件
pub fn write_json_file(path: &Path, data: &Value) -> Result<(), String> {
    let content = serde_json::to_string_pretty(data).map_err(|e| e.to_string())?;
    fs::write(path, content).map_err(|e| e.to_string())
}

/// 读取主数据
pub fn read_data(app: &AppHandle) -> Result<Value, String> {
    let path = get_data_dir(app).join("data.json");
    read_json_file(&path)
}

/// 写入主数据
pub fn write_data(app: &AppHandle, data: &Value) -> Result<(), String> {
    let path = get_data_dir(app).join("data.json");
    write_json_file(&path, data)
}

/// 菜园子数据文件路径（app_data_dir/PomoSolo/data/garden_data.json）
fn garden_data_path(app: &AppHandle) -> PathBuf {
    get_data_dir(app).join("garden_data.json")
}

/// 读取设置
pub fn read_settings(app: &AppHandle) -> Result<Value, String> {
    let path = get_data_dir(app).join("settings.json");
    read_json_file(&path)
}

/// 写入设置
pub fn write_settings(app: &AppHandle, settings: &Value) -> Result<(), String> {
    let path = get_data_dir(app).join("settings.json");
    write_json_file(&path, settings)
}

/// 创建默认菜园子数据结构（参照旧版 electron/src/modules/dataManager.js 的 createDefaultGardenData）
fn create_default_garden_data() -> Value {
    let plots: Vec<Value> = (0..12)
        .map(|i| {
            let mut plot = serde_json::json!({
                "id": i,
                "crop": null,
                "progress": 0,
                "plantedAt": null
            });
            if i >= 6 {
                plot["locked"] = Value::Bool(true);
            }
            plot
        })
        .collect();

    serde_json::json!({
        "coins": 100,
        "focusMinutes": 0,
        "seeds": { "carrot": 3, "tomato": 3, "sunflower": 1, "rose": 0, "osmanthus": 0 },
        "crops": { "carrot": 0, "tomato": 0, "sunflower": 0, "rose": 0, "osmanthus": 0 },
        "plots": plots,
        "achievements": {},
        "totalLosses": 0,
        "checkInData": { "lastCheckIn": null, "streak": 0, "totalDays": 0 }
    })
}

/// 确保 plots 数组有 12 个元素且结构完整（缺失则补齐，超出则截断）
fn ensure_plots_complete(data: &mut Value) {
    let obj = match data.as_object_mut() {
        Some(o) => o,
        None => return,
    };

    let plots = obj
        .entry("plots".to_string())
        .or_insert(Value::Array(vec![]));

    if !plots.is_array() {
        *plots = Value::Array(vec![]);
    }

    let arr = plots.as_array_mut().unwrap();

    while arr.len() < 12 {
        let idx = arr.len() as u32;
        let mut plot = serde_json::json!({
            "id": idx,
            "crop": null,
            "progress": 0,
            "plantedAt": null
        });
        if idx >= 6 {
            plot["locked"] = Value::Bool(true);
        }
        arr.push(plot);
    }

    arr.truncate(12);
}

/// 读取菜园子数据（带锁）
///
/// 文件不存在或为空时返回默认数据结构（含 12 块 plots），
/// 文件存在但 plots 缺失或不足 12 个时自动补齐。
pub fn read_garden_data(app: &AppHandle) -> Result<Value, String> {
    read_garden_data_at(&garden_data_path(app))
}

/// 按路径读取菜园子数据（带文件级锁；供命令与并发单测复用）。
///
/// 文件不存在 / 为空 / 非法 JSON 时回退默认结构，并补齐 12 块 plots。
pub fn read_garden_data_at(path: &Path) -> Result<Value, String> {
    let _lock = GARDEN_LOCK.lock().map_err(|e| e.to_string())?;

    let mut data = if !path.exists() {
        create_default_garden_data()
    } else {
        match fs::read_to_string(path) {
            Ok(content) if content.trim().is_empty() => create_default_garden_data(),
            Ok(content) => match serde_json::from_str::<Value>(&content) {
                Ok(v) if v.is_object() => v,
                _ => {
                    backup_corrupt_file(path);
                    create_default_garden_data()
                }
            },
            Err(_) => {
                backup_corrupt_file(path);
                create_default_garden_data()
            }
        }
    };

    ensure_plots_complete(&mut data);

    Ok(data)
}

/// 写入菜园子数据（带锁）
pub fn write_garden_data(app: &AppHandle, data: &Value) -> Result<(), String> {
    write_garden_data_at(&garden_data_path(app), data)
}

/// 按路径写入菜园子数据（带文件级锁；供命令与并发单测复用）。
pub fn write_garden_data_at(path: &Path, data: &Value) -> Result<(), String> {
    let _lock = GARDEN_LOCK.lock().map_err(|e| e.to_string())?;
    write_json_file(path, data)
}

/// 在菜园子全局写事务锁内执行一次「读 → 改 → 写」。
///
/// * `f` 拿到可变的菜园子数据，返回 `(结果, 是否需要写回)`；
/// * `f` 返回 `Err` 时不写回（与旧实现「出错不落盘」一致）；
/// * 持锁期间 `f` 不得再调用本函数 / [`with_garden_data`] / 任何会获取同一把锁的命令，
///   否则会重入死锁。纯逻辑 helper（`apply_*` / `record_focus_completion` 等）不取锁，可安全调用。
pub async fn with_garden_file<T, F>(path: &Path, f: F) -> Result<T, String>
where
    F: FnOnce(&mut Value) -> Result<(T, bool), String>,
{
    let _guard = GARDEN_RMW_LOCK.lock().await;
    let mut data = read_garden_data_at(path)?;
    let (out, dirty) = f(&mut data)?;
    if dirty {
        write_garden_data_at(path, &data)?;
    }
    Ok(out)
}

/// `AppHandle` 版本的事务入口：读取 `garden_data.json` 并在同一把全局锁内完成「读 → 改 → 写」。
///
/// 所有写菜园子数据的 async 命令都应经由本函数（或 [`with_garden_file`]）落盘。
pub async fn with_garden_data<T, F>(app: &AppHandle, f: F) -> Result<T, String>
where
    F: FnOnce(&mut Value) -> Result<(T, bool), String>,
{
    with_garden_file(&garden_data_path(app), f).await
}

/// 显式获取菜园子写事务锁（供不便改造成闭包形式、但需要整段串行化的命令使用）。
///
/// 返回的 guard 必须持有到「读 → 改 → 写」全部完成（通常 `let _guard = ...;` 到函数结束）。
/// 与 [`with_garden_file`] 共用同一把 `GARDEN_RMW_LOCK`；持锁期间同样禁止再调用
/// `with_garden_*` / `lock_garden_rmw`（会重入死锁）。
pub async fn lock_garden_rmw() -> tokio::sync::MutexGuard<'static, ()> {
    GARDEN_RMW_LOCK.lock().await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;
    use tempfile::TempDir;

    #[test]
    fn test_read_json_file_nonexistent() {
        // 不存在的文件应返回空对象
        let path = PathBuf::from("/this/path/should/not/exist/anywhere/data.json");
        let result = read_json_file(&path).expect("读取不存在的文件应返回 Ok(空对象)");
        assert!(result.is_object(), "结果应为 JSON 对象");
        assert!(result.as_object().unwrap().is_empty(), "对象应为空");
    }

    #[test]
    fn test_read_json_file_empty_returns_empty_object() {
        // 空文件应返回空对象
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("empty.json");
        std::fs::write(&path, "   ").expect("写入空文件失败");

        let result = read_json_file(&path).expect("读取空文件应返回 Ok(空对象)");
        assert!(result.is_object());
        assert!(result.as_object().unwrap().is_empty());
    }

    #[test]
    fn test_write_and_read_json() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("data.json");

        let data = json!({
            "name": "PomoSolo",
            "count": 42,
            "nested": { "key": "value" },
            "list": [1, 2, 3]
        });

        write_json_file(&path, &data).expect("写入 JSON 应成功");

        // 文件应确实存在
        assert!(path.exists(), "写入后文件应存在");

        let read_back = read_json_file(&path).expect("读取 JSON 应成功");
        assert_eq!(read_back, data, "读取的数据应与写入的数据相同");
    }

    #[test]
    fn test_write_json_overwrites_existing() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("overwrite.json");

        let first = json!({ "version": 1 });
        write_json_file(&path, &first).expect("首次写入应成功");

        let second = json!({ "version": 2, "extra": true });
        write_json_file(&path, &second).expect("覆盖写入应成功");

        let read_back = read_json_file(&path).expect("读取应成功");
        assert_eq!(read_back, second, "应得到最新写入的数据");
    }

    #[test]
    fn test_read_json_file_invalid_json_returns_error() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("invalid.json");
        std::fs::write(&path, "{ not valid json").expect("写入非法 JSON 失败");

        let result = read_json_file(&path);
        assert!(result.is_err(), "非法 JSON 应返回错误");
    }

    #[test]
    fn test_read_json_file_corrupt_backs_up_original_without_overwrite() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("data.json");
        let original = "{ broken: true, 用户数据还在里面 }";
        std::fs::write(&path, original).expect("写入损坏 JSON 失败");

        let err = read_json_file(&path).expect_err("损坏 JSON 应返回错误");
        let backup = dir.path().join("data.json.corrupt.bak");
        assert!(backup.exists(), "应生成损坏文件备份");
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            original,
            "备份必须保留原始损坏内容"
        );
        assert!(
            err.contains("corrupt.bak"),
            "错误信息应提示备份位置，实际：{err}"
        );

        // 再次读取不应覆盖已有备份（保留第一次损坏现场）
        std::fs::write(&path, "{ another broken }").unwrap();
        assert!(read_json_file(&path).is_err());
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), original);
    }

    #[test]
    fn test_write_json_creates_pretty_format() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("pretty.json");

        let data = json!({ "a": 1, "b": 2 });
        write_json_file(&path, &data).expect("写入应成功");

        let content = std::fs::read_to_string(&path).expect("读取文件内容失败");
        // pretty 格式应包含换行
        assert!(content.contains('\n'), "pretty JSON 应包含换行");
        // 应能重新解析
        let parsed: Value = serde_json::from_str(&content).expect("pretty JSON 应可解析");
        assert_eq!(parsed, data);
    }

    // ===== create_default_garden_data =====

    #[test]
    fn test_create_default_garden_data_structure() {
        let data = create_default_garden_data();
        assert!(data.is_object(), "默认数据应为对象");

        // 必填字段
        assert_eq!(data["coins"], 100, "默认金币应为 100");
        assert_eq!(data["focusMinutes"], 0, "默认专注分钟应为 0");
        assert_eq!(data["totalLosses"], 0, "默认 totalLosses 应为 0");
        assert!(data["achievements"].is_object(), "achievements 应为对象");
    }

    #[test]
    fn test_create_default_garden_data_seeds_structure() {
        let data = create_default_garden_data();
        let seeds = &data["seeds"];
        assert!(seeds.is_object(), "seeds 应为对象");
        assert_eq!(seeds["carrot"], 3, "默认胡萝卜种子应为 3");
        assert_eq!(seeds["tomato"], 3, "默认番茄种子应为 3");
        assert_eq!(seeds["sunflower"], 1, "默认向日葵种子应为 1");
        assert_eq!(seeds["rose"], 0, "默认玫瑰种子应为 0");
        assert_eq!(seeds["osmanthus"], 0, "默认桂花种子应为 0");
    }

    #[test]
    fn test_create_default_garden_data_crops_zero() {
        let data = create_default_garden_data();
        let crops = &data["crops"];
        assert!(crops.is_object());
        // 所有作物初始库存应为 0
        for key in ["carrot", "tomato", "sunflower", "rose", "osmanthus"] {
            assert_eq!(crops[key], 0, "默认 {} 库存应为 0", key);
        }
    }

    #[test]
    fn test_create_default_garden_data_plots_count() {
        let data = create_default_garden_data();
        let plots = data["plots"].as_array().expect("plots 应为数组");
        assert_eq!(plots.len(), 12, "应有 12 块地");
    }

    #[test]
    fn test_create_default_garden_data_plots_lock_state() {
        let data = create_default_garden_data();
        let plots = data["plots"].as_array().unwrap();
        // 前 6 块地应未锁定
        for i in 0..6 {
            assert!(
                plots[i].get("locked").is_none() || plots[i]["locked"] == false,
                "第 {} 块地应未锁定",
                i
            );
        }
        // 后 6 块地应锁定
        for i in 6..12 {
            assert_eq!(plots[i]["locked"], true, "第 {} 块地应锁定", i);
        }
    }

    #[test]
    fn test_create_default_garden_data_plots_initial_state() {
        let data = create_default_garden_data();
        let plots = data["plots"].as_array().unwrap();
        for (i, plot) in plots.iter().enumerate() {
            assert_eq!(plot["id"], i as u64, "plot id 应为索引");
            assert!(plot["crop"].is_null(), "plot crop 应为 null");
            assert_eq!(plot["progress"], 0, "plot progress 应为 0");
            assert!(plot["plantedAt"].is_null(), "plot plantedAt 应为 null");
        }
    }

    #[test]
    fn test_create_default_garden_data_check_in_data() {
        let data = create_default_garden_data();
        let check_in = &data["checkInData"];
        assert!(check_in.is_object());
        assert!(check_in["lastCheckIn"].is_null(), "lastCheckIn 应为 null");
        assert_eq!(check_in["streak"], 0, "streak 应为 0");
        assert_eq!(check_in["totalDays"], 0, "totalDays 应为 0");
    }

    // ===== ensure_plots_complete =====

    #[test]
    fn test_ensure_plots_complete_adds_missing_plots() {
        let mut data = json!({
            "coins": 100,
            "plots": []
        });
        ensure_plots_complete(&mut data);
        let plots = data["plots"].as_array().unwrap();
        assert_eq!(plots.len(), 12, "应补齐到 12 块");
        // 后 6 块应锁定
        for i in 6..12 {
            assert_eq!(plots[i]["locked"], true);
        }
    }

    #[test]
    fn test_ensure_plots_complete_truncates_extra_plots() {
        let mut plots_vec: Vec<Value> = (0..15)
            .map(|i| json!({ "id": i, "crop": null, "progress": 0, "plantedAt": null }))
            .collect();
        let mut data = json!({ "plots": plots_vec });
        ensure_plots_complete(&mut data);
        let plots = data["plots"].as_array().unwrap();
        assert_eq!(plots.len(), 12, "超出 12 块的部分应被截断");
    }

    #[test]
    fn test_ensure_plots_complete_creates_plots_if_missing() {
        let mut data = json!({ "coins": 100 });
        ensure_plots_complete(&mut data);
        assert!(data["plots"].is_array(), "缺失 plots 字段应创建");
        assert_eq!(data["plots"].as_array().unwrap().len(), 12);
    }

    #[test]
    fn test_ensure_plots_complete_replaces_non_array_plots() {
        // plots 字段存在但不是数组，应重置为 12 块默认地
        let mut data = json!({ "plots": "invalid" });
        ensure_plots_complete(&mut data);
        assert!(data["plots"].is_array());
        assert_eq!(data["plots"].as_array().unwrap().len(), 12);
    }

    #[test]
    fn test_ensure_plots_complete_handles_non_object_data() {
        // data 本身不是对象时，应直接返回（不 panic）
        let mut data = json!("just a string");
        ensure_plots_complete(&mut data);
        // data 不应被修改
        assert_eq!(data, json!("just a string"));
    }

    #[test]
    fn test_ensure_plots_complete_preserves_existing_plots() {
        // 已有 12 块完整 plot 的数据应保持不变
        let mut data = create_default_garden_data();
        let original = data.clone();
        ensure_plots_complete(&mut data);
        assert_eq!(data, original, "已完整的 plots 不应被修改");
    }

    #[test]
    fn test_read_garden_data_at_backs_up_corrupt_file() {
        let dir = TempDir::new().expect("创建临时目录失败");
        let path = dir.path().join("garden_data.json");
        let original = "{ broken garden, 金币与作物数据 }";
        std::fs::write(&path, original).expect("写入损坏菜园数据失败");

        let data = read_garden_data_at(&path).expect("损坏时应回退默认数据");
        assert_eq!(data["coins"], 100);
        assert_eq!(data["plots"].as_array().unwrap().len(), 12);

        let backup = dir.path().join("garden_data.json.corrupt.bak");
        assert!(backup.exists(), "菜园子损坏文件也必须备份");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), original);
    }
}
