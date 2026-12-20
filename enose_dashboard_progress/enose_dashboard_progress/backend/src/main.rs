mod cosmos;
mod models;
mod validation;

use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket},
        Multipart, Path, Query, State, WebSocketUpgrade,
    },
    http::StatusCode,
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose, Engine as _};
use chrono::Utc;
use cosmos::CosmosRepo;
use hmac::{Hmac, Mac};
use models::{
    AlarmEvent, CreateSampling, DeadLetterRecord, DeviceState, FirmwareRegistryItem,
    InferenceRecord, IngestionHealth, OtaStatusRecord, Sampling, SamplingPayload, Statistics,
    OTA_OFFICIAL_STATES,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, env, net::SocketAddr, sync::Arc, time::Instant};
use tokio::sync::{broadcast, Mutex};
use tower_http::cors::CorsLayer;
use uuid::Uuid;
use validation::{sanitize_allowlist, validate_inference_payload};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone)]
struct AppState {
    repo: Option<CosmosRepo>,
    cosmos_init_error: Option<String>,
    database_name: String,
    container_name: String,
    dead_letter_container_name: String,
    tx: broadcast::Sender<String>,
    dedup_cache: Arc<Mutex<HashSet<(String, String)>>>,
    health: Arc<Mutex<IngestionHealth>>,
    started_at: Instant,
}

