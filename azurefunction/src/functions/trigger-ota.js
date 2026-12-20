const { app, output } = require('@azure/functions');
const crypto = require('crypto');
const { Registry } = require('azure-iothub');
const { CosmosClient } = require('@azure/cosmos');
const {
    BlobServiceClient,
    generateBlobSASQueryParameters,
    BlobSASPermissions,
    StorageSharedKeyCredential
} = require('@azure/storage-blob');

const otaHistoryOutput = output.cosmosDB({
    databaseName: 'IoTDatabase',
    containerName: 'DeadLetterData',
    connection: 'CosmosDBConnectionString',
    createIfNotExists: true
});

const SCHEMA_VERSION = process.env.EXPECTED_SCHEMA_VERSION || '1.0';
const IOTHUB_CONNECTION_STRING = process.env.IotHubRegistryConnectionString || '';
const COSMOS_ENDPOINT = process.env.COSMOS_ENDPOINT || '';
const COSMOS_KEY = process.env.COSMOS_KEY || '';
const COSMOS_DB = process.env.COSMOS_DB || 'IoTDatabase';
const COSMOS_DLQ_CONTAINER = process.env.COSMOS_DLQ_CONTAINER || 'DeadLetterData';
const STORAGE_ACCOUNT_NAME = process.env.StorageAccountName || 'storageesp32ota';
const STORAGE_ACCOUNT_KEY = process.env.StorageAccountKey || '';
const FIRMWARE_CONTAINER_NAME = process.env.FirmwareContainerName || 'firmware';
const DEFAULT_TARGET_DEVICE = process.env.TARGET_DEVICE_ID || 'esp32s3-device-01';
const CHUNK_SIZE_BYTE = Number(process.env.OTA_CHUNK_SIZE_BYTE || 1024);
const TIMEOUT_UNDUH_S = Number(process.env.OTA_TIMEOUT_UNDUH_S || 300);
const TIMEOUT_SELF_TEST_S = Number(process.env.OTA_TIMEOUT_SELF_TEST_S || 60);
const SAS_TTL_MINUTES = Number(process.env.OTA_SAS_TTL_MINUTES || 120);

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

const ACTIVE_STATES = new Set([
    'OFFERED',
    'DOWNLOADING',
    'VERIFYING',
    'READY_TO_BOOT',
    'REBOOTING',
    'SELF_TEST'
]);

function getWibIsoString(dateObj = new Date()) {
    const wibDate = new Date(dateObj.getTime() + (7 * 60 * 60 * 1000));
    return wibDate.toISOString().replace('Z', '+07:00');
}

function getCosmosDlqContainer() {
    if (!COSMOS_ENDPOINT || !COSMOS_KEY) return null;
    const client = new CosmosClient({ endpoint: COSMOS_ENDPOINT, key: COSMOS_KEY });
    return client.database(COSMOS_DB).container(COSMOS_DLQ_CONTAINER);
}

function parseVersionInfo(versionStr) {
    const clean = String(versionStr || '').trim().replace(/^v/i, '');
    const isFailtest = /failtest/i.test(clean);
    const parts = clean.split('-')[0].split('.').map((n) => parseInt(n, 10)).filter((n) => Number.isFinite(n));
    const major = parts[0] || 0;
    const minor = parts[1] || 0;
    const patch = parts[2] || 0;
    const code = (major * 10000) + (minor * 100) + patch;
    return { clean, code, isFailtest };
}

function resolveTargetDevice(rawUrl, fileName) {
    try {
        const parsedUrl = new URL(rawUrl);
        const qDev = parsedUrl.searchParams.get('device_id');
        if (qDev && qDev.trim()) return qDev.trim();
    } catch {}
    const match = fileName.match(/__([a-zA-Z0-9_-]+)\.bin$/i);
    return (match && match[1]) ? match[1] : DEFAULT_TARGET_DEVICE;
}

function generateSasUrl(blobName) {
    if (!STORAGE_ACCOUNT_KEY) throw new Error('StorageAccountKey belum dipasang.');
    const cred = new StorageSharedKeyCredential(STORAGE_ACCOUNT_NAME, STORAGE_ACCOUNT_KEY);
    const startsOn = new Date(Date.now() - 60_000);
    const expiresOn = new Date(Date.now() + (Math.max(5, SAS_TTL_MINUTES) * 60_000));
    const sas = generateBlobSASQueryParameters({
        containerName: FIRMWARE_CONTAINER_NAME,
        blobName,
        permissions: BlobSASPermissions.parse('r'),
        startsOn,
        expiresOn
    }, cred).toString();
    return `https://${STORAGE_ACCOUNT_NAME}.blob.core.windows.net/${FIRMWARE_CONTAINER_NAME}/${encodeURIComponent(blobName)}?${sas}`;
}

