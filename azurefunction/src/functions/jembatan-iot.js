const { app, output } = require('@azure/functions');
const crypto = require('crypto');
const { CosmosClient } = require('@azure/cosmos');

const telemetryOutput = output.cosmosDB({
    databaseName: 'IoTDatabase',
    containerName: 'TelemetryData',
    connection: 'CosmosDBConnectionString',
    createIfNotExists: true
});

const deadLetterOutput = output.cosmosDB({
    databaseName: 'IoTDatabase',
    containerName: 'DeadLetterData',
    connection: 'CosmosDBConnectionString',
    createIfNotExists: true
});

const MAX_PAYLOAD_BYTES = Number(process.env.MAX_PAYLOAD_BYTES || 4096);
const EXPECTED_SCHEMA_VERSION = process.env.EXPECTED_SCHEMA_VERSION || '1.0';
const DEFAULT_DEVICE_ID = process.env.DEFAULT_DEVICE_ID || 'esp32s3-device-01';
const COSMOS_ENDPOINT = process.env.COSMOS_ENDPOINT || '';
const COSMOS_KEY = process.env.COSMOS_KEY || '';
const COSMOS_DB = process.env.COSMOS_DB || 'IoTDatabase';
const COSMOS_DLQ_CONTAINER = process.env.COSMOS_DLQ_CONTAINER || 'DeadLetterData';

const ALLOWED_MODES = new Set(['replay', 'live']);
const ALLOWED_ALARM_LEVELS = new Set(['info', 'peringatan', 'kritis']);
const ALLOWED_ONLINE_STATUS = new Set(['online', 'offline']);
const ALLOWED_ONLINE_REASONS = new Set(['boot', 'shutdown', 'will']);
const ALLOWED_SLOTS = new Set(['A', 'B']);
const D2_LABELS = new Set(['etanol', 'etilena', 'amonia', 'asetaldehida', 'aseton', 'toluena']);
const ALLOWED_OTA_STATES = new Set([
    'IDLE',
    'OFFERED',
    'DOWNLOADING',
    'VERIFYING',
    'READY_TO_BOOT',
    'REBOOTING',
    'SELF_TEST',
    'CONFIRMED',
    'FAILED',
    'ROLLED_BACK'
]);

const ALLOWED_OTA_TRANSITIONS = {
    IDLE: new Set(['IDLE', 'OFFERED', 'FAILED']),
    OFFERED: new Set(['OFFERED', 'DOWNLOADING', 'FAILED', 'ROLLED_BACK']),
    DOWNLOADING: new Set(['DOWNLOADING', 'VERIFYING', 'FAILED', 'ROLLED_BACK']),
    VERIFYING: new Set(['VERIFYING', 'READY_TO_BOOT', 'FAILED', 'ROLLED_BACK']),
    READY_TO_BOOT: new Set(['READY_TO_BOOT', 'REBOOTING', 'FAILED', 'ROLLED_BACK']),
    REBOOTING: new Set(['REBOOTING', 'SELF_TEST', 'FAILED', 'ROLLED_BACK']),
    SELF_TEST: new Set(['SELF_TEST', 'CONFIRMED', 'ROLLED_BACK', 'FAILED']),
    CONFIRMED: new Set(['CONFIRMED']),
    FAILED: new Set(['FAILED', 'OFFERED', 'IDLE']),
    ROLLED_BACK: new Set(['ROLLED_BACK', 'OFFERED', 'IDLE'])
};

const seenMsgIds = new Set();

function getWibIsoString(dateObj = new Date()) {
    const wibDate = new Date(dateObj.getTime() + (7 * 60 * 60 * 1000));
    return wibDate.toISOString().replace('Z', '+07:00');
}

function getWibTimestampForId(dateObj = new Date()) {
    const wibDate = new Date(dateObj.getTime() + (7 * 60 * 60 * 1000));
    return wibDate.toISOString()
        .replace(/[-:]/g, '')
        .replace('T', '_')
        .split('.')[0];
}

