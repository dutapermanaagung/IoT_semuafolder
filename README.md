# IoT_semuafolder — Dokumentasi Sistem & Kontrak Dasar (M1)

Repositori platform (Kelas 5C) untuk ingest telemetri, validasi skema, manajemen kampanye OTA, dan ekspor audit CSV pada proyek ESP32-S3.

## Ruang Lingkup M1 (Baseline Sistem)
- **Peran & Batas Tanggung Jawab:** Kelas 5C mengelola Azure Functions (`jembatan-iot`, `trigger-ota`, `ota-status`, `ota-watchdog`), penyimpanan Cosmos DB (`IoTDatabase`), dan skrip ekspor CSV (`buat_csv.js`).
- **Kontainer & Kendala RU:** `TelemetryData` menyimpan telemetri tervalidasi; `DeadLetterData` menggabungkan surat mati (`doc_type: "dead_letter"`) dan riwayat OTA (`doc_type: "ota_campaign"`) karena batas RU Cosmos DB.
- **Integritas Data:** data bertanda `synthetic: true` tidak dihapus saat *ingest*, tetapi wajib dikecualikan dari statistik laporan akhir.
- **Keamanan:** kredensial (`AccountKey`, `StorageAccountKey`, SAS URL) tidak boleh di-*commit* ke repositori; gunakan *environment variable* / Application Settings.

## Komponen Utama
- `jembatan-iot.js`: Event Hub trigger untuk validasi skema, deduplikasi pesan, routing `TelemetryData` / `DeadLetterData`.
- `trigger-ota.js`: Event Grid `BlobCreated` trigger (SHA-256, anti-*downgrade* awal, Device Twin `ota_offer`), HTTP `ota-status` (transisi `DOWNLOADING`–`ROLLED_BACK`), dan timer `ota-watchdog` (deteksi `stalled`).
- `buat_csv.js`: ekspor `hasil/surat_mati_contoh.csv`, `hasil/registri_firmware.csv`, dan `hasil/penghitung_penerimaan.csv`.

## Kontrak & Artefak
- Kontrak manifes OTA: `kontrak/kontrak_ota_v1.0.md`
- Log uji M6: `hasil/ota_status_T-OTA-01.log` s.d. `T-OTA-07.log`
- Grafik kampanye OTA: `gnuplot` (`.gp` & `.dat`)