#[derive(Debug, Deserialize)]
struct SamplingQuery {
    coffee_type: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InferenceQuery {
    #[serde(default)]
    include_synthetic: bool,
    device_id: Option<String>,
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct LimitQuery {
    limit: Option<usize>,
}

#[derive(Debug, Deserialize)]
struct DeviceStatusUpdate {
    status: String,
    fw_version: Option<String>,
    slot_aktif: Option<String>,
    reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OtaStatusUpdate {
    device_id: String,
    state: String,
    target_version: String,
    current_version: String,
    #[serde(default = "default_slot")]
    slot_aktif: String,
    #[serde(default)]
    progress_pct: u8,
    #[serde(default)]
    message: String,
}

fn default_slot() -> String {
    "ota_0".to_string()
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    dotenvy::dotenv().ok();

    let database = env::var("COSMOS_DATABASE").unwrap_or_else(|_| "IoTDatabase".into());
    let container = env::var("COSMOS_CONTAINER").unwrap_or_else(|_| "TelemetryData".into());
    let dead_letter_container =
        env::var("COSMOS_DEAD_LETTER_CONTAINER").unwrap_or_else(|_| "DeadLetterData".into());
    let host = env::var("HOST").unwrap_or_else(|_| "0.0.0.0".into());
    let port: u16 = env::var("PORT").unwrap_or_else(|_| "8081".into()).parse()?;

    let (repo, cosmos_init_error) =
        match (env::var("COSMOS_ENDPOINT"), env::var("COSMOS_KEY")) {
            (Ok(endpoint), Ok(key)) if !endpoint.trim().is_empty() && !key.trim().is_empty() => {
                match CosmosRepo::new(
                    endpoint,
                    key,
                    database.clone(),
                    container.clone(),
                    dead_letter_container.clone(),
                )
                .await
                {
                    Ok(r) => {
                        println!("[INFO] Database status: Connected (Azure Cosmos DB OK)");
                        (Some(r), None)
                    }
                    Err(e) => {
                        let msg = format!("Gagal inisialisasi Azure Cosmos DB: {}", e);
                        eprintln!("[ERROR] {}", msg);
                        (None, Some(msg))
                    }
                }
            }
            _ => {
                let msg =
                    "Environment variable COSMOS_ENDPOINT atau COSMOS_KEY belum dikonfigurasi."
                        .to_string();
                eprintln!("[WARN] {}", msg);
                (None, Some(msg))
            }
        };

    let (tx, _) = broadcast::channel(200);
    let state = Arc::new(AppState {
        repo,
        cosmos_init_error,
        database_name: database,
        container_name: container,
        dead_letter_container_name: dead_letter_container,
        tx,
        dedup_cache: Arc::new(Mutex::new(HashSet::new())),
        health: Arc::new(Mutex::new(IngestionHealth::default())),
        started_at: Instant::now(),
    });

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/v1/health", get(health))
        .route("/api/sampling", post(create_sampling).get(get_sampling))
        .route("/api/statistics", get(statistics))
        .route("/api/firmware", post(upload_firmware))
        .route("/ws", get(websocket))
        // Endpoint Kelas 5C P2 / Dataset D2
        .route("/api/v1/ingest/inference/{device_id}", post(ingest_inference))
        .route("/api/v1/telemetry/inference", get(get_inference_telemetry))
        .route("/api/v1/devices", get(get_devices))
        .route("/api/v1/devices/{device_id}/status", post(update_device_status))
        .route("/api/v1/health/ingestion", get(get_ingestion_health))
        .route("/api/v1/dead-letter", get(get_dead_letters))
        .route("/api/v1/alarms", get(get_alarms))
        .route("/api/v1/ota/status", get(get_ota_status).post(post_ota_status))
        .route("/api/v1/ota/registry", get(get_ota_registry))
        .with_state(state)
        .layer(CorsLayer::very_permissive());

    let addr: SocketAddr = format!("{host}:{port}").parse()?;
    println!("Backend running at http://{addr}");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

fn require_repo(state: &AppState) -> Result<&CosmosRepo, (StatusCode, String)> {
    state.repo.as_ref().ok_or_else(|| {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            state
                .cosmos_init_error
                .clone()
                .unwrap_or_else(|| "Azure Cosmos DB belum terhubung".to_string()),
        )
    })
}

async fn health(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    match &state.repo {
        Some(repo) => match repo.ping_count().await {
            Ok(doc_count) => Json(serde_json::json!({
                "status": "ok",
                "cosmos_connected": true,
                "db": "Connected",
                "document_count": doc_count,
                "database": state.database_name,
                "container": state.container_name,
                "dead_letter_container": state.dead_letter_container_name,
                "schema_version": "1.0",
                "task": "P2/D2"
            })),
            Err(e) => Json(serde_json::json!({
                "status": "degraded",
                "cosmos_connected": false,
                "db": "Disconnected",
                "error": format!("Query Cosmos DB gagal: {}", e),
                "database": state.database_name,
                "container": state.container_name,
                "dead_letter_container": state.dead_letter_container_name,
                "schema_version": "1.0",
                "task": "P2/D2"
            })),
        },
        None => Json(serde_json::json!({
            "status": "degraded",
            "cosmos_connected": false,
            "db": "Disconnected",
            "error": state.cosmos_init_error.clone().unwrap_or_else(|| "Kredensial Cosmos DB tidak tersedia".into()),
            "database": state.database_name,
            "container": state.container_name,
            "dead_letter_container": state.dead_letter_container_name,
            "schema_version": "1.0",
            "task": "P2/D2"
        })),
    }
}

async fn ingest_inference(
    State(state): State<Arc<AppState>>,
    Path(device_id): Path<String>,
    body: Bytes,
) -> Result<(StatusCode, Json<serde_json::Value>), (StatusCode, Json<serde_json::Value>)> {
    let repo = match &state.repo {
        Some(r) => r,
        None => {
            return Err((
                StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({
                    "status": "error",
                    "message": state.cosmos_init_error.clone().unwrap_or_else(|| "Cosmos DB tidak terhubung".into())
                })),
            ));
        }
    };

    {
        let mut h = state.health.lock().await;
        h.total_received += 1;
    }

    let validated = match validate_inference_payload(&device_id, &body) {
        Ok(v) => v,
        Err(err) => {
            let clean_dev = sanitize_allowlist(&device_id, false)
                .unwrap_or_else(|_| "unknown-device".to_string());
            let raw_text = String::from_utf8_lossy(&body);
            let truncated: String = raw_text.chars().take(4096).collect();
            let dl = DeadLetterRecord {
                id: Uuid::new_v4().to_string(),
                doc_type: "dead_letter".to_string(),
                device_id: clean_dev.clone(),
                received_at: Utc::now(),
                rule_code: err.rule_code.clone(),
                reason: err.reason.clone(),
                raw_size_bytes: body.len(),
                raw_payload: truncated,
            };

            let _ = repo.create_dead_letter_doc(&clean_dev, &dl.id, &dl).await;
            {
                let mut h = state.health.lock().await;
                h.dead_letter_count += 1;
            }
            if let Ok(ws_msg) = serde_json::to_string(&serde_json::json!({
                "event": "dead_letter",
                "data": dl
            })) {
                let _ = state.tx.send(ws_msg);
            }

            return Err((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(serde_json::json!({
                    "status": "rejected",
                    "rule_code": err.rule_code,
                    "reason": err.reason,
                    "dead_letter_id": dl.id
                })),
            ));
        }
    };

    let dev_id = validated.payload.device_id.clone();
    let msg_id = validated.payload.msg_id.clone();

    // Deduplikasi QoS 1 berdasarkan pasangan (device_id, msg_id)
    let is_dup_mem = {
        let cache = state.dedup_cache.lock().await;
        cache.contains(&(dev_id.clone(), msg_id.clone()))
    };
    let is_dup = if is_dup_mem {
        true
    } else {
        repo.exists_inference_msg(&dev_id, &msg_id)
            .await
            .unwrap_or(false)
    };

    if is_dup {
        let mut h = state.health.lock().await;
        h.deduplicated_count += 1;
        return Ok((
            StatusCode::OK,
            Json(serde_json::json!({
                "status": "duplicate",
                "deduplicated": true,
                "device_id": dev_id,
                "msg_id": msg_id
            })),
        ));
    }

    let record_id = format!("inf-{}-{}", dev_id, msg_id);
    let record = InferenceRecord {
        id: record_id.clone(),
        doc_type: "inference".to_string(),
        device_id: dev_id.clone(),
        msg_id: msg_id.clone(),
        ts_effective: validated.ts_effective,
        ts_server: validated.ts_server,
        ts_fallback_used: validated.ts_fallback_used,
        synthetic: validated.payload.synthetic,
        mode: validated.payload.mode.clone(),
        label: validated.payload.label.clone(),
        label_idx: validated.payload.label_idx,
        confidence_max: validated.confidence_max,
        fw_version: validated.payload.fw_version.clone(),
        slot_aktif: validated.slot_aktif.clone(),
        latensi_inferensi_us: validated.payload.latensi_inferensi_us,
        sumber_cuplikan: Some(validated.payload.sumber_cuplikan.clone()),
        skor: validated.payload.skor.clone(),
        payload: validated.payload.clone(),
    };

    if let Err(e) = repo.create_doc(&dev_id, &record.id, &record).await {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "status": "error",
                "message": format!("Gagal menyimpan inferensi ke Cosmos DB: {}", e)
            })),
        ));
    }

    {
        let mut cache = state.dedup_cache.lock().await;
        if cache.len() > 10_000 {
            cache.clear();
        }
        cache.insert((dev_id.clone(), msg_id.clone()));
    }

    let dev_state = DeviceState {
        id: format!("dev-{}", dev_id),
        doc_type: "device_state".to_string(),
        device_id: dev_id.clone(),
        status: "online".to_string(),
        fw_version: validated.payload.fw_version.clone(),
        slot_aktif: validated.slot_aktif.clone(),
        last_seen: validated.ts_server,
        uptime_ms: validated.payload.uptime_ms,
        ts_sync: validated.payload.ts_sync,
        last_mode: validated.payload.mode.clone(),
        last_label: Some(validated.payload.label.clone()),
        last_confidence: Some(validated.confidence_max),
    };
    let _ = repo.upsert_doc(&dev_id, &dev_state.id, &dev_state).await;

    let mut new_alarms: Vec<AlarmEvent> = Vec::new();
    if validated.confidence_max < 0.60 {
        new_alarms.push(AlarmEvent {
            id: Uuid::new_v4().to_string(),
            doc_type: "alarm".to_string(),
            device_id: dev_id.clone(),
            ts: validated.ts_server,
            severity: "warning".to_string(),
            code: "LOW_CONFIDENCE".to_string(),
            message: format!(
                "Skor kepercayaan rendah ({:.1}%) untuk gas {}",
                validated.confidence_max * 100.0,
                validated.payload.label
            ),
            label: Some(validated.payload.label.clone()),
            acknowledged: false,
        });
    }
    if validated.payload.latensi_inferensi_us > 500_000 {
        new_alarms.push(AlarmEvent {
            id: Uuid::new_v4().to_string(),
            doc_type: "alarm".to_string(),
            device_id: dev_id.clone(),
            ts: validated.ts_server,
            severity: "warning".to_string(),
            code: "HIGH_LATENCY".to_string(),
            message: format!(
                "Latensi inferensi tinggi: {} us",
                validated.payload.latensi_inferensi_us
            ),
            label: Some(validated.payload.label.clone()),
            acknowledged: false,
        });
    }
    if validated.ts_fallback_used {
        new_alarms.push(AlarmEvent {
            id: Uuid::new_v4().to_string(),
            doc_type: "alarm".to_string(),
            device_id: dev_id.clone(),
            ts: validated.ts_server,
            severity: "info".to_string(),
            code: "TS_UNSYNC".to_string(),
            message: "ts_sync=false; menggunakan fallback waktu server UTC".to_string(),
            label: None,
            acknowledged: false,
        });
    }

    for alarm in &new_alarms {
        let _ = repo.create_doc(&dev_id, &alarm.id, alarm).await;
    }

    {
        let mut h = state.health.lock().await;
        h.accepted_count += 1;
        if validated.ts_fallback_used {
            h.ts_fallback_count += 1;
        }
        h.alarm_count += new_alarms.len() as u64;
        h.last_ingest_at = Some(validated.ts_server);
    }

    if let Ok(ws_msg) = serde_json::to_string(&serde_json::json!({
        "event": "inference",
        "data": record,
        "device": dev_state,
        "alarms": new_alarms
    })) {
        let _ = state.tx.send(ws_msg);
    }

    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "status": "accepted",
            "id": record_id,
            "device_id": dev_id,
            "msg_id": msg_id,
            "ts_effective": validated.ts_effective,
            "ts_fallback_used": validated.ts_fallback_used,
            "confidence_max": validated.confidence_max
        })),
    ))
}