function sanitizeIdPart(val, fallback = 'unknown') {
    if (val === undefined || val === null || String(val).trim() === '') return fallback;
    return String(val).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-');
}

function normalizeTopicName(rawTopic) {
    const cleaned = String(rawTopic || '').trim();
    if (!cleaned) return '';
    const known = [
        'telemetry/inference',
        'telemetry/raw',
        'telemetry/health',
        'event/alarm',
        'state/online',
        'ota/status',
        'ota/ack'
    ];
    for (const topic of known) {
        if (cleaned === topic || cleaned.endsWith('/' + topic) || cleaned.endsWith(topic)) {
            return topic;
        }
    }
    return cleaned;
}

function resolveTopicCategory(payload, userProps) {
    const explicitTopic =
        payload.topic_category ||
        payload.topic ||
        userProps?.topic_category ||
        userProps?.topic ||
        userProps?.mqtt_topic ||
        '';

    const normalized = normalizeTopicName(explicitTopic);
    if (normalized) return normalized;

    if (payload.campaign_id !== undefined && payload.state !== undefined) return 'ota/status';
    if (payload.seq !== undefined && payload.diterima !== undefined) return 'ota/ack';
    if (payload.label !== undefined && payload.label !== null) return 'telemetry/inference';
    if (payload.nilai !== undefined && payload.nilai !== null && payload.skor === undefined) return 'telemetry/inference';
    if (payload.nilai_adc !== undefined && payload.nilai_adc !== null) return 'telemetry/raw';
    if (payload.heap_bebas_byte !== undefined && payload.heap_bebas_byte !== null) return 'telemetry/health';
    if (payload.jenis !== undefined && payload.jenis !== null) return 'event/alarm';
    if (payload.status !== undefined && payload.status !== null) return 'state/online';

    return 'unknown';
}

function isNonEmptyString(val) {
    return typeof val === 'string' && val.trim().length > 0;
}

function isPlainObject(val) {
    return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function parseIncomingMessage(rawMessage) {
    if (Buffer.isBuffer(rawMessage)) {
        const text = rawMessage.toString('utf8');
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes > MAX_PAYLOAD_BYTES) {
            return { error: 'terlalu_besar', raw: text, bytes };
        }
        try {
            return { payload: JSON.parse(text), raw: text, bytes };
        } catch {
            return { error: 'json_tidak_sah', raw: text, bytes };
        }
    }

    if (typeof rawMessage === 'string') {
        const bytes = Buffer.byteLength(rawMessage, 'utf8');
        if (bytes > MAX_PAYLOAD_BYTES) {
            return { error: 'terlalu_besar', raw: rawMessage, bytes };
        }
        try {
            return { payload: JSON.parse(rawMessage), raw: rawMessage, bytes };
        } catch {
            return { error: 'json_tidak_sah', raw: rawMessage, bytes };
        }
    }

    if (isPlainObject(rawMessage)) {
        const serialized = JSON.stringify(rawMessage);
        const bytes = Buffer.byteLength(serialized, 'utf8');
        if (bytes > MAX_PAYLOAD_BYTES) {
            return { error: 'terlalu_besar', raw: serialized, bytes };
        }
        return { payload: rawMessage, raw: serialized, bytes };
    }

    return { error: 'json_tidak_sah', raw: String(rawMessage), bytes: 0 };
}

