#!/usr/bin/env bash
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "Penggunaan: ./jalankan.sh <tanggal_awal_ISO> <tanggal_akhir_ISO>"
  echo "Contoh:     ./jalankan.sh 2026-12-01 2026-12-20"
  exit 1
fi

AWAL="$1"
AKHIR="$2"
TGL_AKHIR=$(echo "$AKHIR" | tr -d '-')
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$(cd "$BASE_DIR/.." && pwd)/hasil"

mkdir -p "$BASE_DIR/dat" "$BASE_DIR/gbr" "$OUT_DIR"

echo "[1/5] Kueri, agregasi (.dat), statistik (stat.json), dan nilai.tex..."
python "$BASE_DIR/kueri_dan_stat.py" \
  --awal "$AWAL" \
  --akhir "$AKHIR" \
  --dat-dir "$BASE_DIR/dat" \
  --stat-out "$OUT_DIR/stat.json" \
  --tex-out "$BASE_DIR/nilai.tex"

echo "[2/5] Hitung SHA-256 stat.json..."
sha256sum "$OUT_DIR/stat.json" > "$OUT_DIR/stat.json.sha256"

echo "[3/5] Pembangkitan grafik gnuplot (pdfcairo)..."
DAT_DIR_WIN=$(cygpath -m "$BASE_DIR/dat")
GBR_DIR_WIN=$(cygpath -m "$BASE_DIR/gbr")

for gp in "$BASE_DIR"/gnuplot/*.gp; do
  gnuplot -e "datdir='$DAT_DIR_WIN'; gbrdir='$GBR_DIR_WIN'" "$gp"
done

echo "[4/5] Kompilasi LaTeX (tanpa shell-escape)..."
cd "$BASE_DIR"
pdflatex -interaction=nonstopmode -halt-on-error -no-shell-escape laporan.tex >/dev/null
pdflatex -interaction=nonstopmode -halt-on-error -no-shell-escape laporan.tex >/dev/null

mv "$BASE_DIR/laporan.pdf" "$OUT_DIR/laporan_${TGL_AKHIR}.pdf"

echo "[5/5] Hitung SHA-256 PDF akhir..."
sha256sum "$OUT_DIR/laporan_${TGL_AKHIR}.pdf" > "$OUT_DIR/laporan_${TGL_AKHIR}.pdf.sha256"

echo "Selesai: $OUT_DIR/laporan_${TGL_AKHIR}.pdf"