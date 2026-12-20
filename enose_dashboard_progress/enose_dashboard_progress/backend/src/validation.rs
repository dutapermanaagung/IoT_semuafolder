use chrono::{DateTime, TimeZone, Utc};
use serde_json::Value;

use crate::models::{InferencePayload, GAS_LABELS_D2};

pub const MAX_PAYLOAD_BYTES: usize = 4096;

#[derive(Debug, Clone)]
pub struct ValidationError {
    pub rule_code: String,
    pub reason: String,
}

impl ValidationError {
    fn new(rule_code: &str, reason: impl Into<String>) -> Self {
        Self {
            rule_code: rule_code.to_string(),
            reason: reason.into(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ValidatedInference {
    pub payload: InferencePayload,
    pub ts_effective: DateTime<Utc>,
    pub ts_server: DateTime<Utc>,
    pub ts_fallback_used: bool,
    pub confidence_max: f64,
    pub slot_aktif: String,
}

/// Sanitasi teks menggunakan allowlist karakter aman agar bebas karakter kontrol/injeksi.
pub fn sanitize_allowlist(input: &str, allow_slash: bool) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err("teks tidak boleh kosong".to_string());
    }
    let valid = trimmed.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(c, '.' | '_' | '-' | ':')
            || (allow_slash && c == '/')
    });
    if !valid {
        return Err(format!(
            "mengandung karakter di luar allowlist aman: '{}'",
            trimmed
        ));
    }
    Ok(trimmed.to_string())
}

fn parse_device_timestamp(ts_val: &Value) -> Option<DateTime<Utc>> {
    match ts_val {
        Value::Number(num) => {
            let raw = num.as_i64()?;
            if raw <= 0 {
                return None;
            }
            // Heuristik: > 1e12 dianggap milidetik, selain itu detik
            if raw > 1_000_000_000_000 {
                Utc.timestamp_millis_opt(raw).single()
            } else {
                Utc.timestamp_opt(raw, 0).single()
            }
        }
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|dt| dt.with_timezone(&Utc)),
        _ => None,
    }
}

