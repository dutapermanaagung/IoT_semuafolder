import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  BarChart,
  Bar,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  Cell,
} from "recharts";
import "./style.css";

const CONTAINER_URL =
  "backend-db.bravedesert-90e1dd1a.indonesiacentral.azurecontainerapps.io";
const API = import.meta.env.VITE_API_URL || `https://${CONTAINER_URL}`;
const WS_URL =
  import.meta.env.VITE_WS_URL ||
  API.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://") + "/ws";

const GAS_LABELS_D2 = [
  "etanol",
  "etilena",
  "amonia",
  "asetaldehida",
  "aseton",
  "toluena",
];

const GAS_COLORS = {
  etanol: "#14b8a6",
  etilena: "#10b981",
  amonia: "#f59e0b",
  asetaldehida: "#38bdf8",
  aseton: "#a78bfa",
  toluena: "#f43f5e",
};

const OTA_OFFICIAL_STATES = [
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

function App() {
  const [backendOnline, setBackendOnline] = useState(false);
  const [dbStatus, setDbStatus] = useState("Checking...");
  const [includeSynthetic, setIncludeSynthetic] = useState(false);
  const [selectedDevice, setSelectedDevice] = useState("");

  // D1-D6 State
  const [devices, setDevices] = useState([]);
  const [inferences, setInferences] = useState([]);
  const [ingestionHealth, setIngestionHealth] = useState({
    total_received: 0,
    accepted_count: 0,
    deduplicated_count: 0,
    dead_letter_count: 0,
    ts_fallback_count: 0,
    alarm_count: 0,
    last_ingest_at: null,
    uptime_seconds: 0,
  });
  const [deadLetters, setDeadLetters] = useState([]);
  const [alarms, setAlarms] = useState([]);
  const [otaStatuses, setOtaStatuses] = useState([]);
  const [otaRegistry, setOtaRegistry] = useState([]);

  // Modal OTA Upload
  const [showModal, setShowModal] = useState(false);
  const [selectedFile, setSelectedFile] = useState(null);
  const [firmwareVersionInput, setFirmwareVersionInput] = useState("");
  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatusMsg, setUploadStatusMsg] = useState("");

  async function fetchJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function refreshAll() {
    try {
      const healthRes = await fetchJson(`${API}/api/health`);
      setBackendOnline(true);
      setDbStatus(healthRes.db || "Connected");
    } catch {
      setBackendOnline(false);
      setDbStatus("Disconnected");
    }

    const devQuery = selectedDevice
      ? `&device_id=${encodeURIComponent(selectedDevice)}`
      : "";

    const results = await Promise.allSettled([
      fetchJson(`${API}/api/v1/devices`),
      fetchJson(
        `${API}/api/v1/telemetry/inference?include_synthetic=${includeSynthetic}${devQuery}&limit=150`
      ),
      fetchJson(`${API}/api/v1/health/ingestion`),
      fetchJson(`${API}/api/v1/dead-letter?limit=50`),
      fetchJson(`${API}/api/v1/alarms?limit=50`),
      fetchJson(`${API}/api/v1/ota/status`),
      fetchJson(`${API}/api/v1/ota/registry`),
    ]);

    if (results[0].status === "fulfilled") setDevices(results[0].value);
    if (results[1].status === "fulfilled") setInferences(results[1].value);
    if (results[2].status === "fulfilled") setIngestionHealth(results[2].value);
    if (results[3].status === "fulfilled") setDeadLetters(results[3].value);
    if (results[4].status === "fulfilled") setAlarms(results[4].value);
    if (results[5].status === "fulfilled") setOtaStatuses(results[5].value);
    if (results[6].status === "fulfilled") setOtaRegistry(results[6].value);
  }

  useEffect(() => {
    refreshAll();
    const timer = setInterval(refreshAll, 10000);
    return () => clearInterval(timer);
  }, [includeSynthetic, selectedDevice]);

  useEffect(() => {
    let ws;
    try {
      ws = new WebSocket(WS_URL);
      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.event === "inference" && msg.data) {
            if (!includeSynthetic && msg.data.synthetic) return;
            if (selectedDevice && msg.data.device_id !== selectedDevice) return;
            setInferences((prev) => [msg.data, ...prev].slice(0, 150));
            if (msg.device) {
              setDevices((prev) => {
                const others = prev.filter(
                  (d) => d.device_id !== msg.device.device_id
                );
                return [msg.device, ...others];
              });
            }
            if (Array.isArray(msg.alarms) && msg.alarms.length > 0) {
              setAlarms((prev) => [...msg.alarms, ...prev].slice(0, 50));
            }
          } else if (msg.event === "dead_letter" && msg.data) {
            setDeadLetters((prev) => [msg.data, ...prev].slice(0, 50));
          } else if (msg.event === "ota_status" && msg.data) {
            setOtaStatuses((prev) => {
              const others = prev.filter(
                (o) => o.device_id !== msg.data.device_id
              );
              return [msg.data, ...others];
            });
          }
        } catch {
          // Abaikan pesan non-JSON
        }
      };
    } catch {
      // Abaikan jika WS gagal inisialisasi
    }
    return () => {
      if (ws) ws.close();
    };
  }, [includeSynthetic, selectedDevice]);

  async function handleFirmwareUpload(e) {
    e.preventDefault();
    if (!selectedFile) {
      setUploadStatusMsg("Pilih file .bin terlebih dahulu.");
      return;
    }
    if (!selectedFile.name.endsWith(".bin")) {
      setUploadStatusMsg("File harus berekstensi .bin.");
      return;
    }

    setIsUploading(true);
    setUploadStatusMsg("Mengunggah firmware ke Azure Storage...");
    const formData = new FormData();
    formData.append("firmware", selectedFile);
    if (firmwareVersionInput.trim()) {
      formData.append("version", firmwareVersionInput.trim());
    }

    try {
      const res = await fetch(`${API}/api/firmware`, {
        method: "POST",
        body: formData,
      });
      const result = await res.json().catch(() => ({}));
      if (res.ok) {
        setUploadStatusMsg(
          `Firmware ${result.file_name} berhasil diunggah (SHA256 tercatat).`
        );
        refreshAll();
        setTimeout(() => {
          setShowModal(false);
          setSelectedFile(null);
          setFirmwareVersionInput("");
          setUploadStatusMsg("");
        }, 1800);
      } else {
        setUploadStatusMsg(`Gagal: ${result.message || res.statusText}`);
      }
    } catch (err) {
      setUploadStatusMsg(`Error jaringan: ${err.message}`);
    } finally {
      setIsUploading(false);
    }
  }

  // D1: Hitung 3 status perangkat resmi (online / shutdown / will)
  const deviceCounts = useMemo(() => {
    const counts = { online: 0, shutdown: 0, will: 0 };
    devices.forEach((d) => {
      const s = (d.status || "").toLowerCase();
      if (s === "online") counts.online += 1;
      else if (s === "shutdown") counts.shutdown += 1;
      else if (s === "will") counts.will += 1;
    });
    return counts;
  }, [devices]);

  // D2: Ambil fw_version & slot_aktif terbaru dari perangkat atau telemetri
  const activeDeviceInfo = useMemo(() => {
    if (selectedDevice) {
      const found = devices.find((d) => d.device_id === selectedDevice);
      if (found) return found;
    }
    if (devices.length > 0) return devices[0];
    if (inferences.length > 0) {
      return {
        device_id: inferences[0].device_id,
        fw_version: inferences[0].fw_version,
        slot_aktif: inferences[0].slot_aktif,
        status: "online",
      };
    }
    return {
      device_id: "-",
      fw_version: "-",
      slot_aktif: "-",
      status: "shutdown",
    };
  }, [devices, inferences, selectedDevice]);

  // D3: Deret waktu probabilitas 6 gas & sebaran klasifikasi 6 gas
  const timeSeriesData = useMemo(() => {
    return inferences
      .slice()
      .reverse()
      .map((rec, idx) => {
        const skor = rec.payload?.skor || [0, 0, 0, 0, 0, 0];
        return {
          idx: idx + 1,
          waktu: new Date(rec.ts_effective).toLocaleTimeString("id-ID"),
          etanol: Number(((skor[0] || 0) * 100).toFixed(1)),
          etilena: Number(((skor[1] || 0) * 100).toFixed(1)),
          amonia: Number(((skor[2] || 0) * 100).toFixed(1)),
          asetaldehida: Number(((skor[3] || 0) * 100).toFixed(1)),
          aseton: Number(((skor[4] || 0) * 100).toFixed(1)),
          toluena: Number(((skor[5] || 0) * 100).toFixed(1)),
        };
      });
  }, [inferences]);

  const gasDistributionData = useMemo(() => {
    const map = {};
    GAS_LABELS_D2.forEach((g) => (map[g] = 0));
    inferences.forEach((rec) => {
      if (map[rec.label] !== undefined) map[rec.label] += 1;
    });
    return GAS_LABELS_D2.map((gas) => ({
      gas,
      jumlah: map[gas],
    }));
  }, [inferences]);

  // D4: Progres 10 state OTA aktif
  const activeOta = useMemo(() => {
    if (selectedDevice) {
      const found = otaStatuses.find((o) => o.device_id === selectedDevice);
      if (found) return found;
    }
    return otaStatuses[0] || null;
  }, [otaStatuses, selectedDevice]);

  return (
    <main>
      <header className="header-container">
        <div>
          <h1>E-Nose Kelas 5C — P2 / Dataset D2</h1>
          <p>
            Klasifikasi 6 Gas (Etanol, Etilena, Amonia, Asetaldehida, Aseton,
            Toluena) &bull; Skema v1.0
          </p>
        </div>

        <div className="header-badges">
          <button className="btn btn-teal" onClick={() => setShowModal(true)}>
            Upload Firmware OTA (.bin)
          </button>

          {/* D2: fw_version & slot_aktif */}
          <div className="status-badge teal">
            FW: {activeDeviceInfo.fw_version} | Slot: {activeDeviceInfo.slot_aktif}
          </div>

          <div className="status-badge">
            <span
              className={`status-dot ${backendOnline ? "online" : "will"}`}
            ></span>
            API: {backendOnline ? "Online" : "Offline"}
          </div>

          <div className="status-badge">
            <span
              className={`status-dot ${
                dbStatus === "Connected" ? "online" : "will"
              }`}
            ></span>
            Cosmos DB: {dbStatus}
          </div>
        </div>
      </header>

      {/* Toolbar Filter */}
      <section className="toolbar">
        <select
          value={selectedDevice}
          onChange={(e) => setSelectedDevice(e.target.value)}
        >
          <option value="">Semua Perangkat ({devices.length})</option>
          {devices.map((d) => (
            <option key={d.device_id} value={d.device_id}>
              {d.device_id} ({d.status})
            </option>
          ))}
        </select>

        <label className="toggle-label">
          <input
            type="checkbox"
            checked={includeSynthetic}
            onChange={(e) => setIncludeSynthetic(e.target.checked)}
          />
          Sertakan Data Sintetis (include_synthetic)
        </label>

        <button className="btn btn-slate" onClick={refreshAll}>
          Muat Ulang Data
        </button>
      </section>

      {/* D1 & D5: Ringkasan Status Perangkat (3 Status) & Penghitung Kesehatan Penerimaan */}
      <section className="cards">
        <div className="card emerald">
          <div className="card-header">
            <small>D1: Perangkat Online</small>
            <span className="pill pill-online">online</span>
          </div>
          <strong>{deviceCounts.online}</strong>
          <div className="subtext">Aktif mengirim telemetri</div>
        </div>

        <div className="card amber">
          <div className="card-header">
            <small>D1: Shutdown Terjadwal</small>
            <span className="pill pill-shutdown">shutdown</span>
          </div>
          <strong>{deviceCounts.shutdown}</strong>
          <div className="subtext">Berhenti normal</div>
        </div>

        <div className="card rose">
          <div className="card-header">
            <small>D1: LWT Will (Putus)</small>
            <span className="pill pill-will">will</span>
          </div>
          <strong>{deviceCounts.will}</strong>
          <div className="subtext">Koneksi terputus mendadak</div>
        </div>

        <div className="card">
          <div className="card-header">
            <small>D5: Total Diterima</small>
            <span className="pill pill-teal">ingest</span>
          </div>
          <strong>{ingestionHealth.total_received}</strong>
          <div className="subtext">
            Diterima: {ingestionHealth.accepted_count} | Dedup:{" "}
            {ingestionHealth.deduplicated_count}
          </div>
        </div>

        <div className="card amber">
          <div className="card-header">
            <small>D5: Fallback Waktu Server</small>
            <span className="pill pill-amber">ts_sync=false</span>
          </div>
          <strong>{ingestionHealth.ts_fallback_count}</strong>
          <div className="subtext">
            Uptime API: {ingestionHealth.uptime_seconds}s
          </div>
        </div>

        <div className="card rose">
          <div className="card-header">
            <small>D5: Dead Letter &amp; Alarm</small>
            <span className="pill pill-rose">alert</span>
          </div>
          <strong>
            {ingestionHealth.dead_letter_count} / {ingestionHealth.alarm_count}
          </strong>
          <div className="subtext">Ditolak (V1–V8) / Event Alarm</div>
        </div>
      </section>

      {/* D3: Deret Waktu & Sebaran 6 Gas D2 */}
      <section className="grid-2">
        <div className="panel">
          <h2>
            <span>D3: Deret Waktu Skor Inferensi 6 Gas (%)</span>
            <span className="pill pill-teal">{inferences.length} cuplikan</span>
          </h2>
          <ResponsiveContainer width="100%" height={290}>
            <LineChart data={timeSeriesData}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.15)" />
              <XAxis dataKey="waktu" stroke="#94a3b8" fontSize={11} />
              <YAxis domain={[0, 100]} stroke="#94a3b8" fontSize={11} />
              <Tooltip
                contentStyle={{
                  backgroundColor: "#0f172a",
                  border: "1px solid rgba(148,163,184,0.25)",
                  color: "#f1f5f9",
                }}
              />
              <Legend />
              {GAS_LABELS_D2.map((gas) => (
                <Line
                  key={gas}
                  type="monotone"
                  dataKey={gas}
                  stroke={GAS_COLORS[gas]}
                  strokeWidth={2}
                  dot={false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>

        <div className="panel">
          <h2>
            <span>D3: Sebaran Klasifikasi 6 Gas Dataset D2</span>
            <span className="pill pill-emerald">P2 Klasifikasi</span>
          </h2>
          <ResponsiveContainer width="100%" height={290}>
            <BarChart data={gasDistributionData}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(148,163,184,0.15)" />
              <XAxis dataKey="gas" stroke="#94a3b8" fontSize={12} />
              <YAxis allowDecimals={false} stroke="#94a3b8" fontSize={11} />
              <Tooltip
                contentStyle={{
                  backgroundColor: "#0f172a",
                  border: "1px solid rgba(148,163,184,0.25)",
                  color: "#f1f5f9",
                }}
              />
              <Bar dataKey="jumlah" radius={[6, 6, 0, 0]}>
                {gasDistributionData.map((entry) => (
                  <Cell key={entry.gas} fill={GAS_COLORS[entry.gas]} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      </section>

      {/* D4: Progres 10 State OTA Resmi */}
      <section className="panel">
        <h2>
          <span>D4: Progres 10 State OTA Resmi</span>
          <span className="pill pill-teal">
            {activeOta
              ? `${activeOta.device_id} — ${activeOta.state} (${activeOta.progress_pct}%)`
              : "Belum ada aktivitas OTA"}
          </span>
        </h2>

        <div className="ota-stepper">
          {OTA_OFFICIAL_STATES.map((st, idx) => {
            const currentIdx = activeOta
              ? OTA_OFFICIAL_STATES.indexOf(activeOta.state)
              : -1;
            let cls = "ota-step";
            if (activeOta && activeOta.state === st) {
              cls +=
                st === "FAILED" || st === "ROLLBACK"
                  ? " error"
                  : st === "COMMITTED"
                  ? " done"
                  : " active";
            } else if (currentIdx > idx && currentIdx <= 7) {
              cls += " done";
            }
            return (
              <div key={st} className={cls}>
                {idx + 1}. {st}
              </div>
            );
          })}
        </div>

        {otaRegistry.length > 0 && (
          <div style={{ marginTop: "12px", overflowX: "auto" }}>
            <table>
              <thead>
                <tr>
                  <th>Versi</th>
                  <th>File Firmware</th>
                  <th>SHA-256</th>
                  <th>Ukuran</th>
                  <th>Diunggah</th>
                </tr>
              </thead>
              <tbody>
                {otaRegistry.map((reg) => (
                  <tr key={reg.id}>
                    <td>{reg.version}</td>
                    <td>{reg.file_name}</td>
                    <td style={{ fontFamily: "monospace" }}>
                      {reg.sha256.slice(0, 16)}...
                    </td>
                    <td>{(reg.size_bytes / 1024).toFixed(1)} KB</td>
                    <td>{new Date(reg.uploaded_at).toLocaleString("id-ID")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* D1 & D2: Tabel Inventaris Perangkat */}
      <section className="panel">
        <h2>
          <span>D1 &amp; D2: Status Perangkat, Firmware &amp; Slot Aktif</span>
          <span className="pill pill-teal">{devices.length} perangkat</span>
        </h2>
        <table>
          <thead>
            <tr>
              <th>Device ID</th>
              <th>Status</th>
              <th>fw_version</th>
              <th>slot_aktif</th>
              <th>Mode</th>
              <th>Label Terakhir</th>
              <th>ts_sync</th>
              <th>Last Seen</th>
            </tr>
          </thead>
          <tbody>
            {devices.length === 0 ? (
              <tr>
                <td colSpan="8" style={{ color: "#94a3b8" }}>
                  Belum ada perangkat terdaftar.
                </td>
              </tr>
            ) : (
              devices.map((d) => (
                <tr key={d.device_id}>
                  <td>{d.device_id}</td>
                  <td>
                    <span className={`pill pill-${d.status}`}>{d.status}</span>
                  </td>
                  <td>{d.fw_version}</td>
                  <td>{d.slot_aktif}</td>
                  <td>{d.last_mode}</td>
                  <td>
                    {d.last_label || "-"}{" "}
                    {d.last_confidence != null
                      ? `(${(d.last_confidence * 100).toFixed(1)}%)`
                      : ""}
                  </td>
                  <td>{d.ts_sync ? "Ya" : "Fallback Server"}</td>
                  <td>{new Date(d.last_seen).toLocaleString("id-ID")}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      {/* D6: Daftar Alarm & Dead Letter */}
      <section className="grid-2">
        <div className="panel">
          <h2>
            <span>D6: Daftar Alarm Terbaru</span>
            <span className="pill pill-amber">{alarms.length} event</span>
          </h2>
          <table>
            <thead>
              <tr>
                <th>Waktu</th>
                <th>Device</th>
                <th>Severity</th>
                <th>Kode</th>
                <th>Pesan</th>
              </tr>
            </thead>
            <tbody>
              {alarms.length === 0 ? (
                <tr>
                  <td colSpan="5" style={{ color: "#94a3b8" }}>
                    Tidak ada alarm aktif.
                  </td>
                </tr>
              ) : (
                alarms.map((a) => (
                  <tr key={a.id}>
                    <td>{new Date(a.ts).toLocaleTimeString("id-ID")}</td>
                    <td>{a.device_id}</td>
                    <td>
                      <span
                        className={`pill ${
                          a.severity === "critical"
                            ? "pill-rose"
                            : a.severity === "warning"
                            ? "pill-amber"
                            : "pill-teal"
                        }`}
                      >
                        {a.severity}
                      </span>
                    </td>
                    <td>{a.code}</td>
                    <td>{a.message}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <div className="panel">
          <h2>
            <span>D6: Dead Letter Queue (Validasi V1–V8)</span>
            <span className="pill pill-rose">{deadLetters.length} ditolak</span>
          </h2>
          <table>
            <thead>
              <tr>
                <th>Waktu</th>
                <th>Device</th>
                <th>Aturan</th>
                <th>Alasan</th>
                <th>Bytes</th>
              </tr>
            </thead>
            <tbody>
              {deadLetters.length === 0 ? (
                <tr>
                  <td colSpan="5" style={{ color: "#94a3b8" }}>
                    Belum ada muatan gagal validasi.
                  </td>
                </tr>
              ) : (
                deadLetters.map((dl) => (
                  <tr key={dl.id}>
                    <td>
                      {new Date(dl.received_at).toLocaleTimeString("id-ID")}
                    </td>
                    <td>{dl.device_id}</td>
                    <td>
                      <span className="pill pill-rose">{dl.rule_code}</span>
                    </td>
                    <td>{dl.reason}</td>
                    <td>{dl.raw_size_bytes}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Tabel Riwayat Telemetri Inferensi P2/D2 */}
      <section className="panel">
        <h2>
          <span>Riwayat Telemetri Inferensi P2 / Dataset D2</span>
          <span className="pill pill-teal">{inferences.length} baris</span>
        </h2>
        <table>
          <thead>
            <tr>
              <th>Waktu Efektif</th>
              <th>Device ID</th>
              <th>msg_id</th>
              <th>Mode</th>
              <th>Label (idx)</th>
              <th>Confidence</th>
              <th>Latensi (us)</th>
              <th>FW / Slot</th>
              <th>Synthetic</th>
            </tr>
          </thead>
          <tbody>
            {inferences.length === 0 ? (
              <tr>
                <td colSpan="9" style={{ color: "#94a3b8" }}>
                  Belum ada data inferensi P2/D2.
                </td>
              </tr>
            ) : (
              inferences.slice(0, 50).map((rec) => (
                <tr key={rec.id}>
                  <td>{new Date(rec.ts_effective).toLocaleString("id-ID")}</td>
                  <td>{rec.device_id}</td>
                  <td>{rec.msg_id}</td>
                  <td>{rec.mode}</td>
                  <td>
                    <strong style={{ color: GAS_COLORS[rec.label] || "#fff" }}>
                      {rec.label}
                    </strong>{" "}
                    ({rec.label_idx})
                  </td>
                  <td>{(rec.confidence_max * 100).toFixed(1)}%</td>
                  <td>{rec.payload?.latensi_inferensi_us ?? "-"}</td>
                  <td>
                    {rec.fw_version} / {rec.slot_aktif}
                  </td>
                  <td>{rec.synthetic ? "Ya" : "Tidak"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </section>

      {/* Modal Upload Firmware OTA */}
      {showModal && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3 style={{ marginTop: 0 }}>Upload Firmware OTA (.bin)</h3>
            <p style={{ fontSize: "13px", color: "#94a3b8" }}>
              Unggah binary firmware ESP32-S3 ke Azure Blob &amp; catat SHA-256
              ke OTA Registry.
            </p>

            <form onSubmit={handleFirmwareUpload}>
              <input
                type="text"
                placeholder="Versi firmware (mis. v2.1.0)"
                value={firmwareVersionInput}
                onChange={(e) => setFirmwareVersionInput(e.target.value)}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  marginBottom: "10px",
                  borderRadius: "8px",
                  border: "1px solid rgba(148,163,184,0.25)",
                  background: "#0f172a",
                  color: "#f1f5f9",
                }}
              />
              <input
                type="file"
                accept=".bin"
                onChange={(e) => setSelectedFile(e.target.files[0])}
                style={{ marginBottom: "14px", width: "100%" }}
              />

              {uploadStatusMsg && (
                <p style={{ fontSize: "12px", color: "#2dd4bf" }}>
                  {uploadStatusMsg}
                </p>
              )}

              <div
                style={{
                  display: "flex",
                  justifyContent: "flex-end",
                  gap: "10px",
                  marginTop: "16px",
                }}
              >
                <button
                  type="button"
                  className="btn btn-slate"
                  disabled={isUploading}
                  onClick={() => {
                    setShowModal(false);
                    setUploadStatusMsg("");
                  }}
                >
                  Batal
                </button>
                <button
                  type="submit"
                  className="btn btn-teal"
                  disabled={isUploading}
                >
                  {isUploading ? "Mengunggah..." : "Unggah Firmware"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
