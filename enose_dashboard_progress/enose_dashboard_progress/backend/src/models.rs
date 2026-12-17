use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub const GAS_LABELS_D2: [&str; 6] = [
    "etanol",
    "etilena",
    "amonia",
    "asetaldehida",
    "aseton",
    "toluena",
];

pub const OTA_OFFICIAL_STATES: [&str; 10] = [
    "IDLE",
    "AVAILABLE",
    "DOWNLOADING",
    "VERIFYING_SHA256",
    "FLASHING",
    "REBOOTING",
    "PENDING_VERIFY",
    "COMMITTED",
    "ROLLBACK",
    "FAILED",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SensorValues {
    #[serde(default)]
    pub mq3: f64,
    #[serde(default)]
    pub mq6: f64,
    #[serde(default)]
    pub mq7: f64,
    #[serde(default)]
    pub mq135: f64,
    #[serde(default)]
    pub tgs2600: f64,
    #[serde(default)]
    pub tgs2602: f64,
    #[serde(default)]
    pub tgs2611: f64,
    #[serde(default)]
    pub tgs2620: f64,
    #[serde(default)]
    pub temperature: f64,
    #[serde(default)]
    pub humidity: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SamplingPayload {
    pub coffee_type: String,
    #[serde(default)]
    pub status_coffee: Option<String>,
    #[serde(default)]
    pub batch: Option<String>,
    #[serde(default)]
    pub firmware_version: Option<String>,
    #[serde(default)]
    pub connected_wifi: Option<String>,
    #[serde(default)]
    pub confidence_score: Option<f64>,
    pub sensors: SensorValues,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sampling {
    pub id: String,
    #[serde(default)]
    pub device_id: Option<String>,
    pub timestamp: DateTime<Utc>,
    pub data: SamplingPayload,
}

#[derive(Debug, Deserialize)]
pub struct CreateSampling {
    pub coffee_type: String,
    #[serde(default)]
    pub status_coffee: Option<String>,
    #[serde(default)]
    pub batch: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub firmware_version: Option<String>,
    #[serde(default)]
    pub connected_wifi: Option<String>,
    #[serde(default)]
    pub confidence_score: Option<f64>,
    pub sensors: SensorValues,
}

#[derive(Debug, Serialize)]
pub struct Statistics {
    pub coffee_type: String,
    pub count: usize,
    pub mq3_avg: f64,
    pub mq6_avg: f64,
    pub mq7_avg: f64,
    pub mq135_avg: f64,
    pub tgs2600_avg: f64,
    pub tgs2602_avg: f64,
    pub tgs2611_avg: f64,
    pub tgs2620_avg: f64,
    pub temperature_avg: f64,
    pub humidity_avg: f64,
}

// --- Kontrak P2 / Dataset D2 (Kelas 5C Panduan Teknologi IoT) ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InferencePayload {
    pub schema_version: String,
    pub device_id: String,
    pub msg_id: String,
    pub ts: serde_json::Value,
    pub ts_sync: bool,
    pub uptime_ms: u64,
    pub fw_version: String,
    #[serde(default)]
    pub slot_aktif: Option<String>,
    pub mode: String,
    pub synthetic: bool,
    pub model_id: String,
    pub model_sha256: String,
    pub tugas: String,
    pub label: String,
    pub label_idx: usize,
    pub skor: Vec<f64>,
    #[serde(default)]
    pub nilai: Option<f64>,
    #[serde(default)]
    pub nilai_satuan: Option<String>,
    pub latensi_inferensi_us: u64,
    #[serde(default)]
    pub sumber_cuplikan: String,
}

/// Format ternormalisasi untuk API (mendukung dokumen Cosmos DB bersarang `data.*` maupun flat)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InferenceRecord {
    pub id: String,
    pub doc_type: String,
    pub device_id: String,
    pub msg_id: String,
    pub ts_effective: DateTime<Utc>,
    pub ts_server: DateTime<Utc>,
    pub ts_fallback_used: bool,
    pub synthetic: bool,
    pub mode: String,
    pub label: String,
    pub label_idx: usize,
    pub confidence_max: f64,
    pub fw_version: String,
    pub slot_aktif: String,
    pub latensi_inferensi_us: u64,
    #[serde(default)]
    pub sumber_cuplikan: Option<String>,
    pub skor: Vec<f64>,
    pub payload: InferencePayload,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeadLetterRecord {
    pub id: String,
    pub doc_type: String,
    pub device_id: String,
    pub received_at: DateTime<Utc>,
    pub rule_code: String,
    pub reason: String,
    pub raw_size_bytes: usize,
    pub raw_payload: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceState {
    pub id: String,
    pub doc_type: String,
    pub device_id: String,
    /// Status resmi: "online", "shutdown", "will"
    pub status: String,
    pub fw_version: String,
    pub slot_aktif: String,
    pub last_seen: DateTime<Utc>,
    pub uptime_ms: u64,
    pub ts_sync: bool,
    pub last_mode: String,
    #[serde(default)]
    pub last_label: Option<String>,
    #[serde(default)]
    pub last_confidence: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlarmEvent {
    pub id: String,
    pub doc_type: String,
    pub device_id: String,
    pub ts: DateTime<Utc>,
    /// "info" | "warning" | "critical"
    pub severity: String,
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub label: Option<String>,
    pub acknowledged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OtaStatusRecord {
    pub id: String,
    pub doc_type: String,
    pub device_id: String,
    /// Salah satu dari 10 state resmi OTA_OFFICIAL_STATES
    pub state: String,
    pub target_version: String,
    pub current_version: String,
    pub slot_aktif: String,
    pub progress_pct: u8,
    pub message: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FirmwareRegistryItem {
    pub id: String,
    pub doc_type: String,
    pub version: String,
    #[serde(default)]
    pub version_code: Option<u32>,
    #[serde(default)]
    pub tenant: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub chunk_bytes: Option<u32>,
    #[serde(default)]
    pub timeout_ms: Option<u32>,
    pub file_name: String,
    pub sha256: String,
    pub size_bytes: u64,
    pub blob_url: String,
    #[serde(default)]
    pub model_id: Option<String>,
    pub uploaded_at: DateTime<Utc>,
    pub active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct IngestionHealth {
    pub total_received: u64,
    pub accepted_count: u64,
    pub deduplicated_count: u64,
    pub dead_letter_count: u64,
    pub ts_fallback_count: u64,
    pub alarm_count: u64,
    #[serde(default)]
    pub last_ingest_at: Option<DateTime<Utc>>,
    pub uptime_seconds: u64,
}
