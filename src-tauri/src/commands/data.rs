use serde_json::Value;
use tauri::AppHandle;

use crate::modules::data_manager;

#[tauri::command]
pub async fn read_data(app: AppHandle) -> Result<Value, String> {
    data_manager::read_data(&app)
}

#[tauri::command]
pub async fn write_data(app: AppHandle, data: Value) -> Result<(), String> {
    data_manager::write_data(&app, &data)
}

#[tauri::command]
pub async fn read_settings(app: AppHandle) -> Result<Value, String> {
    data_manager::read_settings(&app)
}

#[tauri::command]
pub async fn write_settings(app: AppHandle, settings: Value) -> Result<(), String> {
    data_manager::write_settings(&app, &settings)
}
