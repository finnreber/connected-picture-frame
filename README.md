# Lovebox

Draw or send a photo from your phone or computer, and it appears on a Raspberry Pi picture frame.

- `web/` is the website, hosted on Cloudflare. It also stores the pictures.
- `frame/` runs on the Pi: the full-screen pictures, the gallery and Wi-Fi setup.

## Set up

You need Node.js (LTS) on your computer and a free Cloudflare account.

1. Website, from this folder on your computer:

       cd web
       npm install
       npm run setup

   It signs you in to Cloudflare, asks you to choose a passcode, and prints your web address.

2. Frame:

       cd ..
       scp -r frame finn@lovebox.local:
       ssh -t finn@lovebox.local "sudo bash frame/install.sh && sudo reboot"

`frame/config.json` is made by step 1. It holds the key that lets the frame in, so keep it private.

## Change things later

- Website: edit, then `npm run deploy` in `web`.
- Passcode: `npm run setup` again. Every device is signed out.
- Frame: repeat step 2.
- Your own domain: see the note at the bottom of `web/wrangler.jsonc`.

## If something's wrong

- What the frame is doing: `ssh finn@lovebox.local "journalctl -u lovebox -n 50 --no-pager"`
- What the website is doing: `npx wrangler tail` in `web`
- Wi-Fi tests, no Pi needed (macOS or Linux): `python3 -m unittest discover tests` in `frame`
