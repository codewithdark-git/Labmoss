#!/bin/sh
# Cuts the X thread clips from the finished master, on scene boundaries: name, start, length, audio fade-out
cd "$(dirname "$0")/.."; mkdir -p renders/thread
while read n s d f; do
  o=$(awk "BEGIN{print $d-$f}")
  ffmpeg -nostdin -v error -y -ss $s -i renders/labmoss-launch-master-4k.mp4 -t $d -vf "scale=1920:1080:flags=lanczos" -af "afade=t=in:d=0.08,afade=t=out:st=$o:d=$f" \
    -c:v libx264 -preset fast -crf 17 -pix_fmt yuv420p -c:a aac -b:a 192k -movflags +faststart renders/thread/$n.mp4 && echo "$n done"
done <<L
post-2-agent 20 10 0.6
post-3-experiments 30 12.5 0.6
post-4-autoresearch 50 12.5 0.6
post-5-kaggle 42.5 7.5 1.6
post-6-workflow 62.5 5 0.6
L
