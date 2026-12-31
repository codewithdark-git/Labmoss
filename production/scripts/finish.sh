#!/bin/sh
# usage: finish.sh <cut> <output name>   joins out/parts/<cut>-*.mp4, adds the mix at -14 LUFS
set -e; cut=$1; out=renders/$2; cd "$(dirname "$0")/.."
ls out/parts/$cut-????.mp4 | sed "s|out/parts/\(.*\)|file 'parts/\1'|" > out/$cut.txt
m=$(ffmpeg -hide_banner -nostats -i audio/mix-$cut.wav -af loudnorm=I=-14:TP=-1.2:LRA=11:print_format=json -f null - 2>&1 | sed -n '/{/,/}/p')
v() { echo "$m" | sed -n "s/.*\"$1\" : \"\(.*\)\".*/\1/p"; }
ffmpeg -v error -y -f concat -safe 0 -i out/$cut.txt -i audio/mix-$cut.wav -map 0:v -map 1:a -c:v copy \
  -af "loudnorm=I=-14:TP=-1.2:LRA=11:measured_I=$(v input_i):measured_TP=$(v input_tp):measured_LRA=$(v input_lra):measured_thresh=$(v input_thresh):offset=$(v target_offset):linear=true,aresample=48000" \
  -c:a aac -b:a 256k -ar 48000 -movflags +faststart -metadata title="Labmoss: Your Research. Your Lab. Your AI." -shortest $out
ffprobe -v error -show_entries stream=codec_name,width,height,r_frame_rate,nb_frames,pix_fmt,sample_rate:format=duration,size,bit_rate -of compact $out
ffmpeg -hide_banner -nostats -i $out -af ebur128=peak=true -f null - 2>&1 | grep -E "^\s+(I|LRA|Peak):"
