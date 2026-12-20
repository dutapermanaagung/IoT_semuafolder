use std::collections::HashMap;

use azure_core::credentials::Secret;
use azure_data_cosmos::clients::ContainerClient;
use azure_data_cosmos::feed::FeedScope;
use azure_data_cosmos::{AccountEndpoint, AccountReference, CosmosClient, RoutingStrategy};
use chrono::{DateTime, TimeZone, Utc};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::models::{
    AlarmEvent, DeadLetterRecord, DeviceState, FirmwareRegistryItem, InferencePayload,
    InferenceRecord, OtaStatusRecord, Sampling, GAS_LABELS_D2,
};

#[derive(Clone)]
pub struct CosmosRepo {
    container: ContainerClient,
    dead_letter_container: ContainerClient,
}

impl CosmosRepo {
    pub async fn new(
        endpoint: String,
        key: String,
        database: String,
        container: String,
        dead_letter_container: String,
    ) -> anyhow::Result<Self> {
        let account_endpoint: AccountEndpoint = endpoint.parse()?;
        let secret_key = Secret::new(key);

        let account = AccountReference::with_authentication_key(account_endpoint, secret_key);

        let client = CosmosClient::builder()
            .build(account, RoutingStrategy::ProximityTo("Southeast Asia".into()))
            .await?;

        let database_client = client.database_client(database);
        let container_client = database_client.container_client(container, None).await?;
        let dl_client = database_client
            .container_client(dead_letter_container, None)
            .await?;

        Ok(Self {
            container: container_client,
            dead_letter_container: dl_client,
        })
    }

    /// Query ringan ke Cosmos DB untuk memastikan koneksi & kredensial aktif.
    pub async fn ping_count(&self) -> anyhow::Result<u64> {
        let mut pager = self
            .container
            .query_items::<Value>(
                "SELECT TOP 1 c.id FROM c",
                FeedScope::full_container(),
                None,
            )
            .await?;
        if let Some(res) = pager.next().await {
            let _ = res?;
            Ok(1)
        } else {
            Ok(0)
        }
    }

    #[allow(dead_code)]
    pub async fn insert(&self, item: &Sampling) -> anyhow::Result<()> {
        let pk = item
            .device_id
            .clone()
            .unwrap_or_else(|| "esp32s3-device-01".to_string());

        self.container
            .create_item(pk, &item.id, item.clone(), None)
            .await?;
        Ok(())
    }

    pub async fn list_by_type(&self, coffee_type: &str) -> anyhow::Result<Vec<Sampling>> {
        let lower = coffee_type.to_lowercase();
        let query = format!(
            "SELECT * FROM c WHERE (c.data.coffee_type = '{lower}' OR LOWER(c.data.coffee_type) = '{lower}') ORDER BY c.timestamp DESC"
        );

        let mut pager = self
            .container
            .query_items::<Sampling>(&query, FeedScope::full_container(), None)
            .await?;

        let mut output = Vec::new();
        while let Some(item_result) = pager.next().await {
            output.push(item_result?);
        }

        Ok(output)
    }

    pub async fn create_doc<T: Serialize + Send + Sync>(
        &self,
        pk: &str,
        id: &str,
        doc: &T,
    ) -> anyhow::Result<()> {
        self.container
            .create_item(pk.to_string(), id, doc, None)
            .await?;
        Ok(())
    }

    pub async fn create_dead_letter_doc<T: Serialize + Send + Sync>(
        &self,
        pk: &str,
        id: &str,
        doc: &T,
    ) -> anyhow::Result<()> {
        self.dead_letter_container
            .create_item(pk.to_string(), id, doc, None)
            .await?;
        Ok(())
    }

    pub async fn upsert_doc<T: Serialize + Send + Sync>(
        &self,
        pk: &str,
        id: &str,
        doc: &T,
    ) -> anyhow::Result<()> {
        self.container
            .upsert_item(pk.to_string(), id, doc, None)
            .await?;
        Ok(())
    }

