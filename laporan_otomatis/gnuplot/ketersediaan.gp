set terminal pdfcairo enhanced font "Arial,10" size 12cm,7cm
set output sprintf("%s/ketersediaan.pdf", gbrdir)
set style data histogram
set style fill solid 0.8 border -1
set boxwidth 0.6
set yrange [0:110]
set ylabel "Ketersediaan (%)"
set grid ytics
plot sprintf("%s/ketersediaan.dat", datdir) using 2:xtic(1) notitle