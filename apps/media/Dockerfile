FROM busybox:1.37.0-musl AS shell
FROM bluenviron/mediamtx:1.21.3

COPY --from=shell /bin/busybox /bin/busybox
COPY record-segment.sh /record-segment.sh
