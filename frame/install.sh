#!/bin/bash
# Sets up the frame on a Raspberry Pi. Safe to run again after an update.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
country=${COUNTRY:-US}

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
[[ $EUID == 0 ]] || { echo "Run this with: sudo bash $0"; exit 1; }
user=${SUDO_USER:-}
[[ -n $user && $user != root ]] || { echo "Run this with sudo from your own account, not as root."; exit 1; }
[[ -f $here/config.json ]] || { echo "config.json is missing. Run the website setup on your computer first, then copy this folder again."; exit 1; }
python3 -c 'import json,sys; c=json.load(open(sys.argv[1])); assert c["url"].startswith("https://") and c["token"]' "$here/config.json" \
  || { echo "config.json is damaged. Run the website setup again."; exit 1; }
home=$(getent passwd "$user" | cut -d: -f6)
group=$(id -gn "$user")

say "Installing what the frame needs"
apt-get update -q
apt-get install -yq --no-install-recommends python3-aiohttp python3-qrcode network-manager dnsmasq-base iw polkitd
command -v chromium >/dev/null || command -v chromium-browser >/dev/null || apt-get install -yq chromium

say "Copying the frame software"
id lovebox &>/dev/null || useradd --system --home-dir /var/lib/lovebox --shell /usr/sbin/nologin lovebox
rm -rf /opt/lovebox
install -d /opt/lovebox
cp -r "$here/app" /opt/lovebox/
install -m 755 "$here/kiosk.sh" /opt/lovebox/kiosk.sh
chown -R root:root /opt/lovebox
chmod -R u=rwX,go=rX /opt/lovebox
install -d -m 750 -g lovebox /etc/lovebox
install -m 640 -g lovebox "$here/config.json" /etc/lovebox/config.json

say "Allowing the frame to change Wi-Fi and turn itself off"
install -d /etc/polkit-1/rules.d /etc/NetworkManager/dnsmasq-shared.d
cat > /etc/polkit-1/rules.d/50-lovebox.rules <<'RULES'
polkit.addRule(function (action, subject) {
  if (subject.user != "lovebox") return;
  if (action.id.indexOf("org.freedesktop.NetworkManager.") == 0) return polkit.Result.YES;
  if (/^org\.freedesktop\.login1\.(power-off|reboot)(-multiple-sessions)?$/.test(action.id)) return polkit.Result.YES;
});
RULES
# On the setup network only, every address leads to the frame. That's what makes
# the setup page open by itself on a phone.
echo 'address=/#/10.42.0.1' > /etc/NetworkManager/dnsmasq-shared.d/lovebox.conf

cat > /etc/systemd/system/lovebox.service <<'UNIT'
[Unit]
Description=Lovebox picture frame
After=NetworkManager.service
Wants=NetworkManager.service

[Service]
User=lovebox
ExecStart=/usr/bin/python3 /opt/lovebox/app/main.py
Restart=always
RestartSec=3
StateDirectory=lovebox
RuntimeDirectory=lovebox
Environment=PYTHONDONTWRITEBYTECODE=1
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT

say "Setting the Pi to start straight into the pictures"
set_pi() { raspi-config nonint "$@" || echo "Couldn't set $1. You can change it later with: sudo raspi-config"; }
set_pi do_wifi_country "$country"
set_pi do_boot_behaviour B4 # sign in to the desktop automatically
set_pi do_blanking 1        # never turn the screen off
autostart=$home/.config/labwc/autostart
install -d -o "$user" -g "$group" "$home/.config" "$home/.config/labwc"
touch "$autostart"
sed -i '\#/opt/lovebox/kiosk.sh#d' "$autostart"
echo '/opt/lovebox/kiosk.sh &' >> "$autostart"
chown "$user:$group" "$autostart"

systemctl daemon-reload
systemctl enable lovebox.service
systemctl restart lovebox.service
sleep 4
if systemctl is-active --quiet lovebox.service; then
  say "Done. Restart the Pi to see it: sudo reboot"
else
  say "The frame software didn't start. Here's why:"
  journalctl -u lovebox.service -n 20 --no-pager
  exit 1
fi
