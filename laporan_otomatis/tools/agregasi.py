import argparse
import datetime as dt
import json
import os
from collections import Counter

from azure.cosmos import CosmosClient


def parse_any_ts(val):
    if val is None:
        return None
    if isinstance(val, (int, float)):
        raw = int(val)
        if raw <= 0:
            return None
        if raw > 1_000_000_000_000:
            return dt.datetime.fromtimestamp(raw / 1000.0, tz=dt.timezone.utc)
        return dt.datetime.fromtimestamp(raw, tz=dt.timezone.utc)
    if isinstance(val, str):
        try:
            s = val.strip().replace("Z", "+00:00")
            parsed = dt.datetime.fromisoformat(s)
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=dt.timezone.utc)
            return parsed
        except Exception:
            return None
    return None


def map_ota_state(raw_state: str):
    s = (raw_state or "UNKNOWN").strip().upper()
    state_code_map = {
        "IDLE": 0,
        "AVAILABLE": 1,
        "OFFERED": 1,
        "PENDING": 1,
        "DOWNLOADING": 2,
        "VERIFYING": 3,
        "VERIFYING_SHA256": 3,
        "FLASHING": 3,
        "READY_TO_BOOT": 4,
        "REBOOTING": 5,
        "SELF_TEST": 6,
        "PENDING_VERIFY": 6,
        "CONFIRMED": 7,
        "COMMITTED": 7,
        "SUCCESS": 7,
        "SUCCEEDED": 7,
        "STALLED": 8,
        "FAILED": 9,
        "ROLLED_BACK": 10,
        "ROLLBACK": 10,
    }
    return s, state_code_map.get(s, 0)


def is_dummy_ota(doc: dict) -> bool:
    doc_id = str(doc.get("id", "")).lower()
    camp_id = str(doc.get("campaign_id", "")).lower()
    return (
        doc_id.startswith("ota-dummy-")
        or camp_id.startswith("ota-dummy-")
        or camp_id in ("ota-dummy-ok-01", "ota-dummy-rb-01")
    )


def normalize_inference(doc: dict):
    nested = doc.get("data") if isinstance(doc.get("data"), dict) else None
    if nested is None and isinstance(doc.get("payload"), dict):
        nested = doc.get("payload")
    src = nested or doc

    label = src.get("label") or doc.get("label") or "unknown"
    lat_us = src.get("latensi_inferensi_us") or doc.get("latensi_inferensi_us")
    lat_ms = src.get("latency_ms") or doc.get("latency_ms")
    if lat_ms is None and isinstance(lat_us, (int, float)):
        lat_ms = float(lat_us) / 1000.0

    ts_dt = (
        parse_any_ts(doc.get("ts_effective"))
        or parse_any_ts(doc.get("timestamp"))
        or parse_any_ts(doc.get("ts_device"))
        or parse_any_ts(doc.get("received_at"))
        or parse_any_ts(doc.get("ts"))
    )

    return {
        "id": doc.get("id", "unknown"),
        "device_id": doc.get("device_id", "esp32s3-device-01"),
        "mode": doc.get("mode", "replay"),
        "fw_version": doc.get("fw_version", "v1.0.0"),
        "model_version": src.get("model_id") or doc.get("model_version") or "P2-v1",
        "label": str(label).strip().lower(),
        "synthetic": bool(doc.get("synthetic", False)),
        "latency_ms": float(lat_ms) if isinstance(lat_ms, (int, float)) else None,
        "timestamp": ts_dt.isoformat() if ts_dt else None,
        "_ts_dt": ts_dt,
    }


