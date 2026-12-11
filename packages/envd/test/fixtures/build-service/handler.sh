#!/bin/sh
# A build-time service for the image API's E2E: answers /healthz, and for /t/<token>/<path> records the
# path, the token and the build's "case" input in that build's report while the token is active, else 403.
read -r method path proto
while read -r line; do line=$(printf %s "$line" | tr -d '\r'); [ -z "$line" ] && break; done
case "$path" in
  /healthz) printf 'HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok' ;;
  /t/*)
    tok=${path#/t/}; tok=${tok%%/*}; rest=${path#/t/"$tok"}
    dir=/data/pixie/builds/$tok
    if printf %s "$tok" | grep -Eq '^[0-9a-f]{32}$' && [ -f "$dir/active" ]; then
      echo "$(cat "$dir/inputs/case" 2>/dev/null) $tok $rest" >> "$dir/report"
      printf 'HTTP/1.0 200 OK\r\nContent-Length: 3\r\n\r\nyes'
    else
      printf 'HTTP/1.0 403 Forbidden\r\nContent-Length: 0\r\n\r\n'
    fi ;;
  *) printf 'HTTP/1.0 404 Not Found\r\nContent-Length: 0\r\n\r\n' ;;
esac
