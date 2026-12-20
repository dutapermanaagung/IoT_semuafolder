set terminal pdfcairo enhanced font "Arial,10" size 14cm,8cm
set output sprintf("%s/penerimaan.pdf", gbrdir)
set style data histogram
set style histogram cluster gap 1
set style fill solid 0.8 border -1
set boxwidth 0.9
set xtics rotate by -30
set ylabel "Jumlah Pesan"
set grid ytics
plot sprintf("%s/penerimaan.dat", datdir) using 2:xtic(1) title "Diterima", \
     "" using 3 title "Ditolak"