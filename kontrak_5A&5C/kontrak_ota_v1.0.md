# Kontrak Distribusi & Manifes OTA — v1.0 (Revisi Final 5A–5C)

- **Status:** Disepakati bersama Tim 5A & Tim 5C
- **Versi Skema (`schema_version`):** `"1.0"`
- **Perangkat Sasaran:** `esp32s3-device-01`
- **Jalur Pengiriman (Cloud $\rightarrow$ Perangkat):** Azure Blob Storage (`.bin`) $\rightarrow$ Event Grid (`BlobCreated`) $\rightarrow$ Azure Function (`trigger-ota`) $\rightarrow$ **IoT Hub Device Twin (`properties.desired.ota_offer`)**
- **Jalur Pelaporan Status (Perangkat $\rightarrow$ Cloud):** Topik kategori `ota/status` via pesan D2C Azure IoT Hub (dan opsional cermin ke `properties.reported` Device Twin).

---

## 1. Catatan Perubahan Protokol (Bagian 1.5 Panduan)
Mengingat platform 5C menggunakan **Azure IoT Hub**, transfer biner OTA disepakati beralih dari pengiriman potongan via MQTT `ota/chunk` menjadi unduhan **HTTPS SAS Token berjangka 2 jam (`firmware_url`)** yang dipicu melalui **Device Twin `properties.desired.ota_offer`**. Perubahan ini menghindari batas antrean C2D IoT Hub (50 pesan) dan batas payload JSON 4096 byte. Di sisi perangkat 5A, penulisan ke flash slot pasif tetap dilakukan secara bertahap per blok `chunk_size_byte = 1024` byte berbasis offset (`seq * chunk_size_byte`) untuk menjaga sifat idempoten (`T-OTA-07`).

---

## 2. Format Manifes pada `properties.desired.ota_offer`
```json
{
  "properties": {
    "desired": {
      "ota_offer": {
        "schema_version": "1.0",
        "campaign_id": "ota-2026-01",
        "device_id": "esp32s3-device-01",
        "ts": "2026-12-20T10:00:00Z",
        "fw_version": "1.1.0",
        "fw_version_code": 10100,
        "fw_sha256": "<64-char-hex-sha256>",
        "fw_size_byte": 524288,
        "chunk_size_byte": 1024,
        "chunk_count": 512,
        "chunk_encoding": "raw-http-range",
        "min_fw_version_code": 10000,
        "allow_downgrade": false,
        "timeout_unduh_s": 300,
        "timeout_self_test_s": 60,
        "firmware_url": "https://<account>.blob.core.windows.net/firmware/1.1.0.bin?<sas>"
      }
    }
  }
}