async fn get_inference_telemetry(
    State(state): State<Arc<AppState>>,
    Query(q): Query<InferenceQuery>,
) -> Result<Json<Vec<InferenceRecord>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let clean_dev = match q.device_id.as_deref() {
        Some(d) if !d.trim().is_empty() => Some(
            sanitize_allowlist(d, false)
                .map_err(|e| (StatusCode::BAD_REQUEST, format!("device_id {}", e)))?,
        ),
        _ => None,
    };
    let limit = q.limit.unwrap_or(200);
    let items = repo
        .list_inference(q.include_synthetic, clean_dev.as_deref(), limit)
        .await
        .map_err(internal_error)?;
    Ok(Json(items))
}

async fn get_devices(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<DeviceState>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let items = repo.list_devices().await.map_err(internal_error)?;
    Ok(Json(items))
}

async fn update_device_status(
    State(state): State<Arc<AppState>>,
    Path(device_id): Path<String>,
    Json(body): Json<DeviceStatusUpdate>,
) -> Result<Json<DeviceState>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let clean_dev = sanitize_allowlist(&device_id, false)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("device_id {}", e)))?;
    let status_norm = body.status.trim().to_lowercase();
    if !matches!(status_norm.as_str(), "online" | "shutdown" | "will") {
        return Err((
            StatusCode::BAD_REQUEST,
            "status harus salah satu dari: online, shutdown, will".into(),
        ));
    }

    let now = Utc::now();
    let dev_state = DeviceState {
        id: format!("dev-{}", clean_dev),
        doc_type: "device_state".to_string(),
        device_id: clean_dev.clone(),
        status: status_norm.clone(),
        fw_version: body.fw_version.unwrap_or_else(|| "v1.0.0".to_string()),
        slot_aktif: body.slot_aktif.unwrap_or_else(|| "ota_0".to_string()),
        last_seen: now,
        uptime_ms: 0,
        ts_sync: true,
        last_mode: "live".to_string(),
        last_label: None,
        last_confidence: None,
    };

    repo.upsert_doc(&clean_dev, &dev_state.id, &dev_state)
        .await
        .map_err(internal_error)?;

    if status_norm == "will" {
        let alarm = AlarmEvent {
            id: Uuid::new_v4().to_string(),
            doc_type: "alarm".to_string(),
            device_id: clean_dev.clone(),
            ts: now,
            severity: "critical".to_string(),
            code: "DEVICE_WILL".to_string(),
            message: body
                .reason
                .unwrap_or_else(|| "Perangkat terputus mendadak (MQTT LWT Will)".to_string()),
            label: None,
            acknowledged: false,
        };
        let _ = repo.create_doc(&clean_dev, &alarm.id, &alarm).await;
        let mut h = state.health.lock().await;
        h.alarm_count += 1;
    }

    Ok(Json(dev_state))
}

