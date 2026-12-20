#!/usr/bin/env python3
import argparse
import json
import math
import os
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone

GAS_LABELS_D2 = ["etanol", "etilena", "amonia", "asetaldehida", "aseton", "toluena"]


def fetch_json(url: str):
    with urllib.request.urlopen(url, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def parse_iso(ts: str) -> datetime:
    if ts.endswith("Z"):
        ts = ts[:-1] + "+00:00"
    return datetime.fromisoformat(ts)


def percentile(sorted_vals, p: float) -> float:
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * (p / 100.0)
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return float(sorted_vals[int(k)])
    return float(sorted_vals[f] * (c - k) + sorted_vals[c] * (k - f))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default=os.getenv("API_BASE_URL", "http://127.0.0.1:8081"))
    ap.add_argument("--awal", required=True)
    ap.add_argument("--akhir", required=True)
    ap.add_argument("--dat-dir", required=True)
    ap.add_argument("--stat-out", required=True)
    ap.add_argument("--tex-out", required=True)
    args = ap.parse_args()

    os.makedirs(args.dat_dir, exist_ok=True)
    os.makedirs(os.path.dirname(args.stat_out), exist_ok=True)

    t_awal = parse_iso(args.awal + "T00:00:00Z" if "T" not in args.awal else args.awal)
    t_akhir = parse_iso(args.akhir + "T23:59:59Z" if "T" not in args.akhir else args.akhir)

    # 1. Tarik data dari backend API Rust sesuai endpoint models.rs
    inferences = fetch_json(f"{args.api}/api/v1/telemetry/inference?include_synthetic=true&limit=5000")
    dead_letters = fetch_json(f"{args.api}/api/v1/dead-letter?limit=5000")
    devices = fetch_json(f"{args.api}/api/v1/devices")
    ota_statuses = fetch_json(f"{args.api}/api/v1/ota/status")
    health = fetch_json(f"{args.api}/api/v1/health/ingestion")

    # Filter rentang waktu & pisahkan synthetic
    valid_inf = []
    excluded_count = 0
    for rec in inferences:
        ts = parse_iso(rec["ts_effective"])
        if not (t_awal <= ts <= t_akhir):
            continue
        if rec.get("synthetic", False):
            excluded_count += 1
            continue
        valid_inf.append(rec)

    dl_filtered = [d for d in dead_letters if t_awal <= parse_iso(d["received_at"]) <= t_akhir]

    # 2. dat/penerimaan.dat (per jam)
    hourly_ok = defaultdict(int)
    hourly_dl = defaultdict(int)
    for rec in valid_inf:
        h = parse_iso(rec["ts_effective"]).strftime("%Y-%m-%dT%H:00")
        hourly_ok[h] += 1
    for d in dl_filtered:
        h = parse_iso(d["received_at"]).strftime("%Y-%m-%dT%H:00")
        hourly_dl[h] += 1
    all_hours = sorted(set(hourly_ok.keys()) | set(hourly_dl.keys()))
    with open(os.path.join(args.dat_dir, "penerimaan.dat"), "w", encoding="utf-8") as f:
        f.write("# jam diterima ditolak\n")
        for h in all_hours:
            f.write(f"{h} {hourly_ok[h]} {hourly_dl[h]}\n")

    # 3. dat/ketersediaan.dat
    with open(os.path.join(args.dat_dir, "ketersediaan.dat"), "w", encoding="utf-8") as f:
        f.write("# device_id online_pct\n")
        for dev in devices:
            pct = 100.0 if dev.get("status") == "online" else 0.0
            f.write(f"{dev['device_id']} {pct:.1f}\n")

    # 4. dat/inferensi.dat
    label_counts = Counter(rec["label"].lower() for rec in valid_inf)
    with open(os.path.join(args.dat_dir, "inferensi.dat"), "w", encoding="utf-8") as f:
        f.write("# label jumlah\n")
        for idx, gas in enumerate(GAS_LABELS_D2):
            f.write(f"{idx} {gas} {label_counts.get(gas, 0)}\n")

    # 5. dat/kelatenan_cdf.dat (konversi us -> ms)
    lat_ms = sorted(rec["latensi_inferensi_us"] / 1000.0 for rec in valid_inf)
    with open(os.path.join(args.dat_dir, "kelatenan_cdf.dat"), "w", encoding="utf-8") as f:
        f.write("# latensi_ms proporsi_kumulatif\n")
        n = len(lat_ms)
        for i, v in enumerate(lat_ms, 1):
            f.write(f"{v:.4f} {i / n:.6f}\n")

    # 6. dat/ota_timeline.dat
    state_code = {
        "IDLE": 0, "OFFERED": 1, "DOWNLOADING": 2, "VERIFYING": 3,
        "READY_TO_BOOT": 4, "REBOOTING": 5, "SELF_TEST": 6,
        "CONFIRMED": 7, "ROLLED_BACK": 8, "FAILED": 9,
    }
    ota_sorted = sorted(ota_statuses, key=lambda x: x["updated_at"])
    with open(os.path.join(args.dat_dir, "ota_timeline.dat"), "w", encoding="utf-8") as f:
        f.write("# idx device_id state_code progress_pct\n")
        for i, o in enumerate(ota_sorted, 1):
            code = state_code.get(o.get("state", "IDLE"), -1)
            f.write(f"{i} {o['device_id']} {code} {o.get('progress_pct', 0)}\n")

    # 7. Hitung statistik ringkas
    diterima = len(valid_inf)
    ditolak = len(dl_filtered)
    duplikat = int(health.get("deduplicated_count", 0))
    total_masuk = diterima + ditolak
    laju_tolak = (ditolak / total_masuk * 100.0) if total_masuk > 0 else 0.0

    ota_ok = sum(1 for o in ota_statuses if o.get("state") in ("CONFIRMED", "COMMITTED"))
    ota_fail = sum(1 for o in ota_statuses if o.get("state") == "FAILED")
    ota_rb = sum(1 for o in ota_statuses if o.get("state") in ("ROLLED_BACK", "ROLLBACK"))

    stat = {
        "periode_awal": args.awal,
        "periode_akhir": args.akhir,
        "waktu_bangkit": datetime.now(timezone.utc).isoformat(),
        "versi_pembangkit": "1.0.0",
        "jumlah_perangkat": len(devices),
        "baris_masuk": diterima,
        "baris_dikecualikan": excluded_count,
        "penerimaan": {
            "diterima": diterima,
            "ditolak": ditolak,
            "duplikat": duplikat,
            "laju_penolakan_pct": round(laju_tolak, 2),
        },
        "ketersediaan": {
            "persen_daring_rata2": round(
                (sum(1 for d in devices if d.get("status") == "online") / len(devices) * 100.0)
                if devices else 0.0,
                1,
            ),
            "episode_luring": sum(1 for d in devices if d.get("status") != "online"),
        },
        "latensi_ms": {
            "median": round(percentile(lat_ms, 50), 4),
            "p95": round(percentile(lat_ms, 95), 4),
            "maks": round(max(lat_ms) if lat_ms else 0.0, 4),
        },
        "ota": {
            "sasaran": len(ota_statuses),
            "berhasil": ota_ok,
            "gagal": ota_fail,
            "rollback": ota_rb,
        },
        "inferensi_per_label": dict(label_counts),
    }

    with open(args.stat_out, "w", encoding="utf-8") as f:
        json.dump(stat, f, indent=2)

    # Hitung hash untuk nilai.tex (placeholder jika belum di-sha256sum di jalankan.sh)
    import hashlib
    with open(args.stat_out, "rb") as f:
        stat_hash = hashlib.sha256(f.read()).hexdigest()

    tex = f"""% DIBANGKITKAN OTOMATIS OLEH kueri_dan_stat.py — JANGAN DIEDIT MANUAL
\\newcommand{{\\PeriodeAwal}}{{{stat['periode_awal']}}}
\\newcommand{{\\PeriodeAkhir}}{{{stat['periode_akhir']}}}
\\newcommand{{\\WaktuBangkit}}{{{stat['waktu_bangkit']}}}
\\newcommand{{\\VersiPembangkit}}{{{stat['versi_pembangkit']}}}
\\newcommand{{\\JumlahPerangkat}}{{{stat['jumlah_perangkat']}}}
\\newcommand{{\\BarisMasuk}}{{{stat['baris_masuk']}}}
\\newcommand{{\\BarisDikecualikan}}{{{stat['baris_dikecualikan']}}}
\\newcommand{{\\HashStatJson}}{{{stat_hash}}}
\\newcommand{{\\PesanDiterima}}{{{stat['penerimaan']['diterima']}}}
\\newcommand{{\\PesanDitolak}}{{{stat['penerimaan']['ditolak']}}}
\\newcommand{{\\PesanDuplikat}}{{{stat['penerimaan']['duplikat']}}}
\\newcommand{{\\LajuPenolakan}}{{{stat['penerimaan']['laju_penolakan_pct']}\\%}}
\\newcommand{{\\PersenDaring}}{{{stat['ketersediaan']['persen_daring_rata2']}\\%}}
\\newcommand{{\\JumlahEpisodeLuring}}{{{stat['ketersediaan']['episode_luring']}}}
\\newcommand{{\\LatensiMedian}}{{{stat['latensi_ms']['median']}}}
\\newcommand{{\\LatensiPsembilanlima}}{{{stat['latensi_ms']['p95']}}}
\\newcommand{{\\LatensiMaks}}{{{stat['latensi_ms']['maks']}}}
\\newcommand{{\\OtaSasaran}}{{{stat['ota']['sasaran']}}}
\\newcommand{{\\OtaBerhasil}}{{{stat['ota']['berhasil']}}}
\\newcommand{{\\OtaGagal}}{{{stat['ota']['gagal']}}}
\\newcommand{{\\OtaRollback}}{{{stat['ota']['rollback']}}}
\\newcommand{{\\NamaUjiStatistik}}{{Belum berlaku (1 perangkat)}}
\\newcommand{{\\NilaiStatUji}}{{--}}
\\newcommand{{\\NilaiPvalue}}{{--}}
\\newcommand{{\\UkuranEfek}}{{--}}
\\newcommand{{\\SelangKepercayaan}}{{--}}
"""
    with open(args.tex_out, "w", encoding="utf-8") as f:
        f.write(tex)

    print("Berhasil membangkitkan .dat, stat.json, dan nilai.tex")


if __name__ == "__main__":
    main()