    pub async fn exists_inference_msg(
        &self,
        device_id: &str,
        msg_id: &str,
    ) -> anyhow::Result<bool> {
        let query = format!(
            "SELECT TOP 1 c.id FROM c WHERE c.device_id = '{device_id}' AND c.msg_id = '{msg_id}'"
        );
        let mut pager = self
            .container
            .query_items::<Value>(&query, FeedScope::full_container(), None)
            .await?;
        Ok(pager.next().await.is_some())
    }

    /// Membaca telemetri inferensi dari TelemetryData (mendukung format bersarang `data.*`, `payload.*`, maupun flat).
    pub async fn list_inference(
        &self,
        include_synthetic: bool,
        device_id: Option<&str>,
        limit: usize,
    ) -> anyhow::Result<Vec<InferenceRecord>> {
        let mut clauses = vec![
            "(c.doc_type = 'inference' OR c.data.tugas = 'klasifikasi' OR c.data.topic = 'telemetry/inference' OR IS_DEFINED(c.data.label) OR IS_DEFINED(c.label))".to_string()
        ];
        if !include_synthetic {
            clauses.push("(c.synthetic = false OR NOT IS_DEFINED(c.synthetic))".to_string());
        }
        if let Some(dev) = device_id {
            clauses.push(format!("c.device_id = '{}'", dev));
        }

        let query = format!(
            "SELECT TOP {} * FROM c WHERE {}",
            limit.clamp(1, 1000),
            clauses.join(" AND ")
        );

        let raw_docs = self.query_list::<Value>(&query).await?;
        let mut records: Vec<InferenceRecord> = raw_docs
            .into_iter()
            .filter_map(normalize_inference_doc)
            .collect();

        records.sort_by(|a, b| b.ts_effective.cmp(&a.ts_effective));
        Ok(records)
    }

    pub async fn list_devices(&self) -> anyhow::Result<Vec<DeviceState>> {
        let explicit = self
            .query_list::<DeviceState>("SELECT * FROM c WHERE c.doc_type = 'device_state'")
            .await
            .unwrap_or_default();

        let mut by_dev: HashMap<String, DeviceState> = HashMap::new();
        for d in explicit {
            by_dev.insert(d.device_id.clone(), d);
        }

        // Lengkapi juga dari telemetri inferensi terbaru di TelemetryData
        if let Ok(inferences) = self.list_inference(true, None, 200).await {
            let now = Utc::now();
            for rec in inferences {
                let entry = by_dev.entry(rec.device_id.clone()).or_insert_with(|| {
                    let age_secs = now.signed_duration_since(rec.ts_effective).num_seconds();
                    let status = if age_secs <= 300 { "online" } else { "shutdown" };
                    DeviceState {
                        id: format!("dev-{}", rec.device_id),
                        doc_type: "device_state".to_string(),
                        device_id: rec.device_id.clone(),
                        status: status.to_string(),
                        fw_version: rec.fw_version.clone(),
                        slot_aktif: rec.slot_aktif.clone(),
                        last_seen: rec.ts_effective,
                        uptime_ms: rec.payload.uptime_ms,
                        ts_sync: rec.payload.ts_sync,
                        last_mode: rec.mode.clone(),
                        last_label: Some(rec.label.clone()),
                        last_confidence: Some(rec.confidence_max),
                    }
                });

                if rec.ts_effective > entry.last_seen {
                    entry.last_seen = rec.ts_effective;
                    entry.fw_version = rec.fw_version.clone();
                    entry.slot_aktif = rec.slot_aktif.clone();
                    entry.last_label = Some(rec.label.clone());
                    entry.last_confidence = Some(rec.confidence_max);
                    entry.last_mode = rec.mode.clone();
                }
            }
        }

        let mut list: Vec<DeviceState> = by_dev.into_values().collect();
        list.sort_by(|a, b| b.last_seen.cmp(&a.last_seen));
        Ok(list)
    }

