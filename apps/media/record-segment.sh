set -eu

segment=$MTX_SEGMENT_PATH
mode_directory=${segment%/*}
# The media process can read a root-owned RTMPS key, while the web process
# (uid 1000) can remove completed or abandoned segments from this directory.
/bin/busybox chown 1000:1000 "$mode_directory" "${mode_directory%/*}"

if [ "$1" = complete ]; then
  marker=$segment.complete
  temporary=$marker.$$
  trap '/bin/busybox rm -f "$temporary"' EXIT
  printf '%s\n' "$MTX_SEGMENT_DURATION" > "$temporary"
  /bin/busybox chmod 0644 "$temporary"
  /bin/busybox mv -f "$temporary" "$marker"
fi
