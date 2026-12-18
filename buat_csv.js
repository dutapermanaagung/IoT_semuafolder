const fs = require("fs");
const path = require("path");
const { CosmosClient } = require("@azure/cosmos");

const endpoint = process.env.COSMOS_ENDPOINT;
const key = process.env.COSMOS_KEY;
const dbName = process.env.COSMOS_DB || "IoTDatabase";
const telemetryContainerName = process.env.COSMOS_TELEMETRY_CONTAINER || "TelemetryData";
const dlqContainerName = process.env.COSMOS_DLQ_CONTAINER || "DeadLetterData";

const outDir = path.join(process.cwd(), "hasil");
fs.mkdirSync(outDir, { recursive: true });

const csvEsc = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {}
}

function atomicWriteCsv(targetPath, headers, rows) {
  const tmpPath = `${targetPath}.tmp`;
  const lines = [
    headers.join(","),
    ...rows.map((r) => headers.map((h) => csvEsc(r[h])).join(","))
  ];
  const content = "\uFEFF" + lines.join("\n") + "\n";
  fs.writeFileSync(tmpPath, content, "utf8");

  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      lastErr = err;
      sleepSync(150);
    }
  }
  throw lastErr;
}

async function queryScalarCount(container, query) {
  const { resources } = await container.items
    .query({ query }, { enableCrossPartitionQuery: true })
    .fetchAll();
  return Number(resources?.[0] ?? 0);
}

async function queryOrdered(container, queryWithOrder, queryFallback, limit) {
  try {
    const { resources } = await container.items
      .query({ query: queryWithOrder }, { enableCrossPartitionQuery: true })
      .fetchAll();
    return resources || [];
  } catch {
    const { resources } = await container.items
      .query({ query: queryFallback }, { enableCrossPartitionQuery: true })
      .fetchAll();
    return (resources || [])
      .sort((a, b) => Number(b._ts || 0) - Number(a._ts || 0))
      .slice(0, limit);
  }
}

