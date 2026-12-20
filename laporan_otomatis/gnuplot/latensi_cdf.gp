reset
# Masukan: dat/latensi_cdf.dat (kolom 1: latensi_ms, kolom 2: proporsi_kumulatif)
load "gnuplot/umum.gp"
set output "gbr/latensi_cdf.pdf"

# Hitung statistik otomatis dari file .dat
stats "dat/latensi_cdf.dat" using 1 nooutput
n_samp = STATS_records
v_med  = STATS_median
v_max  = STATS_max

# Cari nilai p95 presisi dari kolom 2 (proporsi kumulatif >= 0.95)
stats "dat/latensi_cdf.dat" using ($2 >= 0.95 ? $1 : 1/0) nooutput
v_p95  = STATS_min

set title sprintf("CDF Latensi Inferensi (n = %d sampel valid)", n_samp) font "Helvetica,11"
set xlabel "Latensi inferensi (ms)"
set ylabel "Proporsi kumulatif"

# Kunci sumbu X ke rentang utama agar kurva tidak tergencet outlier 4.500 ms
set xrange [0.33:0.42]
set xtics 0.015
set yrange [0:1.05]
set ytics 0.2
set grid xtics ytics lc rgb "#E0E4E8" lw 0.8 dt 2
set key bottom right box opaque font "Helvetica,8"

# Garis vertikal penanda median dan p95 (v_max tetap tercatat di legenda)
set arrow from v_med, 0 to v_med, 1 nohead lc rgb "#185636" lw 1.4 dt 2
set arrow from v_p95, 0 to v_p95, 1 nohead lc rgb "#964800" lw 1.4 dt 4

# Plot CDF + entri legenda otomatis
plot \
    "dat/latensi_cdf.dat" using 1:2 ls 1 lw 2.2 with steps title "CDF empiris", \
    NaN with lines lc rgb "#185636" lw 1.4 dt 2 title sprintf("Median = %.3f ms", v_med), \
    NaN with lines lc rgb "#964800" lw 1.4 dt 4 title sprintf("P95 = %.3f ms", v_p95), \
    NaN with lines lc rgb "#842020" lw 1.4 dt 3 title sprintf("Max = %.3f ms (outlier)", v_max)

unset output
