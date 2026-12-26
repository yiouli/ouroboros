#!/bin/sh
# The case's filtering proxy, on a port and an address: sandbox/proxy's rules, run by a Python that brings its own C
# library, so it starts in any image a container build uses, Alpine included.
export PYTHONHOME=/bench/py PYTHONPATH=/bench/site PYTHONDONTWRITEBYTECODE=1
. /bench/case.env
exec /bench/lib/ld.so --library-path /bench/lib /bench/py/bin/python3 -c 'from mitmproxy.tools.main import mitmdump; mitmdump()' \
  -q --set confdir=/bench/ca -s /bench/rules/repo_block.py -s /bench/rules/pkg_block.py -s /bench/rules/ready.py \
  --listen-port "$1" --listen-host "$2" --set block_global=false --set connection_strategy=lazy --set stream_large_bodies=2m
