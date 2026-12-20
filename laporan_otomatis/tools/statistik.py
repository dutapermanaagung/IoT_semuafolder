import argparse
import json
import os
import statistics
from collections import Counter


def percentile(sorted_vals, p: float):
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * (p / 100.0)
    f = int(k)
    c = min(f + 1, len(sorted_vals) - 1)
    if f == c:
        return sorted_vals[f]
    return sorted_vals[f] * (c - k) + sorted_vals[c] * (k - f)


def read_latensi_dat(path: str):
    vals = []
    if not os.path.exists(path):
        return vals
    with open(path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#"):
                continue
            parts = line.split()
            if len(parts) >= 2:
                try:
                    vals.append(float(parts[1]))
                except ValueError:
                    pass
    vals.sort()
    return vals


def main():
    parser = argparse.ArgumentParser(description="Hitung statistik M7 dari snapshot_2.json")
    parser.add_argument("--in-dir", default=".", help="Direktori input snapshot_2.json & latensi.dat")
    parser.add_argument("--out", default=None, help="Path output stat_2.json")
    args = parser.parse_args()

    snap_path = os.path.join(args.in_dir, "snapshot_2.json")
    lat_path = os.path.join(args.in_dir, "latensi.dat")
    out_path = args.out or os.path.join(args.in_dir, "stat_2.json")

    with open(snap_path, "r", encoding="utf-8") as f:
        snap = json.load(f)

    meta = snap.get("meta", {})
    telemetry = snap.get("telemetry", [])
    dead_letters = snap.get("dead_letters", [])
    health = snap.get("health", {})
    ota_status = snap.get("ota_status", [])

    # 1. Kesehatan penerimaan (selaraskan & transparan)
    diterima_filtered = len(telemetry)
    diterima_health = health.get("accepted_count")
    diterima = diterima_health if diterima_health is not None else diterima_filtered

    ditolak_health = health.get("dead_letter_count")
    ditolak = ditolak_health if ditolak_health is not None else len(dead_letters)
    duplikat = health.get("duplicate_count", 0)

    total_upaya = diterima + ditolak
    laju_penolakan = (ditolak / total_upaya * 100.0) if total_upaya > 0 else 0.0

    err_codes = Counter()
    for dl in dead_letters:
        code = dl.get("error_code") or dl.get("code") or "UNKNOWN"
        err_codes[str(code)] += 1

    # 2. Ketersediaan & identitas perangkat
    devices = sorted({str(r.get("device_id") or "unknown") for r in telemetry})
    modes = sorted({str(r.get("mode") or "unknown") for r in telemetry})
    firmwares = sorted({str(r.get("firmware_version") or r.get("fw_version") or "unknown") for r in telemetry})
    models = sorted({str(r.get("model_version") or "unknown") for r in telemetry})

    # 3. Sebaran inferensi
    label_counts = Counter()
    for r in telemetry:
        lbl = r.get("label") or r.get("predicted_label") or r.get("class") or "unknown"
        label_counts[str(lbl)] += 1

    # 4. Latensi inferensi
    lats = read_latensi_dat(lat_path)
    lat_stat = {
        "n": len(lats),
        "min_ms": round(min(lats), 4) if lats else 0.0,
        "median_ms": round(statistics.median(lats), 4) if lats else 0.0,
        "mean_ms": round(statistics.mean(lats), 4) if lats else 0.0,
        "p95_ms": round(percentile(lats, 95), 4) if lats else 0.0,
        "max_ms": round(max(lats), 4) if lats else 0.0,
    }

    # 5. Kampanye OTA (lengkap semua status)
    ota_counts = Counter()
    for item in ota_status:
        st = str(item.get("state") or item.get("status") or "UNKNOWN").strip().upper()
        ota_counts[st] += 1

    berhasil = sum(ota_counts[k] for k in ("CONFIRMED", "COMMITTED", "SUCCESS", "SUCCEEDED"))
    gagal = ota_counts["FAILED"]
    rollback = ota_counts["ROLLED_BACK"] + ota_counts["ROLLBACK"]
    offered = ota_counts["OFFERED"] + ota_counts["PENDING"]
    stalled = ota_counts["STALLED"]

    # 6. Catatan pembandingan antarperangkat
    catatan_perangkat = (
        f"Uji beda statistik antarperangkat belum dapat dijalankan karena hanya {len(devices)} perangkat aktif "
        f"({', '.join(devices)})."
        if len(devices) < 2
        else f"Terdapat {len(devices)} perangkat aktif untuk pembandingan: {', '.join(devices)}."
    )

    stat = {
        "meta": {
            "periode_dari": meta.get("periode_dari", ""),
            "periode_sampai": meta.get("periode_sampai", ""),
            "baris_mentah": meta.get("baris_mentah", 0),
            "baris_dipakai": diterima_filtered,
            "dikecualikan_synthetic": meta.get("dikecualikan_synthetic", 0),
            "dikecualikan_periode": meta.get("dikecualikan_periode", 0),
        },
        "kesehatan_penerimaan": {
            "diterima": diterima,
            "diterima_filtered": diterima_filtered,
            "diterima_health_kumulatif": diterima_health,
            "ditolak": ditolak,
            "duplikat": duplikat,
            "laju_penolakan_persen": round(laju_penolakan, 2),
            "kode_galat": dict(err_codes),
        },
        "ketersediaan_perangkat": {
            "daftar_perangkat": devices,
            "mode": modes,
            "firmware": firmwares,
            "model": models,
        },
        "sebaran_inferensi": dict(label_counts.most_common()),
        "latensi": lat_stat,
        "ota": {
            "total_catatan": len(ota_status),
            "offered": offered,
            "stalled": stalled,
            "berhasil": berhasil,
            "gagal": gagal,
            "rollback": rollback,
            "rincian_status": dict(ota_counts),
        },
        "perbandingan_antarperangkat": catatan_perangkat,
    }

    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(stat, f, indent=2, ensure_ascii=False)

    print(f"[OK] stat_2.json berhasil diperbarui: {out_path}")


if __name__ == "__main__":
    main()