async function syncOnce(client) {
  const db = client.database(dbName);
  const telemetryContainer = db.container(telemetryContainerName);
  const dlqContainer = db.container(dlqContainerName);

  const dlqFilter = "(NOT IS_DEFINED(c.doc_type) OR c.doc_type = 'dead_letter')";
  const dlqQueryOrder = `
    SELECT TOP 20
      c.id, c._ts, c.doc_type, c.device_id, c.timestamp,
      c.topic_source, c.expected_schema_version, c.reason, c.detail
    FROM c
    WHERE ${dlqFilter}
    ORDER BY c._ts DESC
  `;
  const dlqQueryFallback = `
    SELECT c.id, c._ts, c.doc_type, c.device_id, c.timestamp,
      c.topic_source, c.expected_schema_version, c.reason, c.detail
    FROM c
    WHERE ${dlqFilter}
  `;

  const otaQueryOrder = `
    SELECT TOP 50
      c.id, c._ts, c.device_id, c.campaign_id, c.fw_version, c.fw_version_code,
      c.fw_sha256, c.file_name, c.state, c.status, c.stalled,
      c.error_reason, c.created_at, c.updated_at
    FROM c
    WHERE c.doc_type = 'ota_campaign'
    ORDER BY c._ts DESC
  `;
  const otaQueryFallback = `
    SELECT c.id, c._ts, c.device_id, c.campaign_id, c.fw_version, c.fw_version_code,
      c.fw_sha256, c.file_name, c.state, c.status, c.stalled,
      c.error_reason, c.created_at, c.updated_at
    FROM c
    WHERE c.doc_type = 'ota_campaign'
  `;

  const [dlqItems, diterimaCount, ditolakCount, otaItems] = await Promise.all([
    queryOrdered(dlqContainer, dlqQueryOrder, dlqQueryFallback, 20),
    queryScalarCount(
      telemetryContainer,
      "SELECT VALUE COUNT(1) FROM c WHERE (NOT IS_DEFINED(c.synthetic) OR c.synthetic = false)"
    ),
    queryScalarCount(
      dlqContainer,
      `SELECT VALUE COUNT(1) FROM c WHERE ${dlqFilter}`
    ),
    queryOrdered(dlqContainer, otaQueryOrder, otaQueryFallback, 50)
  ]);

  const dlqHeaders = [
    "id",
    "doc_type",
    "device_id",
    "timestamp",
    "topic_source",
    "expected_schema_version",
    "reason",
    "detail"
  ];

  const dlqRows = dlqItems.map((d) => ({
    id: d.id ?? "",
    doc_type: d.doc_type ?? "dead_letter",
    device_id: d.device_id ?? "",
    timestamp: d.timestamp ?? "",
    topic_source: d.topic_source ?? "",
    expected_schema_version: d.expected_schema_version ?? "1.0",
    reason: d.reason ?? "",
    detail: d.detail ?? ""
  }));

  atomicWriteCsv(path.join(outDir, "surat_mati_contoh.csv"), dlqHeaders, dlqRows);

  const otaHeaders = [
    "id",
    "device_id",
    "campaign_id",
    "fw_version",
    "fw_version_code",
    "fw_sha256",
    "file_name",
    "state",
    "status",
    "stalled",
    "error_reason",
    "created_at",
    "updated_at"
  ];

  const otaRows = otaItems.map((o) => ({
    id: o.id ?? "",
    device_id: o.device_id ?? "",
    campaign_id: o.campaign_id ?? "",
    fw_version: o.fw_version ?? "",
    fw_version_code: o.fw_version_code ?? 0,
    fw_sha256: o.fw_sha256 ?? "",
    file_name: o.file_name ?? "",
    state: o.state ?? "",
    status: o.status ?? "",
    stalled: Boolean(o.stalled),
    error_reason: o.error_reason ?? "",
    created_at: o.created_at ?? "",
    updated_at: o.updated_at ?? ""
  }));

  atomicWriteCsv(path.join(outDir, "registri_firmware.csv"), otaHeaders, otaRows);

  const nowIso = new Date().toISOString();
  const batchId = `sync-${nowIso.replace(/[-:]/g, "").slice(0, 15)}`;
  const deviceId = dlqItems[0]?.device_id || otaItems[0]?.device_id || "esp32s3-device-01";

  const ingHeaders = ["batch_id", "device_id", "diterima", "ditolak", "duplikat", "sumber"];
  const ingRows = [
    {
      batch_id: batchId,
      device_id: deviceId,
      diterima: diterimaCount,
      ditolak: ditolakCount,
      duplikat: "",
      sumber: `CosmosDB ${dbName} non-synthetic (${nowIso})`
    }
  ];

  atomicWriteCsv(path.join(outDir, "penghitung_penerimaan.csv"), ingHeaders, ingRows);

  console.log(
    `[${new Date().toLocaleTimeString("id-ID")}] Sync OK | diterima=${diterimaCount}, ditolak=${ditolakCount}, dlq_rows=${dlqRows.length}, ota_rows=${otaRows.length}`
  );
}

function parseIntervalSec() {
  const arg = process.argv.find((a) => a.startsWith("--interval="));
  const raw = arg ? Number(arg.split("=")[1]) : 20;
  if (!Number.isFinite(raw) || raw < 5) return 20;
  return raw;
}

async function scheduleWatch(client, intervalSec) {
  try {
    await syncOnce(client);
  } catch (err) {
    console.error(`[${new Date().toLocaleTimeString("id-ID")}] Sync error:`, err.message || err);
  } finally {
    setTimeout(() => scheduleWatch(client, intervalSec), intervalSec * 1000);
  }
}

async function main() {
  if (!endpoint || !key) {
    console.error("Set dulu COSMOS_ENDPOINT dan COSMOS_KEY di environment variable.");
    process.exit(1);
  }

  const client = new CosmosClient({ endpoint, key });
  const watchMode = process.argv.includes("--watch");
  const intervalSec = parseIntervalSec();

  if (!watchMode) {
    await syncOnce(client);
    return;
  }

  console.log(`Mode watch aktif: polling tiap ${intervalSec} detik (Ctrl+C untuk berhenti).`);
  await scheduleWatch(client, intervalSec);
}

main().catch((err) => {
  console.error("Fatal error:", err.message || err);
  process.exit(1);
});