/// Menjalankan validasi muatan P2/D2 (V1 s.d. V8) dan fallback waktu server jika ts_sync == false.
pub fn validate_inference_payload(
    path_device_id: &str,
    raw_bytes: &[u8],
) -> Result<ValidatedInference, ValidationError> {
    // V1: Batas ukuran muatan maksimal 4096 byte
    if raw_bytes.is_empty() || raw_bytes.len() > MAX_PAYLOAD_BYTES {
        return Err(ValidationError::new(
            "V1",
            format!(
                "Ukuran muatan {} byte tidak valid (harus 1..={} byte)",
                raw_bytes.len(),
                MAX_PAYLOAD_BYTES
            ),
        ));
    }

    // V2: JSON valid
    let raw_value: Value = serde_json::from_slice(raw_bytes)
        .map_err(|e| ValidationError::new("V2", format!("JSON tidak valid: {}", e)))?;

    let obj = raw_value
        .as_object()
        .ok_or_else(|| ValidationError::new("V2", "Muatan JSON harus berupa objek"))?;

    // V3: schema_version "1.0" dan tugas "klasifikasi"
    let schema_version = obj
        .get("schema_version")
        .and_then(|v| v.as_str())
        .ok_or_else(|| ValidationError::new("V3", "Medan schema_version wajib bertipe string"))?;
    if schema_version != "1.0" {
        return Err(ValidationError::new(
            "V3",
            format!("schema_version '{}' tidak didukung (wajib '1.0')", schema_version),
        ));
    }

    // V4: Medan wajib P2/D2 lengkap
    const REQUIRED_FIELDS: [&str; 19] = [
        "schema_version",
        "device_id",
        "msg_id",
        "ts",
        "ts_sync",
        "uptime_ms",
        "fw_version",
        "mode",
        "synthetic",
        "model_id",
        "model_sha256",
        "tugas",
        "label",
        "label_idx",
        "skor",
        "nilai",
        "nilai_satuan",
        "latensi_inferensi_us",
        "sumber_cuplikan",
    ];
    for field in REQUIRED_FIELDS {
        if !obj.contains_key(field) {
            return Err(ValidationError::new(
                "V4",
                format!("Medan wajib '{}' tidak ditemukan", field),
            ));
        }
    }

    if !obj.get("nilai").map(|v| v.is_null()).unwrap_or(false)
        || !obj.get("nilai_satuan").map(|v| v.is_null()).unwrap_or(false)
    {
        return Err(ValidationError::new(
            "V4",
            "Medan 'nilai' dan 'nilai_satuan' harus bernilai null untuk tugas klasifikasi P2",
        ));
    }

    let mut payload: InferencePayload = serde_json::from_value(raw_value).map_err(|e| {
        ValidationError::new("V4", format!("Tipe data medan muatan tidak sesuai kontrak: {}", e))
    })?;

    if payload.tugas != "klasifikasi" {
        return Err(ValidationError::new(
            "V3",
            format!("tugas '{}' tidak valid (wajib 'klasifikasi')", payload.tugas),
        ));
    }

    // V5: device_id path & payload harus cocok dan lolos allowlist
    let clean_path_dev = sanitize_allowlist(path_device_id, false)
        .map_err(|e| ValidationError::new("V8", format!("path device_id {}", e)))?;
    let clean_payload_dev = sanitize_allowlist(&payload.device_id, false)
        .map_err(|e| ValidationError::new("V8", format!("payload device_id {}", e)))?;

    if clean_path_dev != clean_payload_dev {
        return Err(ValidationError::new(
            "V5",
            format!(
                "device_id payload ('{}') tidak cocok dengan path ('{}')",
                clean_payload_dev, clean_path_dev
            ),
        ));
    }
    payload.device_id = clean_payload_dev;

    // V6: mode dan label 6 gas D2 valid serta label_idx cocok
    if payload.mode != "replay" && payload.mode != "live" {
        return Err(ValidationError::new(
            "V6",
            format!("mode '{}' tidak valid (harus 'replay' atau 'live')", payload.mode),
        ));
    }

    let normalized_label = payload.label.trim().to_lowercase();
    let expected_idx = GAS_LABELS_D2
        .iter()
        .position(|&g| g == normalized_label)
        .ok_or_else(|| {
            ValidationError::new(
                "V6",
                format!(
                    "label '{}' bukan bagian dari 6 gas Dataset D2 ({:?})",
                    payload.label, GAS_LABELS_D2
                ),
            )
        })?;

    if payload.label_idx != expected_idx {
        return Err(ValidationError::new(
            "V6",
            format!(
                "label_idx {} tidak cocok dengan label '{}' (seharusnya {})",
                payload.label_idx, normalized_label, expected_idx
            ),
        ));
    }
    payload.label = normalized_label;

    // V7: skor harus tepat 6 float dalam rentang [0.0, 1.0] & model_sha256 64 hex
    if payload.skor.len() != 6 {
        return Err(ValidationError::new(
            "V7",
            format!("skor harus berisi 6 probabilitas, ditemukan {}", payload.skor.len()),
        ));
    }
    for (idx, &s) in payload.skor.iter().enumerate() {
        if !s.is_finite() || !(0.0..=1.0).contains(&s) {
            return Err(ValidationError::new(
                "V7",
                format!("skor[{}]={} tidak valid (harus 0.0..=1.0)", idx, s),
            ));
        }
    }

    let sha_clean = payload.model_sha256.trim().to_lowercase();
    if sha_clean.len() != 64 || !sha_clean.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ValidationError::new(
            "V7",
            "model_sha256 harus berupa 64 karakter heksadesimal",
        ));
    }
    payload.model_sha256 = sha_clean;

    // V8: Sanitasi allowlist teks lainnya
    payload.msg_id = sanitize_allowlist(&payload.msg_id, false)
        .map_err(|e| ValidationError::new("V8", format!("msg_id {}", e)))?;
    payload.fw_version = sanitize_allowlist(&payload.fw_version, false)
        .map_err(|e| ValidationError::new("V8", format!("fw_version {}", e)))?;
    payload.model_id = sanitize_allowlist(&payload.model_id, false)
        .map_err(|e| ValidationError::new("V8", format!("model_id {}", e)))?;
    payload.sumber_cuplikan = sanitize_allowlist(&payload.sumber_cuplikan, true)
        .map_err(|e| ValidationError::new("V8", format!("sumber_cuplikan {}", e)))?;

    let slot_aktif = match payload.slot_aktif.as_deref() {
        Some(slot) => {
            let clean_slot = sanitize_allowlist(slot, false)
                .map_err(|e| ValidationError::new("V8", format!("slot_aktif {}", e)))?;
            if !matches!(clean_slot.as_str(), "factory" | "ota_0" | "ota_1") {
                return Err(ValidationError::new(
                    "V8",
                    format!("slot_aktif '{}' tidak dikenal", clean_slot),
                ));
            }
            payload.slot_aktif = Some(clean_slot.clone());
            clean_slot
        }
        None => "ota_0".to_string(),
    };

    // Fallback waktu server jika ts_sync == false
    let ts_server = Utc::now();
    let (ts_effective, ts_fallback_used) = if payload.ts_sync {
        match parse_device_timestamp(&payload.ts) {
            Some(dt) => (dt, false),
            None => (ts_server, true),
        }
    } else {
        (ts_server, true)
    };

    let confidence_max = payload
        .skor
        .iter()
        .copied()
        .fold(0.0_f64, f64::max);

    Ok(ValidatedInference {
        payload,
        ts_effective,
        ts_server,
        ts_fallback_used,
        confidence_max,
        slot_aktif,
    })
}
