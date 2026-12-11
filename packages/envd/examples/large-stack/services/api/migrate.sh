#!/bin/sh
# Applies every migration in order, then exits 0; the env is ready only after it does.
set -eu
until pg_isready -q; do sleep 1; done
for f in /migrations/*.sql; do psql -X -v ON_ERROR_STOP=1 -q -f "$f"; done
echo "migrate started and applied $(ls /migrations | wc -l) migration(s)${START_NOTE:+ note=$START_NOTE}"