function validateTopicSpecific(topicCategory, payload) {
    if (topicCategory === 'telemetry/inference') {
        const isRegression = payload.tugas === 'regresi' || (payload.nilai !== null && isPlainObject(payload.nilai));

        if (isRegression) {
            if (!isPlainObject(payload.nilai)) {
                return { ok: false, reason: 'tipe_salah:nilai', detail: 'tugas regresi wajib memiliki objek nilai' };
            }
            if (payload.nilai_satuan !== 'ppm') {
                return { ok: false, reason: 'tipe_salah:nilai_satuan', detail: 'tugas regresi wajib memiliki nilai_satuan "ppm"' };
            }
            const hasInvalidConcentration = Object.values(payload.nilai).some(
                (v) => typeof v !== 'number' || !Number.isFinite(v)
            );
            if (hasInvalidConcentration) {
                return { ok: false, reason: 'tipe_salah:nilai', detail: 'nilai konsentrasi regresi wajib berupa angka valid' };
            }
        } else {
            if (payload.nilai !== undefined && payload.nilai !== null) {
                return { ok: false, reason: 'tipe_salah:nilai', detail: 'klasifikasi wajib memiliki nilai: null' };
            }
            if (payload.nilai_satuan !== undefined && payload.nilai_satuan !== null) {
                return { ok: false, reason: 'tipe_salah:nilai_satuan', detail: 'klasifikasi wajib memiliki nilai_satuan: null' };
            }
            if (!isNonEmptyString(payload.label)) {
                return { ok: false, reason: 'medan_hilang:label', detail: 'telemetry/inference wajib memiliki label' };
            }
            const labelClean = payload.label.toLowerCase().trim();
            if (!D2_LABELS.has(labelClean)) {
                return { ok: false, reason: 'tipe_salah:label', detail: 'label D2 tidak dikenali: ' + payload.label };
            }
            if (typeof payload.label_idx !== 'number' || !Number.isInteger(payload.label_idx) || payload.label_idx < 0 || payload.label_idx > 5) {
                return { ok: false, reason: 'tipe_salah:label_idx', detail: 'label_idx wajib integer 0..5' };
            }
            if (!Array.isArray(payload.skor) || payload.skor.length !== 6 || payload.skor.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
                return { ok: false, reason: 'tipe_salah:skor', detail: 'skor wajib berupa array 6 angka valid' };
            }
        }

        if (payload.latensi_inferensi_us !== undefined && payload.latensi_inferensi_us !== null) {
            if (typeof payload.latensi_inferensi_us !== 'number' || !Number.isFinite(payload.latensi_inferensi_us) || payload.latensi_inferensi_us < 0) {
                return { ok: false, reason: 'tipe_salah:latensi_inferensi_us', detail: 'latensi_inferensi_us harus angka >= 0' };
            }
        }
        return { ok: true };
    }

    if (topicCategory === 'telemetry/raw') {
        if (!Array.isArray(payload.kanal) || payload.kanal.length === 0 || payload.kanal.some((k) => !isNonEmptyString(k))) {
            return { ok: false, reason: 'medan_hilang:kanal', detail: 'telemetry/raw wajib memiliki array kanal non-kosong' };
        }
        if (!Array.isArray(payload.nilai_adc) || payload.nilai_adc.length !== payload.kanal.length || payload.nilai_adc.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
            return { ok: false, reason: 'tipe_salah:nilai_adc', detail: 'nilai_adc wajib berupa array angka sepanjang kanal' };
        }
        if (payload.suhu_c !== undefined && payload.suhu_c !== null && (typeof payload.suhu_c !== 'number' || !Number.isFinite(payload.suhu_c))) {
            return { ok: false, reason: 'tipe_salah:suhu_c', detail: 'suhu_c harus berupa angka' };
        }
        if (payload.kelembapan_rh !== undefined && payload.kelembapan_rh !== null && (typeof payload.kelembapan_rh !== 'number' || !Number.isFinite(payload.kelembapan_rh))) {
            return { ok: false, reason: 'tipe_salah:kelembapan_rh', detail: 'kelembapan_rh harus berupa angka' };
        }
        return { ok: true };
    }

    if (topicCategory === 'telemetry/health') {
        if (typeof payload.heap_bebas_byte !== 'number' || !Number.isFinite(payload.heap_bebas_byte) || payload.heap_bebas_byte < 0) {
            return { ok: false, reason: 'tipe_salah:heap_bebas_byte', detail: 'heap_bebas_byte wajib angka >= 0' };
        }
        if (typeof payload.rssi_dbm !== 'number' || !Number.isFinite(payload.rssi_dbm)) {
            return { ok: false, reason: 'tipe_salah:rssi_dbm', detail: 'rssi_dbm wajib berupa angka' };
        }
        if (!isNonEmptyString(payload.slot_aktif) || !ALLOWED_SLOTS.has(String(payload.slot_aktif).trim())) {
            return { ok: false, reason: 'tipe_salah:slot_aktif', detail: 'slot_aktif wajib "A" atau "B"' };
        }
        return { ok: true };
    }

    if (topicCategory === 'event/alarm') {
        if (!isNonEmptyString(payload.jenis)) {
            return { ok: false, reason: 'medan_hilang:jenis', detail: 'event/alarm wajib memiliki jenis' };
        }
        if (!isNonEmptyString(payload.tingkat) || !ALLOWED_ALARM_LEVELS.has(payload.tingkat)) {
            return { ok: false, reason: 'tipe_salah:tingkat', detail: 'tingkat wajib "info", "peringatan", atau "kritis"' };
        }
        if (!isNonEmptyString(payload.pesan)) {
            return { ok: false, reason: 'medan_hilang:pesan', detail: 'event/alarm wajib memiliki pesan' };
        }
        return { ok: true };
    }

    if (topicCategory === 'state/online') {
        if (!isNonEmptyString(payload.status) || !ALLOWED_ONLINE_STATUS.has(payload.status)) {
            return { ok: false, reason: 'tipe_salah:status', detail: 'status wajib "online" atau "offline"' };
        }
        if (!isNonEmptyString(payload.alasan) || !ALLOWED_ONLINE_REASONS.has(payload.alasan)) {
            return { ok: false, reason: 'tipe_salah:alasan', detail: 'alasan wajib "boot", "shutdown", atau "will"' };
        }
        if (payload.slot_aktif !== undefined && payload.slot_aktif !== null && !ALLOWED_SLOTS.has(String(payload.slot_aktif))) {
            return { ok: false, reason: 'tipe_salah:slot_aktif', detail: 'slot_aktif harus "A" atau "B"' };
        }
        return { ok: true };
    }

    if (topicCategory === 'ota/status') {
        if (!isNonEmptyString(payload.campaign_id)) {
            return { ok: false, reason: 'medan_hilang:campaign_id', detail: 'ota/status wajib memiliki campaign_id' };
        }
        if (!isNonEmptyString(payload.state) || !ALLOWED_OTA_STATES.has(String(payload.state).trim())) {
            return { ok: false, reason: 'tipe_salah:state', detail: 'state OTA tidak valid: ' + payload.state };
        }
        if (payload.state_sebelumnya !== undefined && payload.state_sebelumnya !== null && !ALLOWED_OTA_STATES.has(String(payload.state_sebelumnya).trim())) {
            return { ok: false, reason: 'tipe_salah:state_sebelumnya', detail: 'state_sebelumnya OTA tidak valid' };
        }
        if (payload.chunk_diterima !== undefined && payload.chunk_diterima !== null && (typeof payload.chunk_diterima !== 'number' || !Number.isFinite(payload.chunk_diterima) || payload.chunk_diterima < 0)) {
            return { ok: false, reason: 'tipe_salah:chunk_diterima', detail: 'chunk_diterima wajib angka >= 0' };
        }
        if (payload.chunk_total !== undefined && payload.chunk_total !== null && (typeof payload.chunk_total !== 'number' || !Number.isFinite(payload.chunk_total) || payload.chunk_total < 0)) {
            return { ok: false, reason: 'tipe_salah:chunk_total', detail: 'chunk_total wajib angka >= 0' };
        }
        if (payload.slot_aktif !== undefined && payload.slot_aktif !== null && !ALLOWED_SLOTS.has(String(payload.slot_aktif))) {
            return { ok: false, reason: 'tipe_salah:slot_aktif', detail: 'slot_aktif harus "A" atau "B"' };
        }
        if (payload.slot_sasaran !== undefined && payload.slot_sasaran !== null && !ALLOWED_SLOTS.has(String(payload.slot_sasaran))) {
            return { ok: false, reason: 'tipe_salah:slot_sasaran', detail: 'slot_sasaran harus "A" atau "B"' };
        }
        return { ok: true };
    }

    if (topicCategory === 'ota/ack') {
        if (!isNonEmptyString(payload.campaign_id)) {
            return { ok: false, reason: 'medan_hilang:campaign_id', detail: 'ota/ack wajib memiliki campaign_id' };
        }
        if (typeof payload.seq !== 'number' || !Number.isInteger(payload.seq) || payload.seq < 0) {
            return { ok: false, reason: 'tipe_salah:seq', detail: 'seq wajib integer >= 0' };
        }
        if (typeof payload.diterima !== 'boolean') {
            return { ok: false, reason: 'tipe_salah:diterima', detail: 'diterima wajib boolean' };
        }
        return { ok: true };
    }

    return { ok: false, reason: 'topik_tidak_dikenal', detail: 'Topik/kategori muatan tidak dikenali: ' + topicCategory };
}