def write_ota_timeline(ota_items, path_out: str):
    print(f"[DEBUG OTA] Total dokumen OTA asli (non-dummy): {len(ota_items)}")
    for d in ota_items:
        hist = d.get("state_history")
        print(
            f"  - id={d.get('id')} | campaign_id={d.get('campaign_id')} | "
            f"doc_type={d.get('doc_type')} | state={d.get('state')} | "
            f"status={d.get('status')} | history_len={len(hist) if isinstance(hist, list) else 0}"
        )

    # Prioritaskan kampanye SUCCEEDED asli terbaru yang memiliki state_history lengkap
    kandidat = [
        d for d in ota_items
        if not is_dummy_ota(d)
        and str(d.get("campaign_id", "")).lower() != "none"
        and isinstance(d.get("state_history"), list)
        and len(d.get("state_history")) > 0
    ]
    sukses = [
        d for d in kandidat
        if str(d.get("status", "")).upper() == "SUCCEEDED"
        or str(d.get("state", "")).upper() in ("CONFIRMED", "COMMITTED", "SUCCEEDED")
    ]
    pool = sukses if sukses else kandidat

    with open(path_out, "w", encoding="utf-8") as f:
        if not pool:
            print("[WARN OTA] Tidak ada kampanye OTA non-dummy dengan state_history terisi!")
            f.write("# y t_start_s t_end_s code state\n")
            return

        pilih = sorted(
            pool,
            key=lambda x: str(x.get("created_at") or x.get("updated_at") or ""),
        )[-1]
        print(f"[OK OTA] Dipilih untuk grafik: {pilih.get('campaign_id')} ({pilih.get('status')})")
        hist = pilih["state_history"]

        # Gabungkan entri berurutan dengan state yang sama
        bersih = []
        for h in hist:
            st_name, st_code = map_ota_state(h.get("state"))
            ts = parse_any_ts(h.get("at"))
            if ts is None:
                continue
            if not bersih or bersih[-1][0] != st_name:
                bersih.append((st_name, st_code, ts))

        f.write(f"# campaign_id: {pilih.get('campaign_id')} ({pilih.get('status')})\n")
        f.write("# y t_start_s t_end_s code state\n")
        if not bersih:
            return

        t0 = bersih[0][2]
        for i, (st_name, st_code, ts_start) in enumerate(bersih):
            s_val = (ts_start - t0).total_seconds()
            if i + 1 < len(bersih):
                e_val = (bersih[i + 1][2] - t0).total_seconds()
            else:
                e_val = s_val + 1.0  # lebar visual 1s untuk state akhir
            if e_val <= s_val:
                e_val = s_val + 0.2
            f.write(f'1 {s_val:.3f} {e_val:.3f} {st_code} "{st_name}"\n')


