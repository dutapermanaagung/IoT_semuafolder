reset
# Masukan: dat/ota_timeline.dat
# Kolom: 1 y | 2 t_start_s | 3 t_end_s | 4 code | 5 "STATE"
load "gnuplot/umum.gp"
set terminal pdfcairo enhanced font "Helvetica,9" size 12cm,4.6cm
set output "gbr/ota_timeline.pdf"

set title "Timeline Status Kampanye OTA (esp32s3-device-01)" font "Helvetica,11"
set xlabel "Waktu sejak kampanye dimulai (s)"
set ylabel ""
set xrange [0:*]
set xtics autofreq
set yrange [0.4:1.6]
set ytics ("esp32s3-device-01" 1)
set grid xtics lc rgb "#E0E4E8" lw 0.8 dt 2

# Legenda rapi di bawah grafik (bebas tumpuk)
set key outside bottom center horizontal maxrows 2 font "Helvetica,7.5" samplen 1.2 spacing 1.3

set style fill solid 0.90 border lc rgb "#222222"

plot \
    "dat/ota_timeline.dat" using (($2+$3)/2):1:(($3-$2)/2):(0.24):($4==1 ? 1/0 : 1/0) notitle, \
    "" using ($4==1 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#7C6FA6" lw 0.7 title "OFFERED", \
    "" using ($4==2 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#265C91" lw 0.7 title "DOWNLOADING", \
    "" using ($4==3 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#D97706" lw 0.7 title "VERIFYING", \
    "" using ($4==4 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#0F766E" lw 0.7 title "READY\\_TO\\_BOOT", \
    "" using ($4==5 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#B91C1C" lw 0.7 title "REBOOTING", \
    "" using ($4==6 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#4F46E5" lw 0.7 title "SELF\\_TEST", \
    "" using ($4==7 ? ($2+$3)/2 : 1/0):1:(($3-$2)/2):(0.24) with boxxyerror lc rgb "#15803D" lw 0.7 title "CONFIRMED"

unset output