    pub async fn list_dead_letters(&self, limit: usize) -> anyhow::Result<Vec<DeadLetterRecord>> {
        let query = format!("SELECT TOP {} * FROM c", limit.clamp(1, 500));
        let raw_docs = self
            .query_container_list::<Value>(&self.dead_letter_container, &query)
            .await
            .unwrap_or_default();

        let mut out: Vec<DeadLetterRecord> = raw_docs
            .into_iter()
            .filter_map(normalize_dead_letter_doc)
            .collect();

        // Sertakan juga jika ada dead_letter di container utama (kompatibilitas)
        if let Ok(legacy_docs) = self
            .query_list::<Value>(&format!(
                "SELECT TOP {} * FROM c WHERE c.doc_type = 'dead_letter'",
                limit.clamp(1, 500)
            ))
            .await
        {
            for v in legacy_docs {
                if let Some(dl) = normalize_dead_letter_doc(v) {
                    if !out.iter().any(|x| x.id == dl.id) {
                        out.push(dl);
                    }
                }
            }
        }

        out.sort_by(|a, b| b.received_at.cmp(&a.received_at));
        Ok(out)
    }

    pub async fn list_alarms(&self, limit: usize) -> anyhow::Result<Vec<AlarmEvent>> {
        let query = format!(
            "SELECT TOP {} * FROM c WHERE c.doc_type = 'alarm'",
            limit.clamp(1, 500)
        );
        let mut items = self.query_list::<AlarmEvent>(&query).await?;
        items.sort_by(|a, b| b.ts.cmp(&a.ts));
        Ok(items)
    }

   pub async fn list_ota_status(&self) -> anyhow::Result<Vec<OtaStatusRecord>> {
        // Ganti &self.dead_letter_container jika nama field di struct CosmosRepo berbeda
        let query = "SELECT * FROM c WHERE c.doc_type = 'ota_campaign' AND c.campaign_id != 'none'";
        let items: Vec<serde_json::Value> = self
            .query_container_list(&self.dead_letter_container, query)
            .await?;

        let mut latest_by_device: std::collections::HashMap<String, OtaStatusRecord> =
            std::collections::HashMap::new();

        for doc in items {
            let device_id = doc
                .get("device_id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if device_id.is_empty() {
                continue;
            }

            let updated_at = doc
                .get("updated_at")
                .and_then(|v| v.as_str())
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.with_timezone(&chrono::Utc))
                .unwrap_or_else(chrono::Utc::now);

            let state = doc
                .get("state")
                .and_then(|v| v.as_str())
                .unwrap_or("IDLE")
                .to_string();

            let progress_pct = doc
                .get("progress_pct")
                .and_then(|v| v.as_u64())
                .unwrap_or(0)
                .min(100) as u8;

            let target_version = doc
                .get("fw_version_sasaran")
                .or_else(|| doc.get("fw_version"))
                .and_then(|v| v.as_str())
                .unwrap_or("v1.0.0")
                .to_string();

            let current_version = doc
                .get("fw_version_berjalan")
                .and_then(|v| v.as_str())
                .unwrap_or("v1.0.0")
                .to_string();

            let slot_aktif = doc
                .get("slot_aktif")
                .and_then(|v| v.as_str())
                .unwrap_or("A")
                .to_string();

            let message = doc
                .get("error_reason")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let record = OtaStatusRecord {
                id: doc.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                doc_type: "ota_status".to_string(),
                device_id: device_id.clone(),
                state,
                target_version,
                current_version,
                slot_aktif,
                progress_pct,
                message,
                updated_at,
            };

            let should_replace = match latest_by_device.get(&device_id) {
                Some(existing) => updated_at > existing.updated_at,
                None => true,
            };
            if should_replace {
                latest_by_device.insert(device_id, record);
            }
        }

