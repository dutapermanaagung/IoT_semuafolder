set terminal pdfcairo enhanced font "Arial,10" size 13cm,8cm
set output sprintf("%s/inferensi.pdf", gbrdir)
set style data histogram
set style fill solid 0.8 border -1
set boxwidth 0.7
set ylabel "Frekuensi Prediksi"
set grid ytics
plot sprintf("%s/inferensi.dat", datdir) using 3:xtic(2) notitle