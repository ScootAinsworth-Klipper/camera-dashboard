#!/bin/bash
# Clean up any stale instances
killall -9 chromium Xvfb node socat 2>/dev/null
sleep 1

# Forward 9223 to 9222 for DevTools remote access
socat TCP-LISTEN:9223,fork,reuseaddr TCP:127.0.0.1:9222 > /dev/null 2>&1 &

GRID_URL="https://home.google.com/home/1-4b37d4d7bbb6f49933d0e000f33255bb8fda68f990f974169fb8cc8dd9bbef91/cameras/grid"

# Start Chromium directly into the Grid tab with full-page height (3000px) so ALL cameras remain in-viewport
chromium \
  --headless=new \
  --ozone-platform=headless \
  --remote-debugging-port=9222 \
  --remote-debugging-address=0.0.0.0 \
  --window-size=1920,3000 \
  --disable-audio-output \
  --mute-audio \
  --no-sandbox \
  --disable-gpu \
  --disable-dev-shm-usage \
  --disable-background-timer-throttling \
  --disable-backgrounding-occluded-windows \
  --disable-renderer-backgrounding \
  --renderer-process-limit=2 \
  --user-data-dir=/home/pi/chrome-data \
  --noerrdialogs \
  --no-first-run \
  --no-default-browser-check \
  --disable-pings \
  --media-router=0 \
  --autoplay-policy=no-user-gesture-required \
  --disable-features=AudioServiceSandbox \
  "$GRID_URL" > /home/pi/Camera-Dashboard/chrome.log 2>&1 &

sleep 4

# Run Dashboard server in foreground
cd /home/pi/Camera-Dashboard
exec node server.js
