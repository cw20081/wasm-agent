#!/bin/sh
set -eu
# Version the final static assets and service worker.
python3 "$(dirname "$0")/build-pwa.py"
