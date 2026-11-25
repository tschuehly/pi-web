#!/bin/sh
# Starts the harness, shoots both variants, stops it. Usage: sh option-shots/run.sh
cd "$(dirname "$0")/.."
node_modules/.bin/vite --config option-shots/harness/vite.config.ts --port 5198 --strictPort --host 127.0.0.1 > "$PI_TMP/option-vite.log" 2>&1 &
echo $! > "$PI_TMP/option-vite.pid"
for i in $(seq 1 60); do curl -s -o /dev/null http://127.0.0.1:5198/ && break; sleep 0.5; done
node option-shots/shoot.mjs; CODE=$?
kill "$(cat "$PI_TMP/option-vite.pid")"
exit $CODE