async fn get_ingestion_health(State(state): State<Arc<AppState>>) -> Json<IngestionHealth> {
    let mut h = state.health.lock().await.clone();
    h.uptime_seconds = state.started_at.elapsed().as_secs();

    // Jika baru restart & belum ada ingest langsung lewat API, hitung ringkasan dari Cosmos DB
    if h.total_received == 0 {
        if let Some(repo) = &state.repo {
            let inf_list = repo.list_inference(true, None, 500).await.unwrap_or_default();
            let dl_list = repo.list_dead_letters(500).await.unwrap_or_default();
            let alarm_list = repo.list_alarms(500).await.unwrap_or_default();
            h.accepted_count = inf_list.len() as u64;
            h.dead_letter_count = dl_list.len() as u64;
            h.total_received = h.accepted_count + h.dead_letter_count;
            h.ts_fallback_count = inf_list.iter().filter(|x| x.ts_fallback_used).count() as u64;
            h.alarm_count = alarm_list.len() as u64;
            h.last_ingest_at = inf_list.first().map(|x| x.ts_effective);
        }
    }

    Json(h)
}

async fn get_dead_letters(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LimitQuery>,
) -> Result<Json<Vec<DeadLetterRecord>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let items = repo
        .list_dead_letters(q.limit.unwrap_or(100))
        .await
        .map_err(internal_error)?;
    Ok(Json(items))
}

