# Kontrak Topik, Muatan MQTT, dan Ingesti Platform — v1.0 (Revisi Final 5A–5C)

- **Status:** Disepakati bersama Tim 5A (Edge D2) & Tim 5C (Azure IoT Hub)
- **Versi Skema (`schema_version`):** `"1.0"` (`EXPECTED_SCHEMA_VERSION = "1.0"`)
- **Identitas Perangkat Terdaftar:** `tenant = "kel14"`, `device_id = "esp32s3-device-01"`
- **Batas Ukuran Payload:** Maksimal `4096` byte UTF-8 (`MAX_PAYLOAD_BYTES = 4096`)

---

## 1. Pemetaan Jalur Azure IoT Hub (Bagian 9.5 Panduan)
Karena platform 5C menggunakan **Azure IoT Hub** (bukan broker Mosquitto umum), seluruh muatan JSON tetap mengikuti kontrak ini dengan pemetaan topik berikut:
- **Arah ESP32-S3 $\rightarrow$ Azure (D2C):**
  Perangkat menerbitkan ke topik baku `devices/esp32s3-device-01/messages/events/$.ct=application%2Fjson&$.ce=utf-8&topic_category=<kategori>`.
  Selain pada *property bag* MQTT, medan `"topic_category"` **juga disertakan di dalam objek JSON** agar parser platform selalu dapat mengenali kategori pesan tanpa gagal.
- **Arah Azure $\rightarrow$ ESP32-S3 (OTA):**
  Menggunakan **IoT Hub Device Twin** (`$iothub/twin/PATCH/properties/desired/#` & `$iothub/twin/res/#`) berisi `ota_offer` dan `firmware_url` (HTTPS SAS Azure Blob), sebagaimana disepakati pada `kontrak_ota_v1.0.md`.

---

## 2. Medan Wajib Bersama (Semua Pesan D2C dari 5A)
Setiap pesan JSON yang dikirim dari ESP32-S3 ke Azure IoT Hub **wajib** memuat:

| Medan | Tipe | Aturan / Keterangan |
| :--- | :--- | :--- |
| `schema_version` | `string` | Wajib `"1.0"` |
| `topic_category` | `string` | Salah satu: `telemetry/inference`, `telemetry/raw`, `telemetry/health`, `event/alarm`, `state/online`, `ota/status`, `ota/ack` |
| `device_id` | `string` | Wajib `"esp32s3-device-01"` (cocok dengan `iothub-connection-device-id`) |
| `msg_id` | `string` | Unik per pesan (format `esp32s3-device-01-<kat>-<counter9digit>`) untuk deduplikasi `(device_id, msg_id)` |
| `ts` | `string` | UTC ISO-8601 dengan zona eksplisit (`YYYY-MM-DDTHH:MM:SSZ`) |
| `ts_sync` | `boolean` | `true` bila SNTP sudah sinkron; `false` bila belum (platform wajib memakai `received_at`) |
| `uptime_ms` | `integer` | Lama perangkat hidup dalam milidetik (`>= 0`) |
| `fw_version` | `string` | Versi firmware berjalan, mis. `"1.0.0"` |
| `mode` | `string` | `"replay"` atau `"live"` |
| `synthetic` | `boolean` | `false` untuk pengujian perangkat/data nyata, `true` hanya untuk penerbit tiruan/uji beban |

---

## 3. Spesifikasi Muatan Per Kategori

### 3.1 `telemetry/inference` (QoS 1, maks 1 pesan/detik)
Khusus Tugas P2 (Dataset D2 — Klasifikasi 6 Gas):
- `model_id` (`string`): `"P2-mlp-int8-v1"`
- `model_sha256` (`string`): `"f99178af3e930d8855b0e0e900083c9d22b4789727fe4f12bb3b80fcfbf7f493"`
- `tugas` (`string`): `"klasifikasi"`
- `label` (`string`, wajib): salah satu dari `"etanol"`, `"etilena"`, `"amonia"`, `"asetaldehida"`, `"aseton"`, `"toluena"`
- `label_idx` (`integer`, wajib): `0..5` (0=etanol, 1=etilena, 2=amonia, 3=asetaldehida, 4=aseton, 5=toluena)
- `skor` (`number[]`, wajib): array berisi tepat `6` angka float (`0.0..1.0`)
- `nilai` (`null` pada klasifikasi, `object` pada regresi) & `nilai_satuan` (`null` pada klasifikasi, `"ppm"` pada regresi) — **platform wajib menerima nilai `null` ketika `tugas == "klasifikasi"`**.
- `latensi_inferensi_us` (`integer >= 0`)
- `sumber_cuplikan` (`string`): contoh `"D2:batch08:baris00001"` (pada mode `replay`) atau `null` (pada mode `live`).