function validatePayload(payload, topicDeviceId, topicCategory) {
    if (!isPlainObject(payload)) {
        return { ok: false, reason: 'json_tidak_sah', detail: 'Muatan bukan objek JSON' };
    }

    if (payload.schema_version === undefined || payload.schema_version === null || String(payload.schema_version).trim() === '') {
        return { ok: false, reason: 'medan_hilang:schema_version', detail: 'Medan schema_version wajib ada' };
    }
    if (String(payload.schema_version) !== EXPECTED_SCHEMA_VERSION) {
        return {
            ok: false,
            reason: 'versi_tidak_dikenal',
            detail: 'Diterima schema_version=' + payload.schema_version + ', diharapkan=' + EXPECTED_SCHEMA_VERSION
        };
    }

    const requiredFields = ['device_id', 'msg_id', 'ts', 'ts_sync', 'uptime_ms', 'fw_version', 'mode', 'synthetic'];
    for (const field of requiredFields) {
        if (payload[field] === undefined || payload[field] === null || String(payload[field]).trim() === '') {
            return { ok: false, reason: 'medan_hilang:' + field, detail: 'Medan wajib ' + field + ' tidak ditemukan' };
        }
    }

    if (typeof payload.device_id !== 'string') return { ok: false, reason: 'tipe_salah:device_id', detail: 'device_id harus string' };
    if (typeof payload.msg_id !== 'string') return { ok: false, reason: 'tipe_salah:msg_id', detail: 'msg_id harus string' };
    if (typeof payload.ts !== 'string' || Number.isNaN(Date.parse(payload.ts))) return { ok: false, reason: 'tipe_salah:ts', detail: 'ts harus string ISO-8601 valid' };
    if (typeof payload.ts_sync !== 'boolean') return { ok: false, reason: 'tipe_salah:ts_sync', detail: 'ts_sync harus boolean' };
    if (typeof payload.uptime_ms !== 'number' || !Number.isFinite(payload.uptime_ms) || payload.uptime_ms < 0) return { ok: false, reason: 'tipe_salah:uptime_ms', detail: 'uptime_ms harus angka >= 0' };
    if (typeof payload.fw_version !== 'string') return { ok: false, reason: 'tipe_salah:fw_version', detail: 'fw_version harus string' };
    if (typeof payload.mode !== 'string' || !ALLOWED_MODES.has(payload.mode)) return { ok: false, reason: 'tipe_salah:mode', detail: 'mode harus "replay" atau "live"' };
    if (typeof payload.synthetic !== 'boolean') return { ok: false, reason: 'tipe_salah:synthetic', detail: 'synthetic harus boolean' };

    if (topicDeviceId && payload.device_id !== topicDeviceId) {
        return {
            ok: false,
            reason: 'id_tidak_cocok',
            detail: 'device_id muatan (' + payload.device_id + ') berbeda dengan pengirim/topik (' + topicDeviceId + ')'
        };
    }

    return validateTopicSpecific(topicCategory, payload);
}

