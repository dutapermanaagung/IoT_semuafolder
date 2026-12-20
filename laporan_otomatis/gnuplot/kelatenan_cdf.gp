set terminal pdfcairo enhanced font "Arial,10" size 14cm,8cm
set output sprintf("%s/kelatenan_cdf.pdf", gbrdir)

set title "CDF Kelatenan Ujung ke Ujung"
set xlabel "Kelatenan (ms)"
set ylabel "Proporsi Kumulatif"
set grid ytics xtics lc rgb "#dddddd"
set yrange [0:1.05]
set key bottom right

plot sprintf("%s/kelatenan_cdf.dat", datdir) using 1:2 with lines lw 2 lc rgb "#1f77b4" title "CDF Empiris"