        let mut result: Vec<OtaStatusRecord> = latest_by_device.into_values().collect();
        result.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(result)
    }
    pub async fn list_ota_registry(&self) -> anyhow::Result<Vec<FirmwareRegistryItem>> {
        let query = "SELECT * FROM c WHERE c.doc_type = 'firmware_registry'";
        let mut items = self.query_list::<FirmwareRegistryItem>(query).await?;
        items.sort_by(|a, b| b.uploaded_at.cmp(&a.uploaded_at));
        Ok(items)
    }

    async fn query_list<T>(&self, query: &str) -> anyhow::Result<Vec<T>>
    where
        T: for<'de> Deserialize<'de> + Send + 'static,
    {
        self.query_container_list(&self.container, query).await
    }

    async fn query_container_list<T>(
        &self,
        container: &ContainerClient,
        query: &str,
    ) -> anyhow::Result<Vec<T>>
    where
        T: for<'de> Deserialize<'de> + Send + 'static,
    {
        let mut pager = container
            .query_items::<T>(query, FeedScope::full_container(), None)
            .await?;

        let mut output = Vec::new();
        while let Some(item_result) = pager.next().await {
            output.push(item_result?);
        }
        Ok(output)
    }
}

fn parse_any_timestamp(val: Option<&Value>) -> Option<DateTime<Utc>> {
    let v = val?;
    match v {
        Value::String(s) => DateTime::parse_from_rfc3339(s.trim())
            .ok()
            .map(|dt| dt.with_timezone(&Utc)),
        Value::Number(n) => {
            let raw = n.as_i64()?;
            if raw <= 0 {
                return None;
            }
            if raw > 1_000_000_000_000 {
                Utc.timestamp_millis_opt(raw).single()
            } else {
                Utc.timestamp_opt(raw, 0).single()
            }
        }
        _ => None,
    }
}

fn normalize_inference_doc(doc: Value) -> Option<InferenceRecord> {
    let obj = doc.as_object()?;

    // Sumber field inferensi bisa di `data` (Cosmos IoT Hub), `payload` (legacy/backend), atau root
    let nested = obj
        .get("data")
        .and_then(|v| v.as_object())
        .or_else(|| obj.get("payload").and_then(|v| v.as_object()))
        .unwrap_or(obj);

    let label = nested
        .get("label")
        .and_then(|v| v.as_str())
        .or_else(|| obj.get("label").and_then(|v| v.as_str()))?
        .trim()
        .to_lowercase();

    let label_idx = nested
        .get("label_idx")
        .and_then(|v| v.as_u64())
        .or_else(|| obj.get("label_idx").and_then(|v| v.as_u64()))
        .map(|n| n as usize)
        .unwrap_or_else(|| {
            GAS_LABELS_D2
                .iter()
                .position(|&g| g == label)
                .unwrap_or(0)
        });

    let skor: Vec<f64> = nested
        .get("skor")
        .and_then(|v| v.as_array())
        .or_else(|| obj.get("skor").and_then(|v| v.as_array()))
        .map(|arr| arr.iter().filter_map(|x| x.as_f64()).collect())
        .unwrap_or_else(|| vec![0.0; 6]);

    let confidence_max = obj
        .get("confidence_max")
        .and_then(|v| v.as_f64())
        .unwrap_or_else(|| skor.iter().copied().fold(0.0_f64, f64::max));

    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let device_id = obj
        .get("device_id")
        .and_then(|v| v.as_str())
        .unwrap_or("esp32s3-device-01")
        .to_string();
    let msg_id = obj
        .get("msg_id")
        .and_then(|v| v.as_str())
        .unwrap_or(&id)
        .to_string();

    let ts_effective = parse_any_timestamp(obj.get("ts_effective"))
        .or_else(|| parse_any_timestamp(obj.get("timestamp")))
        .or_else(|| parse_any_timestamp(obj.get("ts_device")))
        .or_else(|| parse_any_timestamp(obj.get("received_at")))
        .or_else(|| parse_any_timestamp(obj.get("ts")))
        .unwrap_or_else(Utc::now);

    let ts_server = parse_any_timestamp(obj.get("ts_server"))
        .or_else(|| parse_any_timestamp(obj.get("received_at")))
        .unwrap_or(ts_effective);

    let ts_sync = obj.get("ts_sync").and_then(|v| v.as_bool()).unwrap_or(true);
    let ts_fallback_used = obj
        .get("ts_fallback_used")
        .and_then(|v| v.as_bool())
        .unwrap_or(!ts_sync);

    let synthetic = obj
        .get("synthetic")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mode = obj
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("live")
        .to_string();
    let fw_version = obj
        .get("fw_version")
        .and_then(|v| v.as_str())
        .unwrap_or("v1.0.0")
        .to_string();
    let slot_aktif = obj
        .get("slot_aktif")
        .and_then(|v| v.as_str())
        .or_else(|| nested.get("slot_aktif").and_then(|v| v.as_str()))
        .unwrap_or("ota_0")
        .to_string();
    let uptime_ms = obj.get("uptime_ms").and_then(|v| v.as_u64()).unwrap_or(0);
    let latensi_inferensi_us = nested
        .get("latensi_inferensi_us")
        .and_then(|v| v.as_u64())
        .or_else(|| obj.get("latensi_inferensi_us").and_then(|v| v.as_u64()))
        .unwrap_or(0);
    let sumber_cuplikan = nested
        .get("sumber_cuplikan")
        .and_then(|v| v.as_str())
        .or_else(|| obj.get("sumber_cuplikan").and_then(|v| v.as_str()))
        .map(|s| s.to_string());

    let payload = InferencePayload {
        schema_version: obj
            .get("schema_version")
            .and_then(|v| v.as_str())
            .unwrap_or("1.0")
            .to_string(),
        device_id: device_id.clone(),
        msg_id: msg_id.clone(),
        ts: obj
            .get("ts")
            .or_else(|| obj.get("ts_device"))
            .cloned()
            .unwrap_or_else(|| Value::String(ts_effective.to_rfc3339())),
        ts_sync,
        uptime_ms,
        fw_version: fw_version.clone(),
        slot_aktif: Some(slot_aktif.clone()),
        mode: mode.clone(),
        synthetic,
        model_id: nested
            .get("model_id")
            .and_then(|v| v.as_str())
            .unwrap_or("p2-d2-gas-6cls")
            .to_string(),
        model_sha256: nested
            .get("model_sha256")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        tugas: nested
            .get("tugas")
            .and_then(|v| v.as_str())
            .unwrap_or("klasifikasi")
            .to_string(),
        label: label.clone(),
        label_idx,
        skor: skor.clone(),
        nilai: None,
        nilai_satuan: None,
        latensi_inferensi_us,
        sumber_cuplikan: sumber_cuplikan.clone().unwrap_or_default(),
    };

    Some(InferenceRecord {
        id,
        doc_type: "inference".to_string(),
        device_id,
        msg_id,
        ts_effective,
        ts_server,
        ts_fallback_used,
        synthetic,
        mode,
        label,
        label_idx,
        confidence_max,
        fw_version,
        slot_aktif,
        latensi_inferensi_us,
        sumber_cuplikan,
        skor,
        payload,
    })
}