async fn get_alarms(
    State(state): State<Arc<AppState>>,
    Query(q): Query<LimitQuery>,
) -> Result<Json<Vec<AlarmEvent>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let items = repo
        .list_alarms(q.limit.unwrap_or(100))
        .await
        .map_err(internal_error)?;
    Ok(Json(items))
}

async fn get_ota_status(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<OtaStatusRecord>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let items = repo.list_ota_status().await.map_err(internal_error)?;
    Ok(Json(items))
}

async fn post_ota_status(
    State(state): State<Arc<AppState>>,
    Json(body): Json<OtaStatusUpdate>,
) -> Result<Json<OtaStatusRecord>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let clean_dev = sanitize_allowlist(&body.device_id, false)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("device_id {}", e)))?;
    let state_upper = body.state.trim().to_uppercase();
    if !OTA_OFFICIAL_STATES.contains(&state_upper.as_str()) {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("State OTA '{}' tidak termasuk 10 state resmi", state_upper),
        ));
    }

    let rec = OtaStatusRecord {
        id: format!("ota-{}", clean_dev),
        doc_type: "ota_status".to_string(),
        device_id: clean_dev.clone(),
        state: state_upper,
        target_version: body.target_version,
        current_version: body.current_version,
        slot_aktif: body.slot_aktif,
        progress_pct: body.progress_pct.min(100),
        message: body.message,
        updated_at: Utc::now(),
    };

    repo.upsert_doc(&clean_dev, &rec.id, &rec)
        .await
        .map_err(internal_error)?;

    if let Ok(ws_msg) = serde_json::to_string(&serde_json::json!({
        "event": "ota_status",
        "data": rec
    })) {
        let _ = state.tx.send(ws_msg);
    }

    Ok(Json(rec))
}

