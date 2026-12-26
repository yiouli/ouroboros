#!/bin/sh
# The shell of every RUN step in a filtered container build (filter.py): starts the case's proxy inside the step, runs
# the step's own shell ("$@") with it, and stops it. A build machine reaches no proxy of the bench's, so each step
# brings its own. Outside a build, where the proxy variables don't name it, the command runs as it is.
[ "$HTTP_PROXY" = "http://127.0.0.1:3128" ] || exec "$@"
ready="/tmp/.bench-proxy-$$"
PROXY_READY="$ready" /bench/proxy 3128 127.0.0.1 >"$ready.log" 2>&1 &
proxy=$!
n=0
while [ ! -e "$ready" ]; do
  n=$((n + 1))
  if [ $n -gt 1800 ] || ! kill -0 $proxy 2>/dev/null; then echo "the bench's proxy did not start in this build step:" >&2; cat "$ready.log" >&2; exit 97; fi
  sleep 0.1
done
ca=/bench/ca/bundle.pem
SSL_CERT_FILE=$ca REQUESTS_CA_BUNDLE=$ca CURL_CA_BUNDLE=$ca GIT_SSL_CAINFO=$ca PIP_CERT=$ca NODE_EXTRA_CA_CERTS=$ca \
  NODE_USE_ENV_PROXY=1 UV_NATIVE_TLS=1 APT_CONFIG=/bench/apt.conf "$@"
code=$?
kill $proxy 2>/dev/null
wait $proxy 2>/dev/null
rm -f "$ready" "$ready.log"
exit $code