### 3.2 `telemetry/raw` (QoS 0, maks 10 pesan/detik)
- `kanal` (`string[]`, wajib, mis. `["adc0"]` atau `["s00","s01"]`), `nilai_adc` (`number[]`, panjang sama dengan `kanal`), `nilai_satuan` (`"LSB"`).
- Opsional / bila sensor terpasang: `resistansi_kohm` (`number[]` atau `null`), `suhu_c` (`number` atau `null`), `kelembapan_rh` (`number` atau `null`), `catatan` (`string`).

### 3.3 `telemetry/health` (QoS 1, maks 1 pesan/menit)
- Wajib: `heap_bebas_byte` (`>= 0`), `rssi_dbm`, `slot_aktif` (`"A"` atau `"B"`).
- Tambahan: `reconnect_count`, `publish_gagal_count`, `reset_reason`.

### 3.4 `event/alarm` (QoS 1, jeda min 5 detik)
- Wajib: `jenis` (`"gas_terdeteksi"` / `"drift_tinggi"` / `"sistem"`), `tingkat` (`"info"`, `"peringatan"`, `"kritis"`), `pesan` (`string` dibersihkan sebelum tampil).
- Tambahan: `nilai_pemicu`, `ambang`.

### 3.5 `state/online` (QoS 1) & Deteksi Hilang Kontak di Azure
- Wajib: `status` (`"online"` / `"offline"`), `alasan` (`"boot"` / `"shutdown"` / `"will"`), `slot_aktif` (`"A"` / `"B"`).
- **Catatan Azure IoT Hub:** Karena Azure IoT Hub tidak meneruskan LWT MQTT kustom secara langsung, keadaan *hilang kontak* (setara `"will"`) dideteksi di sisi 5C melalui event `Microsoft.Devices.DeviceDisconnected` (Event Grid) atau timeout ketiadaan pesan/heartbeat `telemetry/health` > 180 detik tanpa pesan `"alasan": "shutdown"`.

### 3.6 `ota/status` (QoS 1, dipicu setiap transisi keadaan) — *Ditambahkan ke Ingesti 5C*
- Wajib menyertakan seluruh **Medan Wajib Bersama** (termasuk `fw_version`, `mode`, `synthetic`), ditambah:
  - `campaign_id` (`string`), `state` (salah satu dari 10 state baku: `IDLE`, `OFFERED`, `DOWNLOADING`, `VERIFYING`, `READY_TO_BOOT`, `REBOOTING`, `SELF_TEST`, `CONFIRMED`, `FAILED`, `ROLLED_BACK`), `state_sebelumnya` (`string` atau `null`), `alasan` (`string` atau `null` sesuai Tabel B.2), `chunk_diterima` (`integer`), `chunk_total` (`integer`), `fw_version_berjalan` (`string`), `fw_version_sasaran` (`string`), `slot_aktif` (`"A"`/`"B"`), `slot_sasaran` (`"A"`/`"B"`/`null`).

---

## 4. Aturan Penolakan (`DeadLetterData`), Rentang Nilai, & Deduplikasi
- Penolakan: `terlalu_besar` (>4096 B), `json_tidak_sah`, `versi_tidak_dikenal`, `medan_hilang:<medan>`, `tipe_salah:<medan>`, `id_tidak_cocok`, `topik_tidak_dikenal`.
- Peringatan `out_of_range_fields`: `latensi_inferensi_us` di luar `0..60000000`, `suhu_c` di luar `-40..125`, `kelembapan_rh` di luar `0..100`.
- Deduplikasi berdasarkan kunci unik `(device_id, msg_id)`.

## 5. Riwayat Versi Kontrak
| Versi | Tanggal | Disetujui oleh | Perubahan |
| :---: | :--- | :--- | :--- |
| 1.0 | 2026-12-20 | Tim 5A / Tim 5C | Penyeragaman `device_id=esp32s3-device-01`, penambahan `topic_category` & kategori `ota/status` pada ingesti, pemetaan Azure IoT Hub, dan penyesuaian model D2 `P2-mlp-int8-v1`. |