async function computeBlobMetadata(blobName) {
    if (!STORAGE_ACCOUNT_KEY) throw new Error('hash_tidak_terverifikasi: StorageAccountKey kosong.');
    const cred = new StorageSharedKeyCredential(STORAGE_ACCOUNT_NAME, STORAGE_ACCOUNT_KEY);
    const serviceClient = new BlobServiceClient(`https://${STORAGE_ACCOUNT_NAME}.blob.core.windows.net`, cred);
    const buffer = await serviceClient.getContainerClient(FIRMWARE_CONTAINER_NAME).getBlobClient(blobName).downloadToBuffer();
    if (!buffer || buffer.length === 0) throw new Error('biner_kosong: ukuran firmware 0 byte.');
    return {
        fwSizeByte: buffer.length,
        fwSha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        chunkCount: Math.max(1, Math.ceil(buffer.length / CHUNK_SIZE_BYTE)),
        metadataVerified: true
    };
}

app.eventGrid('trigger-ota', {
    extraOutputs: [otaHistoryOutput],
    handler: async (event, context) => {
        if (event.eventType !== 'Microsoft.Storage.BlobCreated') return;
        const rawUrl = event?.data?.url || '';
        if (!rawUrl.includes('/' + FIRMWARE_CONTAINER_NAME + '/') || !rawUrl.endsWith('.bin')) return;

        const fileName = decodeURIComponent(rawUrl.split('/').pop().split('?')[0]);
        const rawVersion = fileName.replace(/\.bin$/i, '').split('__')[0];
        const targetVer = parseVersionInfo(rawVersion);
        const campaignId = 'ota-' + Date.now();
        const nowIso = new Date().toISOString();
        const nowWib = getWibIsoString();
        const targetDevice = resolveTargetDevice(rawUrl, fileName);

        try {
            if (!IOTHUB_CONNECTION_STRING) throw new Error('IotHubRegistryConnectionString belum dikonfigurasi.');
            if (targetVer.code <= 0) throw new Error('versi_tidak_valid: ' + rawVersion);

            const blobMeta = await computeBlobMetadata(fileName);
            const sasBlobUrl = generateSasUrl(fileName);

            const registry = Registry.fromConnectionString(IOTHUB_CONNECTION_STRING);
            const twin = await registry.getTwin(targetDevice);
            const reportedRaw = twin?.responseBody?.properties?.reported?.fw_version || twin?.responseBody?.properties?.reported?.current_version || '';
            const reportedVer = parseVersionInfo(reportedRaw);

            if (reportedVer.code > 0 && targetVer.code < reportedVer.code) {
                throw new Error(`versi_turun: target=${rawVersion} (${targetVer.code}) < reported=${reportedRaw} (${reportedVer.code})`);
            }

            const otaManifest = {
                schema_version: SCHEMA_VERSION,
                campaign_id: campaignId,
                device_id: targetDevice,
                ts: nowIso,
                fw_version: rawVersion,
                fw_version_code: targetVer.code,
                fw_sha256: blobMeta.fwSha256,
                fw_size_byte: blobMeta.fwSizeByte,
                chunk_size_byte: CHUNK_SIZE_BYTE,
                chunk_count: blobMeta.chunkCount,
                chunk_encoding: 'raw-http-range',
                min_fw_version_code: reportedVer.code || 10000,
                allow_downgrade: false,
                timeout_unduh_s: TIMEOUT_UNDUH_S,
                timeout_self_test_s: TIMEOUT_SELF_TEST_S,
                is_failtest: targetVer.isFailtest,
                firmware_url: sasBlobUrl
            };

            await registry.updateTwin(targetDevice, {
                properties: {
                    desired: {
                        ota_offer: otaManifest,
                        firmware_url: sasBlobUrl,
                        target_version: rawVersion,
                        campaign_id: campaignId,
                        update_trigger: nowIso
                    }
                }
            }, twin.responseBody.etag);

            context.extraOutputs.set(otaHistoryOutput, [{
                id: `${campaignId}_${targetDevice}`,
                doc_type: 'ota_campaign',
                device_id: targetDevice,
                campaign_id: campaignId,
                fw_version: rawVersion,
                fw_version_code: targetVer.code,
                is_failtest: targetVer.isFailtest,
                fw_sha256: blobMeta.fwSha256,
                fw_size_byte: blobMeta.fwSizeByte,
                chunk_size_byte: CHUNK_SIZE_BYTE,
                chunk_count: blobMeta.chunkCount,
                metadata_verified: blobMeta.metadataVerified,
                file_name: fileName,
                state: 'OFFERED',
                status: 'DISPATCHED',
                progress_pct: 0,
                stalled: false,
                timeout_unduh_s: TIMEOUT_UNDUH_S,
                timeout_self_test_s: TIMEOUT_SELF_TEST_S,
                state_history: [{ state: 'OFFERED', at: nowIso, reason: null }],
                error_reason: null,
                created_at: nowIso,
                updated_at: nowIso,
                timestamp_wib: nowWib
            }]);
        } catch (error) {
            context.extraOutputs.set(otaHistoryOutput, [{
                id: `${campaignId}_${targetDevice}`,
                doc_type: 'ota_campaign',
                device_id: targetDevice,
                campaign_id: campaignId,
                fw_version: rawVersion,
                fw_version_code: targetVer.code,
                is_failtest: targetVer.isFailtest,
                file_name: fileName,
                state: 'FAILED',
                status: 'FAILED',
                progress_pct: 0,
                stalled: false,
                state_history: [{ state: 'FAILED', at: nowIso, reason: error.message }],
                error_reason: error.message,
                created_at: nowIso,
                updated_at: nowIso,
                timestamp_wib: nowWib
            }]);
        }
    }
});

