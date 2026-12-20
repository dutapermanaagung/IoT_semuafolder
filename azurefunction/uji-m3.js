const { Client } = require('azure-iot-device');
const { Mqtt } = require('azure-iot-device-mqtt');
const { Message } = require('azure-iot-device');

const DEVICE_CONN_STR = process.env.IOTHUB_DEVICE_CONNECTION_STRING || 'HostName=...;DeviceId=esp32s3-device-01;SharedAccessKey=...';

const payloads = [
    {
        nama: '1. Valid (telemetry/inference)',
        topic: 'telemetry/inference',
        body: {
            schema_version: '1.0',
            device_id: 'esp32s3-device-01',
            msg_id: 'msg-uji-001',
            ts: '2026-12-17T14:00:00Z',
            ts_sync: true,
            uptime_ms: 125000,
            fw_version: '1.0.0',
            mode: 'live',
            synthetic: false,
            topic: 'telemetry/inference',
            label: 'etanol',
            label_idx: 0,
            skor: [0.92, 0.03, 0.02, 0.01, 0.01, 0.01],
            latensi_inferensi_us: 4500
        }
    },
    {
        nama: '2. Duplikat (msg_id sama: msg-uji-001)',
        topic: 'telemetry/inference',
        body: {
            schema_version: '1.0',
            device_id: 'esp32s3-device-01',
            msg_id: 'msg-uji-001',
            ts: '2026-12-17T14:00:00Z',
            ts_sync: true,
            uptime_ms: 125000,
            fw_version: '1.0.0',
            mode: 'live',
            synthetic: false,
            topic: 'telemetry/inference',
            label: 'etanol',
            label_idx: 0,
            skor: [0.92, 0.03, 0.02, 0.01, 0.01, 0.01],
            latensi_inferensi_us: 4500
        }
    },
    {
        nama: '3. Tidak valid: skor salah panjang (tipe_salah:skor)',
        topic: 'telemetry/inference',
        body: {
            schema_version: '1.0',
            device_id: 'esp32s3-device-01',
            msg_id: 'msg-uji-002',
            ts: '2026-12-17T14:00:05Z',
            ts_sync: true,
            uptime_ms: 130000,
            fw_version: '1.0.0',
            mode: 'live',
            synthetic: false,
            topic: 'telemetry/inference',
            label: 'etanol',
            label_idx: 0,
            skor: [0.92, 0.08]
        }
    },
    {
        nama: '4. Tidak valid: schema_version 0.9 (versi_tidak_dikenal)',
        topic: 'telemetry/inference',
        body: {
            schema_version: '0.9',
            device_id: 'esp32s3-device-01',
            msg_id: 'msg-uji-003',
            ts: '2026-12-17T14:00:10Z',
            ts_sync: true,
            uptime_ms: 135000,
            fw_version: '1.0.0',
            mode: 'live',
            synthetic: false,
            topic: 'telemetry/inference',
            label: 'etanol',
            label_idx: 0,
            skor: [0.92, 0.03, 0.02, 0.01, 0.01, 0.01]
        }
    }
];

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function run() {
    const client = Client.fromConnectionString(DEVICE_CONN_STR, Mqtt);
    await client.open();
    console.log('Terhubung ke IoT Hub.');

    for (const item of payloads) {
        const msg = new Message(JSON.stringify(item.body));
        msg.contentType = 'application/json';
        msg.contentEncoding = 'utf-8';
        msg.properties.add('topic_category', item.topic);
        msg.properties.add('topic', item.topic);

        await client.sendEvent(msg);
        console.log('Terkirim:', item.nama, '| msg_id:', item.body.msg_id);
        await sleep(1500);
    }

    await client.close();
    console.log('Selesai mengirim semua pesan uji.');
}

run().catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
});
