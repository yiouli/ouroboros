#!/bin/sh
# Setup of the hosted environment's `ob` service for hello-bench, which hosted/run.mjs runs once: curl, which some
# sittings fetch with, and procps, whose ps the driver reads to see what a session left running.
set -eu
command -v curl >/dev/null && command -v ps >/dev/null && exit 0
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl procps >/dev/null