app.http('ota-status', {
    methods: ['POST'],
    authLevel: 'function',
    handler: async (request, context) => {
        const container = getCosmosDlqContainer();
        if (!container) return { status: 500, jsonBody: { ok: false, error: 'COSMOS_ENDPOINT/COSMOS_KEY belum diatur' } };

        const body = await request.json().catch(() => null);
        const campaignId = String(body?.campaign_id || '').trim();
        const deviceId = String(body?.device_id || DEFAULT_TARGET_DEVICE).trim();
        const nextState = String(body?.state || '').trim();
        const reason = body?.alasan ?? body?.reason ?? null;
        const progressPct = Number.isFinite(Number(body?.progress_pct)) ? Number(body.progress_pct) : null;
        const nowIso = new Date().toISOString();

        if (!campaignId || !ALLOWED_OTA_STATES.has(nextState)) {
            return { status: 400, jsonBody: { ok: false, error: 'campaign_id atau state tidak valid' } };
        }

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
            created_at: nowIso,
            state_history: []
        };

        const allowedNext = ALLOWED_OTA_TRANSITIONS[current.state] || ALLOWED_OTA_STATES;
        if (current.state && !allowedNext.has(nextState)) {
            return {
                status: 409,
                jsonBody: {
                    ok: false,
                    id: docId,
                    current_state: current.state,
                    requested_state: nextState,
                    error: 'transisi_ota_tidak_valid'
                }
            };
        }

        const history = Array.isArray(current.state_history) ? current.state_history : [];
        history.push({ state: nextState, at: nowIso, reason: reason ? String(reason) : null });

        const updated = {
            ...current,
            state_sebelumnya: current.state || null,
            chunk_diterima: Number.isFinite(Number(body?.chunk_diterima)) ? Number(body.chunk_diterima) : (current.chunk_diterima ?? null),
            chunk_total: Number.isFinite(Number(body?.chunk_total)) ? Number(body.chunk_total) : (current.chunk_total ?? null),
            fw_version_berjalan: body?.fw_version_berjalan ?? body?.fw_version ?? current.fw_version_berjalan ?? null,
            fw_version_sasaran: body?.fw_version_sasaran ?? current.fw_version_sasaran ?? null,
            slot_aktif: body?.slot_aktif ?? current.slot_aktif ?? null,
            slot_sasaran: body?.slot_sasaran ?? current.slot_sasaran ?? null,
            state: nextState,
            status: nextState === 'CONFIRMED' ? 'SUCCEEDED' : nextState,
            progress_pct: progressPct ?? (nextState === 'CONFIRMED' || nextState === 'ROLLED_BACK' ? 100 : (current.progress_pct ?? 0)),
            stalled: false,
            error_reason: (nextState === 'FAILED' || nextState === 'ROLLED_BACK') ? (reason ? String(reason) : nextState) : null,
            state_history: history,
            updated_at: nowIso,
            timestamp_wib: getWibIsoString()
        };

        await container.items.upsert(updated);
        context.log(`[OTA-STATUS] ${docId} -> ${nextState}`);
        return { status: 200, jsonBody: { ok: true, id: docId, state: nextState } };
    }
});

app.timer('ota-watchdog', {
    schedule: '0 * * * * *',
    handler: async (myTimer, context) => {
        const container = getCosmosDlqContainer();
        if (!container) return;

        const { resources } = await container.items.query({
            query: 'SELECT * FROM c WHERE c.doc_type = "ota_campaign" AND (NOT IS_DEFINED(c.stalled) OR c.stalled = false)'
        }, { enableCrossPartitionQuery: true }).fetchAll();

        const nowMs = Date.now();
        for (const doc of resources || []) {
            if (!ACTIVE_STATES.has(doc.state)) continue;
            const limitS = doc.state === 'SELF_TEST'
                ? Number(doc.timeout_self_test_s || TIMEOUT_SELF_TEST_S)
                : Number(doc.timeout_unduh_s || TIMEOUT_UNDUH_S);
            const lastMs = Date.parse(doc.updated_at || doc.created_at || 0);
            if (lastMs > 0 && ((nowMs - lastMs) / 1000) > limitS) {
                const nowIso = new Date().toISOString();
                const updated = {
                    ...doc,
                    stalled: true,
                    status: 'STALLED',
                    state_history: [...(doc.state_history || []), { state: doc.state, at: nowIso, reason: 'timeout_stalled' }],
                    updated_at: nowIso,
                    timestamp_wib: getWibIsoString(new Date(nowMs))
                };
                await container.items.upsert(updated);
                context.log(`[OTA-WATCHDOG] Stalled: ${doc.id} di state ${doc.state}`);
            }
        }
    }
});
