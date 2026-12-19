#!/bin/bash
# Keeps the pictures full screen, and reopens them if the browser ever closes.
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/lovebox-kiosk.lock"
flock -n 9 || exit 0
url=http://localhost:8080
profile=$HOME/.config/lovebox-browser
browser=$(command -v chromium || command -v chromium-browser)

until curl -sf -o /dev/null "$url"; do sleep 1; done
while [[ ! -e /run/lovebox/desktop ]]; do
  rm -f "$profile"/Singleton*
  "$browser" --kiosk --app="$url" --user-data-dir="$profile" --ozone-platform-hint=auto \
    --password-store=basic --no-first-run --noerrdialogs --disable-infobars --disable-session-crashed-bubble \
    --disable-features=Translate --disable-pinch --overscroll-history-navigation=0 \
    --check-for-update-interval=31536000 9>&- >/dev/null 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    [[ -e /run/lovebox/desktop ]] && kill "$pid"
    sleep 1
  done
done
