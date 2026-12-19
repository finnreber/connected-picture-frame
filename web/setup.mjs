// Puts the website on Cloudflare and makes the key that lets the frame in.
// Run with: npm run setup   (safe to run again)
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const configFile = join(here, "..", "frame", "config.json");
const wranglerBin = join(here, "node_modules", "wrangler", "bin", "wrangler.js");

function stop(text) {
  console.error(`\n${text}`);
  process.exit(1);
}

function wrangler(args, { input, env, quiet } = {}) {
  const result = spawnSync(process.execPath, [wranglerBin, ...args], {
    cwd: here,
    input,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: [input === undefined ? "inherit" : "pipe", quiet ? "pipe" : "inherit", quiet ? "pipe" : "inherit"],
  });
  return result;
}

if (!existsSync(wranglerBin)) stop("Run this first: npm install");

const old = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : null;
const ask = createInterface({ input: process.stdin, output: process.stdout });
let passcode;
for (;;) {
  passcode = (await ask.question(
    old ? "\nNew passcode (press Enter to keep the current one): " : "\nChoose a passcode for your website (at least 8 characters): ",
  )).trim();
  if (passcode.length >= 8 || (old && !passcode)) break;
  console.log("Use at least 8 characters. This is what keeps strangers out.");
}
ask.close();

if (!/"loggedIn":\s*true/.test(wrangler(["whoami", "--json"], { quiet: true }).stdout ?? "")) {
  console.log("\nYour browser will open so you can sign in to Cloudflare.");
  if (wrangler(["login"]).status !== 0) stop("Cloudflare sign-in didn't finish. Run npm run setup again.");
}

console.log("\nPutting the website online...");
const temp = mkdtempSync(join(tmpdir(), "lovebox-"));
const report = join(temp, "deploy.ndjson");
let url;
try {
  if (wrangler(["deploy"], { env: { WRANGLER_OUTPUT_FILE_PATH: report } }).status !== 0) {
    stop("The website didn't go online. The message above says why. Fix that, then run npm run setup again.");
  }
  const entries = readFileSync(report, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const target = entries.find((e) => e.type === "deploy")?.targets?.find((t) => !t.includes("*"));
  if (target) url = new URL(target.startsWith("http") ? target : `https://${target.split(" ")[0]}`).origin;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
url ??= old?.url;
if (!url) stop("The website is online, but its address wasn't reported. Send Claude the output above.");

const token = old?.token ?? randomBytes(32).toString("hex");
// Saved before it's sent to Cloudflare, so the two can't end up different.
writeFileSync(configFile, JSON.stringify({ url, token }, null, 2) + "\n", { mode: 0o600 });
const secrets = { FRAME_TOKEN: token };
if (passcode) Object.assign(secrets, { PASSCODE: passcode, SESSION_SECRET: randomBytes(32).toString("hex") });
if (wrangler(["secret", "bulk"], { input: JSON.stringify(secrets) }).status !== 0) {
  // Without this, a second run would offer to keep a passcode that was never saved.
  if (!old) rmSync(configFile);
  stop("The passcode couldn't be saved to Cloudflare. Run npm run setup again.");
}

console.log(`
Your website is ready: ${url}

Next, put the frame software on the Pi. Go up to the lovebox folder and run:

  cd ..
  scp -r frame finn@lovebox.local:
  ssh -t finn@lovebox.local "sudo bash frame/install.sh && sudo reboot"
`);