async fn get_ota_registry(
    State(state): State<Arc<AppState>>,
) -> Result<Json<Vec<FirmwareRegistryItem>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let items = repo.list_ota_registry().await.map_err(internal_error)?;
    Ok(Json(items))
}

fn generate_azure_shared_key_auth(
    account: &str,
    key_base64: &str,
    content_length: usize,
    blob_name: &str,
    date_str: &str,
) -> Result<String, String> {
    let clean_key = key_base64.trim();
    let clean_account = account.trim();
    let clean_blob = blob_name.trim();

    let key_bytes = general_purpose::STANDARD
        .decode(clean_key)
        .map_err(|e| format!("Gagal decode Base64 STORAGE_ACCOUNT_KEY: {}", e))?;

    let string_to_sign = format!(
        "PUT\n\n\n{}\n\n\n\n\n\n\n\n\nx-ms-blob-type:BlockBlob\nx-ms-date:{}\nx-ms-version:2020-10-02\n/{}/firmware/{}",
        content_length, date_str, clean_account, clean_blob
    );

    let mut mac = HmacSha256::new_from_slice(&key_bytes)
        .map_err(|e| format!("Gagal inisialisasi HMAC SHA256: {}", e))?;
    mac.update(string_to_sign.as_bytes());
    let signature = general_purpose::STANDARD.encode(mac.finalize().into_bytes());

    Ok(format!("SharedKey {}:{}", clean_account, signature))
}

