import argparse
import hashlib
import json
import os


def escape_tex(text: str) -> str:
    s = str(text)
    replacements = {
        "\\": r"\textbackslash{}",
        "&": r"\&",
        "%": r"\%",
        "$": r"\$",
        "#": r"\#",
        "_": r"\_",
        "{": r"\{",
        "}": r"\}",
        "~": r"\textasciitilde{}",
        "^": r"\textasciicircum{}",
    }
    for k, v in replacements.items():
        s = s.replace(k, v)
    return s


def fmt_koma(val, decimals: int = 3) -> str:
    if isinstance(val, float):
        return f"{val:.{decimals}f}".replace(".", ",")
    return str(val)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    parser = argparse.ArgumentParser(description="Bangkitkan nilai.tex dari stat_2.json")
    parser.add_argument("--stat", default="stat_2.json", help="Path input stat_2.json")
    parser.add_argument("--out", default="nilai.tex", help="Path output nilai.tex")
    args = parser.parse_args()

    with open(args.stat, "r", encoding="utf-8") as f:
        stat = json.load(f)

    checksum = sha256_file(args.stat)
    meta = stat.get("meta", {})
    kp = stat.get("kesehatan_penerimaan", {})
    lat = stat.get("latensi", {})
    ota = stat.get("ota", {})
    dev = stat.get("ketersediaan_perangkat", {})

    lines = [
        "% Berkas dibangkitkan otomatis oleh bangkit_nilai_2.py",
        f"% Sumber: {os.path.basename(args.stat)} (SHA-256: {checksum})",
        f"\\newcommand{{\\statChecksum}}{{{escape_tex(checksum)}}}",
        f"\\newcommand{{\\statPeriodeDari}}{{{escape_tex(meta.get('periode_dari', ''))}}}",
        f"\\newcommand{{\\statPeriodeSampai}}{{{escape_tex(meta.get('periode_sampai', ''))}}}",
        f"\\newcommand{{\\statBarisMentah}}{{{meta.get('baris_mentah', 0)}}}",
        f"\\newcommand{{\\statBarisDipakai}}{{{meta.get('baris_dipakai', 0)}}}",
        f"\\newcommand{{\\statBuangSynthetic}}{{{meta.get('dikecualikan_synthetic', 0)}}}",
        f"\\newcommand{{\\statBuangPeriode}}{{{meta.get('dikecualikan_periode', 0)}}}",
        f"\\newcommand{{\\statDiterima}}{{{kp.get('diterima', 0)}}}",
        f"\\newcommand{{\\statDiterimaFiltered}}{{{kp.get('diterima_filtered', 0)}}}",
        f"\\newcommand{{\\statDiterimaHealth}}{{{kp.get('diterima_health_kumulatif') if kp.get('diterima_health_kumulatif') is not None else '-'}}}",
        f"\\newcommand{{\\statDitolak}}{{{kp.get('ditolak', 0)}}}",
        f"\\newcommand{{\\statDuplikat}}{{{kp.get('duplikat', 0)}}}",
        f"\\newcommand{{\\statLajuTolak}}{{{fmt_koma(kp.get('laju_penolakan_persen', 0.0), 2)}}}",
        f"\\newcommand{{\\statLatMin}}{{{fmt_koma(lat.get('min_ms', 0.0), 3)}}}",
        f"\\newcommand{{\\statLatMedian}}{{{fmt_koma(lat.get('median_ms', 0.0), 3)}}}",
        f"\\newcommand{{\\statLatMean}}{{{fmt_koma(lat.get('mean_ms', 0.0), 3)}}}",
        f"\\newcommand{{\\statLatPsembilanlima}}{{{fmt_koma(lat.get('p95_ms', 0.0), 3)}}}",
        f"\\newcommand{{\\statLatMax}}{{{fmt_koma(lat.get('max_ms', 0.0), 3)}}}",
        f"\\newcommand{{\\statOtaTotal}}{{{ota.get('total_catatan', 0)}}}",
        f"\\newcommand{{\\statOtaOffered}}{{{ota.get('offered', 0)}}}",
        f"\\newcommand{{\\statOtaStalled}}{{{ota.get('stalled', 0)}}}",
        f"\\newcommand{{\\statOtaBerhasil}}{{{ota.get('berhasil', 0)}}}",
        f"\\newcommand{{\\statOtaGagal}}{{{ota.get('gagal', 0)}}}",
        f"\\newcommand{{\\statOtaRollback}}{{{ota.get('rollback', 0)}}}",
        f"\\newcommand{{\\statPerangkat}}{{{escape_tex(', '.join(dev.get('daftar_perangkat', [])))}}}",
        f"\\newcommand{{\\statCatatanPerangkat}}{{{escape_tex(stat.get('perbandingan_antarperangkat', ''))}}}",
    ]

    with open(args.out, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")

    print(f"[OK] {args.out} berhasil dibuat (SHA-256: {checksum[:12]}...)")


if __name__ == "__main__":
    main()
