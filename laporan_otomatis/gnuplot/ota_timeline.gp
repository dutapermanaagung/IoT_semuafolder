set terminal pdfcairo enhanced font "Arial,10" size 13cm,7cm
set output sprintf("%s/ota_timeline.pdf", gbrdir)
set xlabel "Urutan Pembaruan Status"
set ylabel "Kode State OTA (0-9)"
set yrange [-0.5:9.5]
set ytics ("IDLE" 0, "OFFERED" 1, "DOWNLOADING" 2, "VERIFYING" 3, "READY" 4, "REBOOT" 5, "SELF_TEST" 6, "CONFIRMED" 7, "ROLLED_BACK" 8, "FAILED" 9)
set grid ytics xtics
plot sprintf("%s/ota_timeline.dat", datdir) using 1:3 with linespoints lw 2 pt 7 title "Transisi State"