function buildDeadLetterDoc({ reason, detail, rawPayload, topicSource, receivedAtWib, detectedDeviceId }) {
    const hash = crypto.createHash('sha256').update(String(rawPayload || '')).digest('hex').slice(0, 8);
    const resolvedDeviceId =
        (isNonEmptyString(detectedDeviceId) ? String(detectedDeviceId).trim() : null) ||
        DEFAULT_DEVICE_ID;

    return {
        id: 'dlq_' + getWibTimestampForId() + '_' + hash,
        doc_type: 'dead_letter',
        device_id: resolvedDeviceId,
        timestamp: receivedAtWib,
        topic_source: topicSource || 'iothub/eventhub',
        expected_schema_version: EXPECTED_SCHEMA_VERSION,
        reason,
        detail,
        raw_payload: rawPayload
    };
}

function normalizeTelemetryDoc(payload, topicCategory, topicSource, receivedAtIso, receivedAtWib) {
    const tsSync = Boolean(payload.ts_sync);
    const effectiveTimestamp = tsSync ? payload.ts : receivedAtIso;
    const labelClean = payload.label ? String(payload.label).toLowerCase().trim() : null;
    const outOfRange = [];

    if (typeof payload.latensi_inferensi_us === 'number' && (payload.latensi_inferensi_us < 0 || payload.latensi_inferensi_us > 60_000_000)) {
        outOfRange.push('latensi_inferensi_us');
    }
    if (typeof payload.suhu_c === 'number' && (payload.suhu_c < -40 || payload.suhu_c > 125)) {
        outOfRange.push('suhu_c');
    }
    if (typeof payload.kelembapan_rh === 'number' && (payload.kelembapan_rh < 0 || payload.kelembapan_rh > 100)) {
        outOfRange.push('kelembapan_rh');
    }
    if (labelClean && !D2_LABELS.has(labelClean)) {
        outOfRange.push('label');
    }

    const docId =
        sanitizeIdPart(payload.device_id) + '_' +
        sanitizeIdPart(topicCategory) + '_' +
        getWibTimestampForId() + '_' +
        sanitizeIdPart(payload.msg_id).slice(-8);

    return {
        id: docId,
        doc_type: 'telemetry',
        device_id: payload.device_id,
        msg_id: payload.msg_id,
        schema_version: String(payload.schema_version),
        mode: payload.mode,
        synthetic: Boolean(payload.synthetic),
        ts_device: payload.ts,
        ts_sync: tsSync,
        received_at: receivedAtIso,
        timestamp: effectiveTimestamp,
        timestamp_wib: receivedAtWib,
        uptime_ms: payload.uptime_ms,
        fw_version: payload.fw_version,
        topic_source: topicSource,
        out_of_range_fields: outOfRange,
        data: {
            topic: topicCategory,
            dataset: payload.dataset || 'D2',
            tugas: payload.tugas || (isPlainObject(payload.nilai) ? 'regresi' : (labelClean ? 'klasifikasi' : null)),
            model_id: payload.model_id ?? null,
            model_sha256: payload.model_sha256 ?? null,
            label: labelClean,
            label_idx: payload.label_idx ?? null,
            skor: Array.isArray(payload.skor) ? payload.skor : null,
            nilai: payload.nilai ?? null,
            nilai_satuan: payload.nilai_satuan ?? null,
            latensi_inferensi_us: payload.latensi_inferensi_us ?? null,
            sumber_cuplikan: payload.sumber_cuplikan ?? null,
            kanal: payload.kanal ?? null,
            nilai_adc: payload.nilai_adc ?? null,
            resistansi_kohm: payload.resistansi_kohm ?? null,
            suhu_c: payload.suhu_c ?? null,
            kelembapan_rh: payload.kelembapan_rh ?? null,
            catatan: payload.catatan ?? null,
            heap_bebas_byte: payload.heap_bebas_byte ?? null,
            rssi_dbm: payload.rssi_dbm ?? null,
            reconnect_count: payload.reconnect_count ?? null,
            publish_gagal_count: payload.publish_gagal_count ?? null,
            reset_reason: payload.reset_reason ?? null,
            slot_aktif: payload.slot_aktif ?? null,
            status: payload.status ?? null,
            alasan: payload.alasan ?? null,
            jenis: payload.jenis ?? null,
            tingkat: payload.tingkat ?? null,
            nilai_pemicu: payload.nilai_pemicu ?? null,
            ambang: payload.ambang ?? null,
            pesan: payload.pesan ?? null,
            campaign_id: payload.campaign_id ?? null,
            state: payload.state ?? null,
            state_sebelumnya: payload.state_sebelumnya ?? null,
            chunk_diterima: payload.chunk_diterima ?? null,
            chunk_total: payload.chunk_total ?? null,
            fw_version_berjalan: payload.fw_version_berjalan ?? null,
            fw_version_sasaran: payload.fw_version_sasaran ?? null,
            slot_sasaran: payload.slot_sasaran ?? null,
            seq: payload.seq ?? null,
            diterima: payload.diterima ?? null
        }
    };
}

