# IoT_semuafolder — Dokumentasi Sistem & Kontrak Final (v1.0)

Repositori platform (Kelas 5C, tenant `kel14`) untuk ingest telemetri, validasi skema, manajemen kampanye OTA, dan ekspor audit CSV pada perangkat `esp32s3-device-01` (dataset D2, model `P2-mlp-int8-v1`).

## Ruang Lingkup & Kesepakatan Final (5A–5C)
- **Peran & Batas Tanggung Jawab:** Kelas 5C mengelola Azure Functions (`jembatan-iot`, `trigger-ota`, `ota-status`, `ota-watchdog`), penyimpanan Cosmos DB (`IoTDatabase`), dan skrip ekspor CSV (`buat_csv.js`).
- **Jalur Komunikasi:**
  - **D2C (ESP32-S3 → Azure IoT Hub):** JSON UTF-8 (maks. 4096 byte) dengan `topic_category` di dalam payload JSON sekaligus *property bag* MQTT, serta medan wajib bersama termasuk `fw_version`, `mode`, dan `synthetic`.
  - **OTA (Cloud → Perangkat):** Blob Storage (`firmware/*.bin`) → Event Grid (`BlobCreated`) → `trigger-ota` → IoT Hub Device Twin (`properties.desired.ota_offer`) dengan unduhan HTTPS SAS (`chunk_encoding: "raw-http-range"`, masa berlaku 2 jam; tanpa chunking MQTT biner).
  - **Pelaporan OTA:** kategori `ota/status` (10 state: `IDLE` s.d. `ROLLED_BACK`) via D2C / endpoint `ota-status` (dan opsional cermin ke `properties.reported`).
  - **Deteksi Putus Kontak:** event `Microsoft.Devices.DeviceDisconnected` atau ketiadaan `telemetry/health` > 180 detik tanpa `alasan: "shutdown"`.
- **Aturan Validasi & Deduplikasi:** deduplikasi `(device_id, msg_id)`; peringatan rentang nilai (`out_of_range_fields`); pada `telemetry/inference` dengan `tugas == "klasifikasi"`, `nilai: null` dan `nilai_satuan: null` diterima.
- **Kontainer & Kendala RU:** `TelemetryData` menyimpan telemetri tervalidasi; `DeadLetterData` menggabungkan surat mati (`doc_type: "dead_letter"`) dan riwayat OTA (`doc_type: "ota_campaign"`) karena batas RU Cosmos DB.
- **Integritas Data:** data bertanda `synthetic: true` tidak dihapus saat *ingest*, tetapi wajib dikecualikan dari statistik laporan akhir.
- **Keamanan:** kredensial (`AccountKey`, `StorageAccountKey`, SAS URL, Function Key) tidak boleh di-*commit* ke repositori; gunakan *environment variable* / Application Settings.

## Komponen Utama
- `jembatan-iot.js`: Event Hub / IoT Hub trigger untuk validasi skema (termasuk `topic_category` & `ota/status`), deduplikasi pesan, dan routing `TelemetryData` / `DeadLetterData`.
- `trigger-ota.js`: Event Grid `BlobCreated` trigger (SHA-256, anti-*downgrade*, Device Twin `ota_offer` & SAS URL), HTTP `ota-status` (transisi `IDLE`–`ROLLED_BACK`), dan timer `ota-watchdog` (deteksi `stalled`).
- `buat_csv.js`: ekspor `hasil/surat_mati_contoh.csv`, `hasil/registri_firmware.csv`, dan `hasil/penghitung_penerimaan.csv`.

## Kontrak & Artefak
- Kontrak manifes OTA (final): `kontrak_ota_v1.0.md`
- Kontrak topik, muatan & ingesti (final): `kontrak_mqtt_v1.0.md` & `kontrak_mqtt_ota_v1.0 (1).json`
- Log uji M6: `hasil/ota_status_T-OTA-01.log` s.d. `T-OTA-07.log`
- Grafik kampanye OTA: `gnuplot` (`.gp` & `.dat`)