async fn upload_firmware(
    State(state): State<Arc<AppState>>,
    mut multipart: Multipart,
) -> Result<Json<serde_json::Value>, (StatusCode, Json<serde_json::Value>)> {
    let mut file_name = String::new();
    let mut file_bytes = Vec::new();
    let mut version_input: Option<String> = None;
    let mut version_code_input: Option<u32> = None;
    let mut tenant_input: Option<String> = None;
    let mut device_id_input: Option<String> = None;
    let mut chunk_bytes_input: Option<u32> = None;
    let mut timeout_ms_input: Option<u32> = None;

    while let Ok(Some(field)) = multipart.next_field().await {
        match field.name() {
            Some("firmware") | Some("file") => {
                if let Some(name) = field.file_name() {
                    file_name = name.to_string();
                }
                if let Ok(data) = field.bytes().await {
                    file_bytes = data.to_vec();
                }
            }
            Some("version") => {
                if let Ok(txt) = field.text().await {
                    if !txt.trim().is_empty() {
                        version_input = Some(txt.trim().to_string());
                    }
                }
            }
            Some("version_code") => {
                if let Ok(txt) = field.text().await {
                    version_code_input = txt.trim().parse::<u32>().ok();
                }
            }
            Some("tenant") => {
                if let Ok(txt) = field.text().await {
                    if !txt.trim().is_empty() {
                        tenant_input = Some(txt.trim().to_string());
                    }
                }
            }
            Some("device_id") => {
                if let Ok(txt) = field.text().await {
                    if !txt.trim().is_empty() {
                        device_id_input = Some(txt.trim().to_string());
                    }
                }
            }
            Some("chunk_bytes") => {
                if let Ok(txt) = field.text().await {
                    chunk_bytes_input = txt.trim().parse::<u32>().ok();
                }
            }
            Some("timeout_ms") => {
                if let Ok(txt) = field.text().await {
                    timeout_ms_input = txt.trim().parse::<u32>().ok();
                }
            }
            _ => {}
        }
    }

    if file_name.is_empty() || file_bytes.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "status": "error",
                "message": "File .bin tidak ditemukan dalam request"
            })),
        ));
    }

    if !file_name.ends_with(".bin") {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({
                "status": "error",
                "message": "File harus berekstensi .bin"
            })),
        ));
    }

    let mut storage_account =
        env::var("STORAGE_ACCOUNT_NAME").unwrap_or_else(|_| "storageesp32ota".into());
    let mut storage_key = env::var("STORAGE_ACCOUNT_KEY").unwrap_or_default();

    if storage_key.is_empty() {
        if let Ok(conn_str) = env::var("AZURE_STORAGE_CONNECTION_STRING") {
            for part in conn_str.split(';') {
                let part = part.trim();
                if part.starts_with("AccountName=") {
                    storage_account = part.replace("AccountName=", "");
                } else if part.starts_with("AccountKey=") {
                    storage_key = part.replace("AccountKey=", "");
                }
            }
        }
    }

    if storage_key.is_empty() {
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({
                "status": "error",
                "message": "STORAGE_ACCOUNT_KEY atau AZURE_STORAGE_CONNECTION_STRING belum dikonfigurasi di Environment Variables Container Apps"
            })),
        ));
    }

    let blob_url = format!(
        "https://{}.blob.core.windows.net/firmware/{}",
        storage_account.trim(),
        file_name.trim()
    );

    let mut hasher = Sha256::new();
    hasher.update(&file_bytes);
    let sha256_hex = format!("{:x}", hasher.finalize());
    let size_bytes = file_bytes.len() as u64;

    let client = reqwest::Client::new();
    let now = Utc::now().format("%a, %d %b %Y %H:%M:%S GMT").to_string();

    let auth_header = match generate_azure_shared_key_auth(
        &storage_account,
        &storage_key,
        file_bytes.len(),
        &file_name,
        &now,
    ) {
        Ok(auth) => auth,
        Err(e) => {
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "status": "error",
                    "message": e
                })),
            ));
        }
    };

    let res = client
        .put(&blob_url)
        .header("Authorization", auth_header)
        .header("x-ms-blob-type", "BlockBlob")
        .header("x-ms-date", &now)
        .header("x-ms-version", "2020-10-02")
        .header("Content-Length", file_bytes.len().to_string())
        .body(file_bytes)
        .send()
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({
                    "status": "error",
                    "message": format!("Gagal terhubung ke Azure Blob: {}", e)
                })),
            )
        })?;

    if res.status().is_success() {
        let ver_str = version_input
            .clone()
            .unwrap_or_else(|| file_name.trim_end_matches(".bin").to_string());
        let reg_item = FirmwareRegistryItem {
            id: Uuid::new_v4().to_string(),
            doc_type: "firmware_registry".to_string(),
            version: ver_str.clone(),
            version_code: version_code_input,
            tenant: tenant_input,
            device_id: device_id_input.clone(),
            chunk_bytes: chunk_bytes_input,
            timeout_ms: timeout_ms_input,
            file_name: file_name.clone(),
            sha256: sha256_hex.clone(),
            size_bytes,
            blob_url: blob_url.clone(),
            model_id: Some("p2-d2-gas-6cls".to_string()),
            uploaded_at: Utc::now(),
            active: true,
        };
        if let Some(repo) = &state.repo {
            let pk = reg_item
                .device_id
                .as_deref()
                .unwrap_or("ota-registry");
            if let Err(e) = repo.create_doc(pk, &reg_item.id, &reg_item).await {
                eprintln!("[ERROR] Gagal simpan firmware_registry ke Cosmos DB (pk={}): {}", pk, e);
            }
            if let Some(target_dev) = device_id_input {
                let ota_rec = OtaStatusRecord {
                    id: format!("ota-{}", target_dev),
                    doc_type: "ota_status".to_string(),
                    device_id: target_dev.clone(),
                    state: "AVAILABLE".to_string(),
                    target_version: ver_str,
                    current_version: "v1.0.0".to_string(),
                    slot_aktif: "ota_0".to_string(),
                    progress_pct: 10,
                    message: format!("Kampanye OTA {} siap diunduh", file_name),
                    updated_at: Utc::now(),
                };
                let _ = repo.upsert_doc(&target_dev, &ota_rec.id, &ota_rec).await;
            }
        }

        Ok(Json(serde_json::json!({
            "status": "success",
            "message": "Firmware berhasil diunggah ke Azure Storage. Pemicu OTA diaktifkan.",
            "file_name": file_name,
            "sha256": sha256_hex,
            "url": blob_url
        })))
    } else {
        let err_text = res.text().await.unwrap_or_default();
        Err((
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({
                "status": "error",
                "message": format!("Gagal unggah ke Azure Blob: {}", err_text)
            })),
        ))
    }
}