async function upsertOtaCampaignFromD2C(payload, receivedAtIso, receivedAtWib, context) {
    if (!COSMOS_ENDPOINT || !COSMOS_KEY) return { ok: false, reason: 'cosmos_not_configured' };

    const client = new CosmosClient({ endpoint: COSMOS_ENDPOINT, key: COSMOS_KEY });
    const container = client.database(COSMOS_DB).container(COSMOS_DLQ_CONTAINER);
    const campaignId = String(payload.campaign_id).trim();
    const deviceId = String(payload.device_id).trim();
    const nextState = String(payload.state).trim();
    const reason = payload.alasan ?? payload.reason ?? null;
    const docId = `${campaignId}_${deviceId}`;

    const { resources } = await container.items.query({
        query: 'SELECT * FROM c WHERE c.id = @id AND c.doc_type = "ota_campaign"',
        parameters: [{ name: '@id', value: docId }]
    }, { enableCrossPartitionQuery: true }).fetchAll();

    const current = resources[0] || {
        id: docId,
        doc_type: 'ota_campaign',
        device_id: deviceId,
        campaign_id: campaignId,
        created_at: receivedAtIso,
        state_history: []
    };

    const allowedNext = ALLOWED_OTA_TRANSITIONS[current.state] || ALLOWED_OTA_STATES;
    if (current.state && !allowedNext.has(nextState)) {
        context.log(`[OTA-D2C-GUARD] Transisi tidak valid ${current.state} -> ${nextState} pada ${docId}`);
        return { ok: false, reason: `transisi_ota_tidak_valid:${current.state}->${nextState}` };
    }

    const chunkTotal = Number.isFinite(Number(payload.chunk_total)) && Number(payload.chunk_total) > 0
        ? Number(payload.chunk_total)
        : (current.chunk_total || null);
    const chunkReceived = Number.isFinite(Number(payload.chunk_diterima))
        ? Number(payload.chunk_diterima)
        : (current.chunk_diterima ?? null);

    let progressPct = current.progress_pct ?? 0;
    if (nextState === 'CONFIRMED' || nextState === 'ROLLED_BACK') {
        progressPct = 100;
    } else if (chunkTotal && chunkReceived !== null) {
        progressPct = Math.min(100, Math.round((chunkReceived / chunkTotal) * 100));
    }

    const history = Array.isArray(current.state_history) ? current.state_history : [];
    history.push({ state: nextState, at: receivedAtIso, reason });

    const updated = {
        ...current,
        fw_version: payload.fw_version_sasaran || current.fw_version || null,
        fw_version_berjalan: payload.fw_version || payload.fw_version_berjalan || current.fw_version_berjalan || null,
        fw_version_sasaran: payload.fw_version_sasaran || current.fw_version_sasaran || null,
        chunk_diterima: chunkReceived,
        chunk_total: chunkTotal,
        slot_aktif: payload.slot_aktif ?? current.slot_aktif ?? null,
        slot_sasaran: payload.slot_sasaran ?? current.slot_sasaran ?? null,
        mode: payload.mode,
        synthetic: Boolean(payload.synthetic),
        state: nextState,
        status: nextState === 'CONFIRMED' ? 'SUCCEEDED' : nextState,
        progress_pct: progressPct,
        stalled: false,
        error_reason: (nextState === 'FAILED' || nextState === 'ROLLED_BACK') ? (reason || nextState) : null,
        state_history: history,
        updated_at: receivedAtIso,
        timestamp_wib: receivedAtWib
    };

    await container.items.upsert(updated);
    return { ok: true };
}