def main():
    parser = argparse.ArgumentParser(description="Agregasi data M7 langsung dari Azure Cosmos DB")
    parser.add_argument("--dari", default="2026-12-01", help="Tanggal awal YYYY-MM-DD")
    parser.add_argument("--sampai", default="2026-12-20", help="Tanggal akhir YYYY-MM-DD")
    parser.add_argument("--database", default=os.getenv("COSMOS_DATABASE", "IoTDatabase"))
    parser.add_argument("--container", default=os.getenv("COSMOS_CONTAINER", "TelemetryData"))
    parser.add_argument(
        "--dl-container", default=os.getenv("COSMOS_DEAD_LETTER_CONTAINER", "DeadLetterData")
    )
    parser.add_argument("--out-dir", default="dat", help="Direktori output file .dat & snapshot")
    args = parser.parse_args()

    endpoint = os.getenv("COSMOS_ENDPOINT", "").strip()
    key = os.getenv("COSMOS_KEY", "").strip()
    if not endpoint or not key:
        raise SystemExit(
            "[ERROR] Environment variable COSMOS_ENDPOINT atau COSMOS_KEY belum diset di terminal."
        )

    os.makedirs(args.out_dir, exist_ok=True)
    t_start = dt.datetime.fromisoformat(f"{args.dari}T00:00:00+00:00")
    t_end = dt.datetime.fromisoformat(f"{args.sampai}T23:59:59+00:00")

    print(
        f"[INFO] Menghubungkan ke Cosmos DB: {args.database} "
        f"({args.container}, {args.dl_container})..."
    )
    client = CosmosClient(endpoint, credential=key)
    db = client.get_database_client(args.database)
    tel_container = db.get_container_client(args.container)
    dl_container = db.get_container_client(args.dl_container)

    # 1. Tarik inferensi dari TelemetryData
    q_inf = (
        "SELECT * FROM c WHERE "
        "(c.doc_type = 'inference' OR c.data.tugas = 'klasifikasi' OR "
        "c.data.topic = 'telemetry/inference' OR IS_DEFINED(c.data.label) OR IS_DEFINED(c.label))"
    )
    raw_tel = list(tel_container.query_items(query=q_inf, enable_cross_partition_query=True))

    filtered_tel = []
    excluded_synthetic = 0
    excluded_period = 0

    for doc in raw_tel:
        rec = normalize_inference(doc)
        if rec["synthetic"]:
            excluded_synthetic += 1
            continue
        ts_dt = rec.pop("_ts_dt")
        if ts_dt is not None and not (t_start <= ts_dt <= t_end):
            excluded_period += 1
            continue
        filtered_tel.append(rec)

    # 2. Tarik Dead Letter & pisahkan dokumen OTA
    all_dl_raw = list(
        dl_container.query_items(query="SELECT * FROM c", enable_cross_partition_query=True)
    )
    dl_items = []
    ota_from_dl = []
    for d in all_dl_raw:
        doc_id = str(d.get("id", ""))
        doc_type = str(d.get("doc_type", "")).lower()
        if (
            doc_type in ("ota_campaign", "ota_status")
            or doc_id.startswith("ota-")
            or "state_history" in d
        ):
            ota_from_dl.append(d)
        else:
            dl_items.append(d)

    legacy_dl = list(
        tel_container.query_items(
            query="SELECT * FROM c WHERE c.doc_type = 'dead_letter'",
            enable_cross_partition_query=True,
        )
    )
    seen_dl = {d.get("id") for d in dl_items}
    for d in legacy_dl:
        if d.get("id") not in seen_dl:
            dl_items.append(d)

    # 3. Tarik OTA Status (gabung dari DeadLetterData + TelemetryData, kecualikan dummy)
    q_ota = (
        "SELECT * FROM c WHERE "
        "CONTAINS(c.id, 'ota-') OR c.doc_type = 'ota_status' OR c.doc_type = 'ota_campaign'"
    )
    ota_from_tel = list(tel_container.query_items(query=q_ota, enable_cross_partition_query=True))

    seen_ota = set()
    ota_items = []
    excluded_dummy_ota = 0
    for d in ota_from_dl + ota_from_tel:
        oid = d.get("id")
        if oid in seen_ota:
            continue
        seen_ota.add(oid)
        if is_dummy_ota(d):
            excluded_dummy_ota += 1
            continue
        ota_items.append(d)

    health_obj = {
        "accepted_count": len(filtered_tel),
        "dead_letter_count": len(dl_items),
        "duplicate_count": 0,
    }

    # Simpan snapshot_2.json
    snapshot = {
        "meta": {
            "periode_dari": args.dari,
            "periode_sampai": args.sampai,
            "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(),
            "baris_mentah": len(raw_tel),
            "baris_dipakai": len(filtered_tel),
            "dikecualikan_synthetic": excluded_synthetic,
            "dikecualikan_periode": excluded_period,
            "dikecualikan_ota_dummy": excluded_dummy_ota,
            "sumber": "cosmos_db_langsung",
        },
        "telemetry": filtered_tel,
        "dead_letters": dl_items,
        "health": health_obj,
        "ota_status": ota_items,
    }
    with open(os.path.join(args.out_dir, "snapshot_2.json"), "w", encoding="utf-8") as f:
        json.dump(snapshot, f, indent=2, ensure_ascii=False)

    # Simpan latensi.dat & latensi_cdf.dat
    latencies = sorted(r["latency_ms"] for r in filtered_tel if r["latency_ms"] is not None)
    with open(os.path.join(args.out_dir, "latensi.dat"), "w", encoding="utf-8") as f:
        f.write("# index latency_ms\n")
        for i, v in enumerate(latencies, start=1):
            f.write(f"{i} {v:.4f}\n")

    with open(os.path.join(args.out_dir, "latensi_cdf.dat"), "w", encoding="utf-8") as f:
        f.write("# latency_ms cdf\n")
        n = len(latencies)
        if n > 0:
            for i, v in enumerate(latencies, start=1):
                f.write(f"{v:.4f} {i / n:.6f}\n")

    # Simpan sebaran_label.dat
    label_counter = Counter(r["label"] for r in filtered_tel)
    with open(os.path.join(args.out_dir, "sebaran_label.dat"), "w", encoding="utf-8") as f:
        f.write("# label count\n")
        for lbl, cnt in label_counter.most_common():
            f.write(f"{lbl} {cnt}\n")

    # Simpan ota_timeline.dat dari state_history kampanye asli terbaru
    write_ota_timeline(ota_items, os.path.join(args.out_dir, "ota_timeline.dat"))

    print(
        f"[OK] Tarik langsung Cosmos DB selesai: {len(filtered_tel)} baris dipakai "
        f"(buang synthetic={excluded_synthetic}, periode={excluded_period}), "
        f"{len(dl_items)} dead-letter, {len(ota_items)} catatan OTA asli "
        f"(buang dummy={excluded_dummy_ota})."
    )


if __name__ == "__main__":
    main()
