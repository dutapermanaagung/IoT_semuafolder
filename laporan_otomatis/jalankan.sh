#!/usr/bin/env bash
# Pemakaian: bash jalankan.sh <awal> <akhir>
# Contoh:    bash jalankan.sh 2026-12-01 2026-12-20
set -euo pipefail

AWAL="${1:?periode awal wajib diisi (YYYY-MM-DD)}"
AKHIR="${2:?periode akhir wajib diisi (YYYY-MM-DD)}"
KERJA="$(mktemp -d)"
trap 'rm -rf "$KERJA"' EXIT

# Gunakan python dari .venv jika ada, jika tidak pakai python Windows
if [[ -f ".venv/Scripts/python.exe" ]]; then
  PY=".venv/Scripts/python.exe"
elif [[ -f "../.venv/Scripts/python.exe" ]]; then
  PY="../.venv/Scripts/python.exe"
elif command -v python >/dev/null 2>&1; then
  PY="python"
else
  PY="python3"
fi

# Pastikan gnuplot terbaca jika terpasang di lokasi standar Windows
export PATH="$PATH:/c/Program Files/gnuplot/bin"

mkdir -p dat gbr hasil

"$PY" tools/agregasi.py --dari "$AWAL" --sampai "$AKHIR" --out-dir dat
"$PY" tools/statistik.py --in-dir dat --out hasil/stat_2.json
sha256sum hasil/stat_2.json > hasil/stat_2.json.sha256

for gp in gnuplot/*.gp; do
  if [[ "$(basename "$gp")" != "umum.gp" ]]; then
    gnuplot "$gp"
  fi
done

"$PY" tools/bangkit_nilai.py --stat hasil/stat_2.json --out nilai.tex

# Kompilasi LaTeX tanpa shell escape, dengan batas waktu 120 detik
for i in 1 2; do
  timeout 120 pdflatex -interaction=nonstopmode -no-shell-escape \
    -output-directory "$KERJA" templat/laporan.tex
done

OUT_PDF="hasil/laporan_$(date -u +%Y%m%d).pdf"
cp "$KERJA/laporan.pdf" "$OUT_PDF"
sha256sum "$OUT_PDF" >> hasil/laporan.sha256
echo "[OK] Selesai. Laporan: $OUT_PDF"