app.eventHub('jembatan-iot', {
    connection: 'IotHubEndpointConnectionString',
    eventHubName: 'iothub-ehub-iothubesp3-57938526-03c4f4a01c',
    consumerGroup: 'functionapp',
    cardinality: 'one',
    dataType: 'string',
    extraOutputs: [telemetryOutput, deadLetterOutput],
    handler: async (rawMsg, context) => {
        const validDocs = [];
        const deadLetterDocs = [];

        let diterimaCount = 0;
        let ditolakCount = 0;
        let duplikatCount = 0;

        const now = new Date();
        const receivedAtIso = now.toISOString();
        const receivedAtWib = getWibIsoString(now);

        const meta = context.triggerMetadata || {};
        const sysProps = meta.systemProperties || {};
        const userProps = meta.properties || {};

        const topicDeviceId =
            userProps?.device_id ||
            userProps?.['iothub-connection-device-id'] ||
            sysProps?.['iothub-connection-device-id'] ||
            null;

        const topicSource =
            userProps?.mqtt_topic ||
            userProps?.topic ||
            (topicDeviceId ? 'iothub/' + topicDeviceId : 'iothub/eventhub');

        const parsed = parseIncomingMessage(rawMsg);
        if (parsed.error) {
            ditolakCount++;
            deadLetterDocs.push(buildDeadLetterDoc({
                reason: parsed.error,
                detail: 'Gagal mengurai/batas ukuran ' + MAX_PAYLOAD_BYTES + ' byte (' + parsed.bytes + ' byte)',
                rawPayload: parsed.raw,
                topicSource,
                receivedAtWib,
                detectedDeviceId: topicDeviceId
            }));
        } else {
            const candidateDeviceId =
                (isPlainObject(parsed.payload) && typeof parsed.payload.device_id === 'string' && parsed.payload.device_id.trim())
                    ? parsed.payload.device_id.trim()
                    : topicDeviceId;

            const topicCategory = resolveTopicCategory(isPlainObject(parsed.payload) ? parsed.payload : {}, userProps);
            const validation = validatePayload(parsed.payload, topicDeviceId, topicCategory);
            if (!validation.ok) {
                ditolakCount++;
                deadLetterDocs.push(buildDeadLetterDoc({
                    reason: validation.reason,
                    detail: validation.detail,
                    rawPayload: parsed.raw,
                    topicSource,
                    receivedAtWib,
                    detectedDeviceId: candidateDeviceId
                }));
            } else {
                const dedupKey = parsed.payload.device_id + '::' + parsed.payload.msg_id;
                if (seenMsgIds.has(dedupKey)) {
                    duplikatCount++;
                    context.log('[DEDUP] Pesan duplikat dibuang: ' + dedupKey);
                } else {
                    seenMsgIds.add(dedupKey);
                    diterimaCount++;
                    validDocs.push(normalizeTelemetryDoc(parsed.payload, topicCategory, topicSource, receivedAtIso, receivedAtWib));

                    if (topicCategory === 'ota/status') {
                        const otaSync = await upsertOtaCampaignFromD2C(parsed.payload, receivedAtIso, receivedAtWib, context);
                        if (!otaSync.ok) {
                            deadLetterDocs.push(buildDeadLetterDoc({
                                reason: otaSync.reason,
                                detail: 'Gagal sinkronisasi ota/status D2C ke dokumen ota_campaign',
                                rawPayload: parsed.raw,
                                topicSource,
                                receivedAtWib,
                                detectedDeviceId: candidateDeviceId
                            }));
                        }
                    }
                }
            }
        }

        context.log(
            '[RINGKASAN INGESTION] diterima=' + diterimaCount + ', ditolak=' + ditolakCount + ', duplikat=' + duplikatCount
        );

        context.extraOutputs.set(telemetryOutput, validDocs);
        context.extraOutputs.set(deadLetterOutput, deadLetterDocs);
    }
});