async fn create_sampling(
    State(state): State<Arc<AppState>>,
    Json(input): Json<CreateSampling>,
) -> Result<Json<Sampling>, (StatusCode, String)> {
    let coffee_type = input.coffee_type.trim().to_lowercase();
    if coffee_type.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "coffee_type tidak boleh kosong".into(),
        ));
    }

    let dev_id = input
        .device_id
        .clone()
        .unwrap_or_else(|| "esp32s3-device-01".into());
    let item = Sampling {
        id: Uuid::new_v4().to_string(),
        device_id: Some(dev_id),
        timestamp: Utc::now(),
        data: SamplingPayload {
            coffee_type,
            status_coffee: input.status_coffee,
            batch: input.batch,
            firmware_version: input.firmware_version,
            connected_wifi: input.connected_wifi,
            confidence_score: input.confidence_score,
            sensors: input.sensors,
        },
    };

    let msg = serde_json::to_string(&item).map_err(internal_error)?;
    let _ = state.tx.send(msg);

    Ok(Json(item))
}

async fn get_sampling(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplingQuery>,
) -> Result<Json<Vec<Sampling>>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let coffee_type = params
        .coffee_type
        .unwrap_or_else(|| "robusta".into())
        .to_lowercase();
    let items = repo.list_by_type(&coffee_type).await.map_err(internal_error)?;
    Ok(Json(items))
}

async fn statistics(
    State(state): State<Arc<AppState>>,
    Query(params): Query<SamplingQuery>,
) -> Result<Json<Statistics>, (StatusCode, String)> {
    let repo = require_repo(&state)?;
    let coffee_type = params
        .coffee_type
        .unwrap_or_else(|| "robusta".into())
        .to_lowercase();
    let items = repo.list_by_type(&coffee_type).await.map_err(internal_error)?;
    let count = items.len();

    if count == 0 {
        return Ok(Json(Statistics {
            coffee_type,
            count: 0,
            mq3_avg: 0.0,
            mq6_avg: 0.0,
            mq7_avg: 0.0,
            mq135_avg: 0.0,
            tgs2600_avg: 0.0,
            tgs2602_avg: 0.0,
            tgs2611_avg: 0.0,
            tgs2620_avg: 0.0,
            temperature_avg: 0.0,
            humidity_avg: 0.0,
        }));
    }

    let avg = |f: fn(&Sampling) -> f64| items.iter().map(f).sum::<f64>() / count as f64;

    Ok(Json(Statistics {
        coffee_type,
        count,
        mq3_avg: avg(|x| x.data.sensors.mq3),
        mq6_avg: avg(|x| x.data.sensors.mq6),
        mq7_avg: avg(|x| x.data.sensors.mq7),
        mq135_avg: avg(|x| x.data.sensors.mq135),
        tgs2600_avg: avg(|x| x.data.sensors.tgs2600),
        tgs2602_avg: avg(|x| x.data.sensors.tgs2602),
        tgs2611_avg: avg(|x| x.data.sensors.tgs2611),
        tgs2620_avg: avg(|x| x.data.sensors.tgs2620),
        temperature_avg: avg(|x| x.data.sensors.temperature),
        humidity_avg: avg(|x| x.data.sensors.humidity),
    }))
}

async fn websocket(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| websocket_task(socket, state.tx.subscribe()))
}

async fn websocket_task(mut socket: WebSocket, mut rx: broadcast::Receiver<String>) {
    while let Ok(message) = rx.recv().await {
        if socket.send(Message::Text(message.into())).await.is_err() {
            break;
        }
    }
}

fn internal_error<E: std::fmt::Display>(err: E) -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
}
