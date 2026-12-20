import React, { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import jsPDF from "jspdf";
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
  etanol: "#0d9488",
  etilena: "#059669",
  amonia: "#d97706",
  asetaldehida: "#4f46e5",
  aseton: "#7c3aed",
  toluena: "#e11d48",
};

const OTA_OFFICIAL_STATES = [
  "IDLE",
  "OFFERED",
  "DOWNLOADING",
  "VERIFYING",
  "READY_TO_BOOT",
  "REBOOTING",
  "SELF_TEST",
  "CONFIRMED",
  "ROLLED_BACK",
  "FAILED",
];

const TABS = [
  { id: "ringkasan", label: "Ringkasan" },
  { id: "platform5c", label: "Platform 5C" },
  { id: "riwayat", label: "Riwayat Pembacaan" },
  { id: "ota", label: "Firmware OTA" },
  { id: "alur", label: "Alur Sistem" },
];

function App() {
  const [activeTab, setActiveTab] = useState("ringkasan");

  // Status Koneksi Nyata (tanpa hardcode)
  const [apiOnline, setApiOnline] = useState(false);
  const [cosmosConnected, setCosmosConnected] = useState(false);
  const [cosmosError, setCosmosError] = useState("");
  const [cosmosDocCount, setCosmosDocCount] = useState(null);

  // Filter Global Header
  const [modeFilter, setModeFilter] = useState("all");
  const [selectedDevice, setSelectedDevice] = useState("");
  const [includeSynthetic, setIncludeSynthetic] = useState(true);

  // Data dari Backend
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

  // Pagination Riwayat
  const [currentPage, setCurrentPage] = useState(1);
  const ITEMS_PER_PAGE = 25;

  // Form Kampanye OTA
  const [otaTenant, setOtaTenant] = useState("kel14");
  const [otaDeviceId, setOtaDeviceId] = useState("esp32s3-device-01");
  const [otaVersion, setOtaVersion] = useState("v1.1.0");
  const [otaVersionCode, setOtaVersionCode] = useState("10100");
  const [otaChunkBytes, setOtaChunkBytes] = useState("1024");
  const [otaTimeoutMs, setOtaTimeoutMs] = useState("300000");
  const [selectedFile, setSelectedFile] = useState(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadStatusMsg, setUploadStatusMsg] = useState("");

  async function fetchJson(url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function refreshAll() {
    try {
      const h = await fetchJson(`${API}/api/v1/health`);
      setApiOnline(true);
      setCosmosConnected(Boolean(h.cosmos_connected));
      setCosmosError(h.error || "");
      setCosmosDocCount(h.document_count ?? null);
    } catch (err) {
      setApiOnline(false);
      setCosmosConnected(false);
      setCosmosError(`Backend API tidak terjangkau (${err.message})`);
    }

    const devQuery = selectedDevice
      ? `&device_id=${encodeURIComponent(selectedDevice)}`
      : "";

    const results = await Promise.allSettled([
      fetchJson(`${API}/api/v1/devices`),
      fetchJson(
        `${API}/api/v1/telemetry/inference?include_synthetic=${includeSynthetic}${devQuery}&limit=250`
      ),
      fetchJson(`${API}/api/v1/health/ingestion`),
      fetchJson(`${API}/api/v1/dead-letter?limit=100`),
      fetchJson(`${API}/api/v1/alarms?limit=100`),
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
            setInferences((prev) => [msg.data, ...prev].slice(0, 250));
            if (msg.device) {
              setDevices((prev) => {
                const others = prev.filter(
                  (d) => d.device_id !== msg.device.device_id
                );
                return [msg.device, ...others];
              });
            }
          } else if (msg.event === "dead_letter" && msg.data) {
            setDeadLetters((prev) => [msg.data, ...prev].slice(0, 100));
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
      // Abaikan jika WS tidak aktif
    }
    return () => {
      if (ws) ws.close();
    };
  }, [includeSynthetic, selectedDevice]);

  const filteredInferences = useMemo(() => {
    return inferences.filter((rec) => {
      if (modeFilter !== "all" && rec.mode !== modeFilter) return false;
      return true;
    });
  }, [inferences, modeFilter]);

  const latestRec = filteredInferences[0] || null;
  const activeDev = useMemo(() => {
    if (selectedDevice) {
      const f = devices.find((d) => d.device_id === selectedDevice);
      if (f) return f;
    }
    return devices[0] || null;
  }, [devices, selectedDevice]);

  const timeSeriesData = useMemo(() => {
    return [...filteredInferences]
      .reverse()
      .map((rec, i) => {
        const skor = rec.skor || rec.payload?.skor || [0, 0, 0, 0, 0, 0];
        return {
          idx: i + 1,
          waktu: new Date(rec.ts_effective).toLocaleTimeString("id-ID"),
          etanol: Number(((skor[0] || 0) * 100).toFixed(1)),
          etilena: Number(((skor[1] || 0) * 100).toFixed(1)),
          amonia: Number(((skor[2] || 0) * 100).toFixed(1)),
          asetaldehida: Number(((skor[3] || 0) * 100).toFixed(1)),
          aseton: Number(((skor[4] || 0) * 100).toFixed(1)),
          toluena: Number(((skor[5] || 0) * 100).toFixed(1)),
        };
      });
  }, [filteredInferences]);

  const avgScores = useMemo(() => {
    if (filteredInferences.length === 0) return [0, 0, 0, 0, 0, 0];
    const sums = [0, 0, 0, 0, 0, 0];
    filteredInferences.forEach((rec) => {
      const s = rec.skor || rec.payload?.skor || [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < 6; i++) sums[i] += Number(s[i] || 0);
    });
    return sums.map((v) => v / filteredInferences.length);
  }, [filteredInferences]);

  const totalPages = Math.max(
    1,
    Math.ceil(filteredInferences.length / ITEMS_PER_PAGE)
  );
  const pagedInferences = filteredInferences.slice(
    (currentPage - 1) * ITEMS_PER_PAGE,
    currentPage * ITEMS_PER_PAGE
  );

  function exportCSV() {
    const headers = [
      "Waktu",
      "Device ID",
      "Msg ID",
      "Mode",
      "Synthetic",
      "FW Version",
      "Slot",
      "Label",
      "Label Idx",
      "Confidence (%)",
      "Latensi (us)",
      "Sumber Cuplikan",
    ];
    const rows = filteredInferences.map((r) => [
      new Date(r.ts_effective).toISOString(),
      r.device_id,
      r.msg_id,
      r.mode,
      r.synthetic ? "true" : "false",
      r.fw_version,
      r.slot_aktif,
      r.label,
      r.label_idx,
      (r.confidence_max * 100).toFixed(2),
      r.latensi_inferensi_us ?? r.payload?.latensi_inferensi_us ?? 0,
      r.sumber_cuplikan ?? r.payload?.sumber_cuplikan ?? "",
    ]);
    const csvContent = [headers, ...rows]
      .map((row) =>
        row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(",")
      )
      .join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `enose-5c-d2-telemetri.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  function exportPDF() {
    const pdf = new jsPDF();
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(14);
    pdf.text("LAPORAN TELEMETRI E-NOSE KELAS 5C (P2 / DATASET D2)", 14, 16);
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9.5);
    pdf.text(
      `Tanggal Cetak: ${new Date().toLocaleString("id-ID")} | Mode: ${modeFilter} | Synthetic: ${includeSynthetic}`,
      14,
      23
    );
    pdf.text(
      `Total Data: ${filteredInferences.length} | Cosmos DB: ${cosmosConnected ? "Connected" : "Disconnected"
      }`,
      14,
      29
    );

    let y = 38;
    pdf.setFont("helvetica", "bold");
    pdf.text("Waktu", 14, y);
    pdf.text("Device", 54, y);
    pdf.text("Label", 94, y);
    pdf.text("Conf", 124, y);
    pdf.text("Mode", 146, y);
    pdf.text("Latensi", 168, y);
    y += 6;
    pdf.setFont("helvetica", "normal");

    filteredInferences.slice(0, 40).forEach((r) => {
      if (y > 280) {
        pdf.addPage();
        y = 18;
      }
      pdf.text(new Date(r.ts_effective).toLocaleTimeString("id-ID"), 14, y);
      pdf.text(String(r.device_id).slice(0, 18), 54, y);
      pdf.text(String(r.label), 94, y);
      pdf.text(`${(r.confidence_max * 100).toFixed(1)}%`, 124, y);
      pdf.text(`${r.mode}${r.synthetic ? " (syn)" : ""}`, 146, y);
      pdf.text(`${r.latensi_inferensi_us ?? 0} us`, 168, y);
      y += 5.5;
    });

    pdf.save("enose-5c-d2-laporan.pdf");
  }

  async function handleOtaSubmit(e) {
    e.preventDefault();
    if (!selectedFile) {
      setUploadStatusMsg("Pilih file firmware .bin terlebih dahulu.");
      return;
    }
    setIsUploading(true);
    setUploadStatusMsg("Mengunggah firmware ke Azure Blob & mendaftarkan kampanye...");
    const formData = new FormData();
    formData.append("firmware", selectedFile);
    formData.append("tenant", otaTenant);
    formData.append("device_id", otaDeviceId);
    formData.append("version", otaVersion);
    formData.append("version_code", otaVersionCode);
    formData.append("chunk_bytes", otaChunkBytes);
    formData.append("timeout_ms", otaTimeoutMs);

    try {
      const res = await fetch(`${API}/api/firmware`, {
        method: "POST",
        body: formData,
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        setUploadStatusMsg(
          `Berhasil: ${json.file_name} diunggah (SHA256: ${String(
            json.sha256 || ""
          ).slice(0, 16)}...)`
        );
        setSelectedFile(null);
        refreshAll();
      } else {
        setUploadStatusMsg(`Gagal: ${json.message || res.statusText}`);
      }
    } catch (err) {
      setUploadStatusMsg(`Error jaringan: ${err.message}`);
    } finally {
      setIsUploading(false);
    }
  }

  const latestScores = latestRec?.skor || latestRec?.payload?.skor || [0, 0, 0, 0, 0, 0];

  return (
    <div className="app-shell">
      {/* Sidebar Kiri 5 Tab */}
      <aside className="sidebar">
        <div className="sidebar-brand">
          <h2>E-Nose 5C Monitor</h2>
          <span>Tugas P2 &bull; Dataset D2 (6 Gas)</span>
        </div>

        <nav className="sidebar-nav">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              className={`nav-item ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          <div>Status Layanan</div>
          <div className="conn-row">
            <span className={`dot ${apiOnline ? "ok" : "err"}`}></span>
            <span>Backend API: {apiOnline ? "Online" : "Offline"}</span>
          </div>
          <div className="conn-row">
            <span className={`dot ${cosmosConnected ? "ok" : "err"}`}></span>
            <span>
              Cosmos DB: {cosmosConnected ? "Connected" : "Disconnected"}
            </span>
          </div>
          {cosmosDocCount !== null && (
            <div style={{ marginTop: "6px", fontSize: "11px" }}>
              Dokumen TelemetryData: {cosmosDocCount}
            </div>
          )}
        </div>
      </aside>

      {/* Konten Utama */}
      <div className="main-content">
        {/* Header Global */}
        <header className="top-header">
          <div>
            <h1>Dashboard E-Nose IoT — Klasifikasi 6 Gas (D2)</h1>
            <p>
              Skema Muatan v1.0 &bull; TelemetryData &amp; DeadLetterData Azure
              Cosmos DB
            </p>
          </div>

          <div className="header-controls">
            <select
              value={modeFilter}
              onChange={(e) => {
                setModeFilter(e.target.value);
                setCurrentPage(1);
              }}
            >
              <option value="all">Semua Mode</option>
              <option value="live">Mode: live</option>
              <option value="replay">Mode: replay</option>
            </select>

            <select
              value={selectedDevice}
              onChange={(e) => {
                setSelectedDevice(e.target.value);
                setCurrentPage(1);
              }}
            >
              <option value="">Semua Perangkat ({devices.length})</option>
              {devices.map((d) => (
                <option key={d.device_id} value={d.device_id}>
                  {d.device_id} ({d.status})
                </option>
              ))}
            </select>

            <label className="checkbox-pill">
              <input
                type="checkbox"
                checked={includeSynthetic}
                onChange={(e) => {
                  setIncludeSynthetic(e.target.checked);
                  setCurrentPage(1);
                }}
              />
              Sertakan Data Sintetis
            </label>

            <button className="btn btn-teal" onClick={exportCSV}>
              Ekspor CSV
            </button>
            <button className="btn btn-indigo" onClick={exportPDF}>
              Cetak / Ekspor PDF
            </button>
          </div>
        </header>

        {/* Banner Peringatan Nyata jika Cosmos DB gagal */}
        {!cosmosConnected && (
          <div className="alert-banner">
            <div>
              <strong>Azure Cosmos DB belum terjangkau.</strong>{" "}
              {cosmosError || "Periksa koneksi backend atau kredensial Cosmos DB."}
            </div>
            <button className="btn btn-outline" onClick={refreshAll}>
              Coba Lagi
            </button>
          </div>
        )}

        {/* TAB 1: RINGKASAN */}
        {activeTab === "ringkasan" && (
          <>
            <section className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">Firmware &amp; Slot Aktif (D2)</div>
                <div className="kpi-value">
                  {activeDev?.fw_version || latestRec?.fw_version || "-"}
                </div>
                <div className="kpi-sub">
                  Slot: {activeDev?.slot_aktif || latestRec?.slot_aktif || "-"} |{" "}
                  Perangkat: {activeDev?.device_id || "-"}
                </div>
              </div>

              <div className="kpi-card teal">
                <div className="kpi-label">Prediksi Terbaru (6 Gas D2)</div>
                <div
                  className="kpi-value"
                  style={{ textTransform: "capitalize" }}
                >
                  {latestRec ? latestRec.label : "-"}
                </div>
                <div className="kpi-sub">
                  {latestRec ? (
                    <>
                      Mode: {latestRec.mode}{" "}
                      {latestRec.synthetic && (
                        <span className="badge badge-synthetic">synthetic</span>
                      )}
                    </>
                  ) : (
                    "Belum ada data inferensi"
                  )}
                </div>
              </div>

              <div className="kpi-card emerald">
                <div className="kpi-label">Confidence (Skor Maks)</div>
                <div className="kpi-value">
                  {latestRec
                    ? `${(latestRec.confidence_max * 100).toFixed(1)}%`
                    : "-"}
                </div>
                <div className="kpi-sub">
                  Latensi:{" "}
                  {latestRec
                    ? `${latestRec.latensi_inferensi_us} µs`
                    : "-"}
                </div>
              </div>

              <div className="kpi-card amber">
                <div className="kpi-label">Total Pesan Tampil</div>
                <div className="kpi-value">{filteredInferences.length}</div>
                <div className="kpi-sub">
                  Filter sintetis: {includeSynthetic ? "Aktif" : "Disembunyikan"}
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-header">
                <h3>Deret Waktu Skor 6 Gas Dataset D2 (%)</h3>
                <span className="badge badge-indigo">
                  {timeSeriesData.length} cuplikan terbaru
                </span>
              </div>
              <ResponsiveContainer width="100%" height={340}>
                <LineChart data={timeSeriesData}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis dataKey="waktu" stroke="#64748b" fontSize={11} />
                  <YAxis domain={[0, 100]} stroke="#64748b" fontSize={11} />
                  <Tooltip />
                  <Legend />
                  {GAS_LABELS_D2.map((gas) => (
                    <Line
                      key={gas}
                      type="monotone"
                      dataKey={gas}
                      stroke={GAS_COLORS[gas]}
                      strokeWidth={2.2}
                      dot={false}
                      isAnimationActive={false}
                    />
                  ))}
                </LineChart>
              </ResponsiveContainer>
            </section>
            <section className="grid-2" style={{ marginTop: "16px" }}>
              {GAS_LABELS_D2.map((gas) => (
                <div className="panel" key={gas}>
                  <div className="panel-header">
                    <h3 style={{ textTransform: "capitalize" }}>
                      Deret Waktu: {gas} (%)
                    </h3>
                    <span
                      className="badge"
                      style={{
                        backgroundColor: `${GAS_COLORS[gas]}1a`,
                        color: GAS_COLORS[gas],
                      }}
                    >
                      {timeSeriesData.length} cuplikan
                    </span>
                  </div>
                  <ResponsiveContainer width="100%" height={200}>
                    <LineChart data={timeSeriesData}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                      <XAxis dataKey="waktu" stroke="#64748b" fontSize={10} />
                      <YAxis domain={[0, 100]} stroke="#64748b" fontSize={10} />
                      <Tooltip />
                      <Line
                        type="monotone"
                        dataKey={gas}
                        stroke={GAS_COLORS[gas]}
                        strokeWidth={2}
                        dot={false}
                        isAnimationActive={false}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              ))}
            </section>
          </>
        )}

        {/* TAB 2: PLATFORM 5C */}
        {activeTab === "platform5c" && (
          <>
            <section className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">Diterima (Total)</div>
                <div className="kpi-value">{ingestionHealth.total_received}</div>
                <div className="kpi-sub">
                  Uptime API: {ingestionHealth.uptime_seconds} detik
                </div>
              </div>
              <div className="kpi-card emerald">
                <div className="kpi-label">Tersimpan Sah</div>
                <div className="kpi-value">{ingestionHealth.accepted_count}</div>
                <div className="kpi-sub">
                  Fallback waktu server: {ingestionHealth.ts_fallback_count}
                </div>
              </div>
              <div className="kpi-card rose">
                <div className="kpi-label">Ditolak / Surat Mati</div>
                <div className="kpi-value">
                  {ingestionHealth.dead_letter_count}
                </div>
                <div className="kpi-sub">
                  Tersimpan di DeadLetterData
                </div>
              </div>
              <div className="kpi-card amber">
                <div className="kpi-label">Duplikat Dibuang (QoS 1)</div>
                <div className="kpi-value">
                  {ingestionHealth.deduplicated_count}
                </div>
                <div className="kpi-sub">Dedup (device_id, msg_id)</div>
              </div>
            </section>

            <section className="grid-2">
              <div className="panel">
                <div className="panel-header">
                  <h3>Perangkat Terdaftar — 3 Keadaan (D1 &amp; D2)</h3>
                  <span className="badge badge-teal">
                    {devices.length} perangkat
                  </span>
                </div>
                <table>
                  <thead>
                    <tr>
                      <th>Device ID</th>
                      <th>Status</th>
                      <th>fw_version</th>
                      <th>slot_aktif</th>
                      <th>Last Seen</th>
                    </tr>
                  </thead>
                  <tbody>
                    {devices.length === 0 ? (
                      <tr>
                        <td colSpan="5" style={{ color: "#64748b" }}>
                          Belum ada perangkat terdaftar.
                        </td>
                      </tr>
                    ) : (
                      devices.map((d) => (
                        <tr key={d.device_id}>
                          <td>{d.device_id}</td>
                          <td>
                            <span className={`badge badge-${d.status}`}>
                              {d.status}
                            </span>
                          </td>
                          <td>{d.fw_version}</td>
                          <td>{d.slot_aktif}</td>
                          <td>
                            {new Date(d.last_seen).toLocaleString("id-ID")}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>

              <div className="panel">
                <div className="panel-header">
                  <h3>Visualisasi Inferensi 6 Gas Terbaru (D2)</h3>
                  {latestRec ? (
                    <span className="badge badge-indigo">
                      {latestRec.latensi_inferensi_us} µs &bull;{" "}
                      {latestRec.sumber_cuplikan || "sumber: null"}
                    </span>
                  ) : (
                    <span className="badge badge-amber">Menunggu data</span>
                  )}
                </div>

                <div className="gas-bars">
                  {GAS_LABELS_D2.map((gas, idx) => {
                    const pct = Number(((latestScores[idx] || 0) * 100).toFixed(1));
                    return (
                      <div className="gas-bar-row" key={gas}>
                        <strong style={{ textTransform: "capitalize" }}>
                          {gas}
                        </strong>
                        <div className="gas-bar-track">
                          <div
                            className="gas-bar-fill"
                            style={{
                              width: `${Math.min(100, pct)}%`,
                              backgroundColor: GAS_COLORS[gas],
                            }}
                          ></div>
                        </div>
                        <span style={{ textAlign: "right", fontWeight: 600 }}>
                          {pct}%
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
            <section className="panel" style={{ marginTop: "16px" }}>
              <div className="panel-header">
                <h3>Rata-rata Skor Probabilitas 6 Gas (Seluruh Data Tampil)</h3>
                <span className="badge badge-teal">
                  {filteredInferences.length} sampel
                </span>
              </div>

              <div className="gas-bars">
                {GAS_LABELS_D2.map((gas, idx) => {
                  const pct = Number(((avgScores[idx] || 0) * 100).toFixed(1));
                  return (
                    <div className="gas-bar-row" key={gas}>
                      <strong style={{ textTransform: "capitalize" }}>
                        {gas}
                      </strong>
                      <div className="gas-bar-track">
                        <div
                          className="gas-bar-fill"
                          style={{
                            width: `${Math.min(100, pct)}%`,
                            backgroundColor: GAS_COLORS[gas],
                          }}
                        ></div>
                      </div>
                      <span style={{ textAlign: "right", fontWeight: 600 }}>
                        {pct}%
                      </span>
                    </div>
                  );
                })}
              </div>
            </section>
          </>
        )}

        {/* TAB 3: RIWAYAT PEMBACAAN */}
        {activeTab === "riwayat" && (
          <>
            <section className="panel">
              <div className="panel-header">
                <h3>Log Telemetri Inferensi Lengkap (TelemetryData)</h3>
                <span className="badge badge-indigo">
                  {filteredInferences.length} rekaman
                </span>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Waktu</th>
                    <th>Device ID</th>
                    <th>msg_id</th>
                    <th>Label (Idx)</th>
                    <th>Confidence</th>
                    <th>Latensi (µs)</th>
                    <th>Sumber</th>
                    <th>Mode / Tag</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedInferences.length === 0 ? (
                    <tr>
                      <td colSpan="8" style={{ color: "#64748b" }}>
                        Tidak ada data telemetri untuk filter saat ini.
                      </td>
                    </tr>
                  ) : (
                    pagedInferences.map((r) => (
                      <tr key={r.id}>
                        <td>
                          {new Date(r.ts_effective).toLocaleString("id-ID")}
                        </td>
                        <td>{r.device_id}</td>
                        <td style={{ fontFamily: "monospace" }}>{r.msg_id}</td>
                        <td>
                          <strong
                            style={{
                              color: GAS_COLORS[r.label] || "#0f172a",
                              textTransform: "capitalize",
                            }}
                          >
                            {r.label}
                          </strong>{" "}
                          ({r.label_idx})
                        </td>
                        <td>{(r.confidence_max * 100).toFixed(1)}%</td>
                        <td>{r.latensi_inferensi_us}</td>
                        <td>{r.sumber_cuplikan || "-"}</td>
                        <td>
                          <span className="badge badge-teal">{r.mode}</span>{" "}
                          {r.synthetic && (
                            <span className="badge badge-synthetic">
                              synthetic
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>

              <div className="pagination">
                <button
                  className="btn btn-outline"
                  disabled={currentPage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                >
                  Sebelumnya
                </button>
                <span style={{ fontSize: "13px", fontWeight: 600 }}>
                  Halaman {currentPage} dari {totalPages}
                </span>
                <button
                  className="btn btn-outline"
                  disabled={currentPage >= totalPages}
                  onClick={() =>
                    setCurrentPage((p) => Math.min(totalPages, p + 1))
                  }
                >
                  Berikutnya
                </button>
              </div>
            </section>

            <section className="grid-2">
              <div className="panel">
                <div className="panel-header">
                  <h3>Riwayat Alarm (D6)</h3>
                  <span className="badge badge-amber">
                    {alarms.length} event
                  </span>
                </div>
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
                        <td colSpan="5" style={{ color: "#64748b" }}>
                          Tidak ada alarm tercatat.
                        </td>
                      </tr>
                    ) : (
                      alarms.map((a) => (
                        <tr key={a.id}>
                          <td>{new Date(a.ts).toLocaleString("id-ID")}</td>
                          <td>{a.device_id}</td>
                          <td>
                            <span
                              className={`badge ${a.severity === "critical"
                                ? "badge-rose"
                                : a.severity === "warning"
                                  ? "badge-amber"
                                  : "badge-teal"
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
                <div className="panel-header">
                  <h3>Surat Mati / DeadLetterData (D5)</h3>
                  <span className="badge badge-rose">
                    {deadLetters.length} ditolak
                  </span>
                </div>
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
                        <td colSpan="5" style={{ color: "#64748b" }}>
                          Belum ada rekaman di DeadLetterData.
                        </td>
                      </tr>
                    ) : (
                      deadLetters.map((dl) => (
                        <tr key={dl.id}>
                          <td>
                            {new Date(dl.received_at).toLocaleString(
                              "id-ID"
                            )}
                          </td>
                          <td>{dl.device_id}</td>
                          <td>
                            <span className="badge badge-rose">
                              {dl.rule_code}
                            </span>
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
          </>
        )}

        {/* TAB 4: FIRMWARE OTA */}
        {activeTab === "ota" && (
          <>
            <section className="panel">
              <div className="panel-header">
                <h3>Unggah Firmware &amp; Kampanye OTA (.bin)</h3>
                <span className="badge badge-indigo">Azure Blob + Registry</span>
              </div>

              <form onSubmit={handleOtaSubmit}>
                <div className="ota-form-grid">
                  <div className="form-field">
                    <label>Tenant</label>
                    <input
                      className="form-input"
                      value={otaTenant}
                      onChange={(e) => setOtaTenant(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Device ID Target</label>
                    <input
                      className="form-input"
                      value={otaDeviceId}
                      onChange={(e) => setOtaDeviceId(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Versi Baru</label>
                    <input
                      className="form-input"
                      value={otaVersion}
                      onChange={(e) => setOtaVersion(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Version Code</label>
                    <input
                      className="form-input"
                      type="number"
                      value={otaVersionCode}
                      onChange={(e) => setOtaVersionCode(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Chunk Size (byte)</label>
                    <input
                      className="form-input"
                      type="number"
                      value={otaChunkBytes}
                      onChange={(e) => setOtaChunkBytes(e.target.value)}
                    />
                  </div>
                  <div className="form-field">
                    <label>Timeout (ms)</label>
                    <input
                      className="form-input"
                      type="number"
                      value={otaTimeoutMs}
                      onChange={(e) => setOtaTimeoutMs(e.target.value)}
                    />
                  </div>
                </div>

                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: "12px",
                  }}
                >
                  <input
                    type="file"
                    accept=".bin"
                    onChange={(e) => setSelectedFile(e.target.files[0])}
                  />
                  <button
                    type="submit"
                    className="btn btn-indigo"
                    disabled={isUploading}
                  >
                    {isUploading ? "Mengunggah..." : "Unggah & Trigger OTA"}
                  </button>
                  {uploadStatusMsg && (
                    <span style={{ fontSize: "13px", fontWeight: 600 }}>
                      {uploadStatusMsg}
                    </span>
                  )}
                </div>
              </form>
            </section>

            <section className="panel">
              <div className="panel-header">
                <h3>Kemajuan 10 State OTA per Perangkat (D4)</h3>
                <span className="badge badge-teal">
                  {OTA_OFFICIAL_STATES.length} state resmi
                </span>
              </div>

              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  gap: "6px",
                  marginBottom: "14px",
                }}
              >
                {OTA_OFFICIAL_STATES.map((st, idx) => (
                  <span key={st} className="badge badge-indigo">
                    {idx + 1}. {st}
                  </span>
                ))}
              </div>

              <table>
                <thead>
                  <tr>
                    <th>Device ID</th>
                    <th>State OTA</th>
                    <th>Progres</th>
                    <th>Target Versi</th>
                    <th>Versi Saat Ini</th>
                    <th>Slot Aktif</th>
                    <th>Diperbarui</th>
                  </tr>
                </thead>
                <tbody>
                  {otaStatuses.length === 0 ? (
                    <tr>
                      <td colSpan="7" style={{ color: "#64748b" }}>
                        Belum ada aktivitas OTA perangkat.
                      </td>
                    </tr>
                  ) : (
                    otaStatuses.map((o) => {
                      const progress =
                        o.chunk_total > 0
                          ? `${Math.round(((o.chunk_diterima || 0) / o.chunk_total) * 100)}% (${o.chunk_diterima || 0}/${o.chunk_total})`
                          : `${o.progress_pct ?? 0}%`;

                      return (
                        <tr key={o.id}>
                          <td>{o.device_id}</td>
                          <td>
                            <span
                              className={`badge ${o.state === "CONFIRMED" || o.state === "COMMITTED"
                                ? "badge-emerald"
                                : o.state === "FAILED" ||
                                  o.state === "ROLLED_BACK" ||
                                  o.state === "ROLLBACK"
                                  ? "badge-rose"
                                  : "badge-amber"
                                }`}
                            >
                              {o.state}
                            </span>
                          </td>
                          <td>{progress}</td>
                          <td>{o.fw_version_sasaran || o.target_version || "-"}</td>
                          <td>{o.fw_version_berjalan || o.current_version || "-"}</td>
                          <td>{o.slot_aktif || "-"}</td>
                          <td>
                            {new Date(o.updated_at).toLocaleString("id-ID")}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </section>

            <section className="panel">
              <div className="panel-header">
                <h3>Firmware Registry</h3>
                <span className="badge badge-indigo">
                  {otaRegistry.length} rilis
                </span>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Versi</th>
                    <th>File</th>
                    <th>Tenant / Device</th>
                    <th>SHA-256</th>
                    <th>Ukuran</th>
                    <th>Diunggah</th>
                  </tr>
                </thead>
                <tbody>
                  {otaRegistry.length === 0 ? (
                    <tr>
                      <td colSpan="6" style={{ color: "#64748b" }}>
                        Belum ada firmware terdaftar.
                      </td>
                    </tr>
                  ) : (
                    otaRegistry.map((reg) => (
                      <tr key={reg.id}>
                        <td>
                          {reg.version}{" "}
                          {reg.version_code ? `(v${reg.version_code})` : ""}
                        </td>
                        <td>{reg.file_name}</td>
                        <td>
                          {reg.tenant || "-"} / {reg.device_id || "-"}
                        </td>
                        <td style={{ fontFamily: "monospace" }}>
                          {reg.sha256.slice(0, 16)}...
                        </td>
                        <td>{(reg.size_bytes / 1024).toFixed(1)} KB</td>
                        <td>
                          {new Date(reg.uploaded_at).toLocaleString("id-ID")}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </section>
          </>
        )}

        {/* TAB 5: ALUR SISTEM */}
        {activeTab === "alur" && (
          <section className="panel">
            <div className="panel-header">
              <h3>Alur Arsitektur End-to-End (Kelas 5C — P2 / Dataset D2)</h3>
              <span className="badge badge-teal">Skema v1.0</span>
            </div>
            <div className="flow-grid">
              <div className="flow-step">
                <h4>1. Perangkat ESP32-S3 (Edge Impulse)</h4>
                <p>
                  Menjalankan inferensi klasifikasi 6 gas Dataset D2 (etanol,
                  etilena, amonia, asetaldehida, aseton, toluena) dengan
                  metadata <code>fw_version</code>, <code>slot_aktif</code>, dan{" "}
                  <code>ts_sync</code>.
                </p>
              </div>
              <div className="flow-step">
                <h4>2. Validasi V1–V8 &amp; QoS 1 Dedup</h4>
                <p>
                  Backend Rust memvalidasi ukuran &le; 4096 byte, skema v1.0,
                  sanitasi allowlist, fallback waktu server bila{" "}
                  <code>ts_sync=false</code>, dan deduplikasi{" "}
                  <code>(device_id, msg_id)</code>.
                </p>
              </div>
              <div className="flow-step">
                <h4>3. Azure Cosmos DB (2 Container)</h4>
                <p>
                  Data sah disimpan di <code>TelemetryData</code> (mendukung
                  format bersarang <code>data.*</code> &amp; flat), sedangkan
                  muatan gagal validasi masuk ke <code>DeadLetterData</code>.
                </p>
              </div>
              <div className="flow-step">
                <h4>4. Dashboard React &amp; OTA 10 State</h4>
                <p>
                  Menampilkan pemantauan real-time, ekspor CSV/PDF, alarm, serta
                  manajemen kampanye OTA 10 state resmi melalui Azure Blob
                  Storage.
                </p>
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<App />);
