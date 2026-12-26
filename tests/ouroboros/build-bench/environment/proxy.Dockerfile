# --- bench-filter: the bench's proxy
FROM public.ecr.aws/docker/library/python:3.12-slim-bookworm AS bench-filter
RUN unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy \
 && pip install -q --no-cache-dir --no-compile --target /bench/site mitmproxy==11.1.3 \
 && mkdir -p /bench/py/bin /bench/py/lib /bench/lib \
 && cp /usr/local/bin/python3.12 /bench/py/bin/python3 && cp -r /usr/local/lib/python3.12 /bench/py/lib/ \
 && rm -rf /bench/py/lib/python3.12/site-packages /bench/py/lib/python3.12/test /bench/py/lib/python3.12/ensurepip /bench/py/lib/python3.12/idlelib \
 && find /bench -name '*.so*' -type f | xargs ldd /usr/local/bin/python3.12 2>/dev/null | grep -o '/[^ ]*\.so[^ ]*' | sort -u | grep -v '^/bench' | xargs -I{} cp -L {} /bench/lib/ \
 && cp -L /usr/local/lib/libpython3.12.so.1.0 /bench/lib/ \
 && cp -L /lib/*-linux-gnu/libnss_dns.so.2 /lib/*-linux-gnu/libnss_files.so.2 /lib/*-linux-gnu/libresolv.so.2 /bench/lib/ \
 && mv /bench/lib/ld-linux-*.so.* /bench/lib/ld.so \
 && python3 -m compileall -q -j0 --invalidation-mode unchecked-hash /bench/site /bench/py/lib
COPY <<'BENCHFILES' /tmp/files.b64
{{files}}
BENCHFILES
RUN base64 -d /tmp/files.b64 | tar -xz -C / && chmod -R a+rX /bench
# --- end bench-filter