fn normalize_dead_letter_doc(doc: Value) -> Option<DeadLetterRecord> {
    let obj = doc.as_object()?;
    let id = obj
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("dl-unknown")
        .to_string();
    let device_id = obj
        .get("device_id")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let received_at = parse_any_timestamp(obj.get("received_at"))
        .or_else(|| parse_any_timestamp(obj.get("timestamp")))
        .unwrap_or_else(Utc::now);
    let rule_code = obj
        .get("rule_code")
        .and_then(|v| v.as_str())
        .unwrap_or("V-ERR")
        .to_string();
    let reason = obj
        .get("reason")
        .and_then(|v| v.as_str())
        .or_else(|| obj.get("error").and_then(|v| v.as_str()))
        .unwrap_or("Muatan gagal validasi")
        .to_string();
    let raw_payload = obj
        .get("raw_payload")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| {
            obj.get("payload")
                .map(|p| p.to_string())
                .unwrap_or_default()
        });
    let raw_size_bytes = obj
        .get("raw_size_bytes")
        .and_then(|v| v.as_u64())
        .map(|n| n as usize)
        .unwrap_or_else(|| raw_payload.len());

    Some(DeadLetterRecord {
        id,
        doc_type: "dead_letter".to_string(),
        device_id,
        received_at,
        rule_code,
        reason,
        raw_size_bytes,
        raw_payload,
    })
}