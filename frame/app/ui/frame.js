const $ = (id) => document.getElementById(id);
const post = (path, body = {}) => fetch(path, { method: "POST", body: JSON.stringify(body) });

let state = null;
let browsing = null; // a picture chosen from the gallery, until a new one arrives
let newest = null; // when the latest picture we know about was sent
let slide = null; // the slideshow picture on screen
let slideTimer;
const SLIDE_SECONDS = Number(new URLSearchParams(location.search).get("seconds")) || 20;
const reported = new Set(); // pictures already marked as seen
let page = null;
let filter = "all";
let setupHidden = false;
let barTimer, idleTimer;

const key = (p) => (p ? `${p.id}:${p.sentAt}` : null);
const day = (ms) => {
  const d = new Date(ms);
  return d.toLocaleDateString([], { month: "long", day: "numeric", year: d.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
};

// ---------- pictures ----------

let front = $("a"), back = $("b"), onScreen = null, loading = null;

function chosen() {
  const find = (id) => state.pictures.find((p) => p.id === id);
  if (state.slideshow) return find(slide) ?? state.pictures[0] ?? null;
  return find(browsing) ?? find(state.pinned) ?? state.pictures[0] ?? null;
}

async function paint() {
  const p = chosen();
  $("welcome").hidden = !!p;
  $("pin").hidden = $("newest").hidden = $("slideshow").hidden = $("openGallery").hidden = !p;
  if (!p) {
    onScreen = loading = null;
    front.classList.remove("on");
    $("caption").textContent = $("info").textContent = "";
    $("welcomeText").textContent = state.online
      ? "Finn's pictures will show up here"
      : state.wifi.connected ? "Connecting" : "Looking for Wi-Fi";
    return;
  }
  $("info").textContent = day(p.createdAt) + (state.online ? "" : ". Offline, so nothing new for now.");
  $("newest").hidden = p.id === state.pictures[0].id && !state.pinned && !state.slideshow;
  $("pin").textContent = state.pinned === p.id ? "Stop keeping" : "Keep this";
  $("slideshow").setAttribute("aria-checked", String(state.slideshow));
  $("slideshow").hidden = state.pictures.length < 2;
  if (key(p) === onScreen || key(p) === loading) return;

  loading = key(p);
  const same = onScreen?.split(":")[0] === String(p.id);
  if (!same) {
    back.src = `/media/${p.id}/image`;
    // Only swap once the picture is ready, so there's never a blank or broken one.
    const ok = await back.decode().then(() => true, () => false);
    if (loading !== key(p)) return;
    if (!ok) { loading = null; setTimeout(paint, 3000); return; }
    back.classList.add("on");
    front.classList.remove("on");
    [front, back] = [back, front];
  }
  $("caption").textContent = p.caption;
  onScreen = key(p);
  loading = null;
  if (!reported.has(onScreen)) {
    reported.add(onScreen);
    post("/shown", { id: p.id, sentAt: p.sentAt }).catch(() => reported.delete(key(p)));
  }
}

// What stays on screen: { slideshow: true }, { pinned: id }, or {} for the newest.
function keep(choice) {
  state.slideshow = !!choice.slideshow;
  state.pinned = choice.pinned ?? null;
  restartSlides();
  paint();
  return post("/show", { slideshow: state.slideshow, pinned: state.pinned });
}

function restartSlides() {
  clearTimeout(slideTimer);
  if (state.slideshow) slideTimer = setTimeout(nextSlide, SLIDE_SECONDS * 1000);
}
function nextSlide() {
  // Wait while someone is using the buttons or another page.
  if (!page && $("bar").hidden && state.pictures.length) {
    const i = state.pictures.findIndex((p) => p.id === chosen().id);
    slide = state.pictures[(i + 1) % state.pictures.length].id;
    paint();
  }
  restartSlides();
}

function showBar(on = $("bar").hidden) {
  clearTimeout(barTimer);
  $("bar").hidden = !on;
  $("caption").hidden = on;
  if (on) barTimer = setTimeout(() => showBar(false), 8000);
}
$("stage").onclick = (e) => { if (!e.target.closest("button, #bar")) showBar(); };
$("newest").onclick = $("fresh").onclick = () => {
  browsing = null;
  $("fresh").hidden = true;
  showBar(false);
  keep({});
};
$("slideshow").onclick = () => {
  const p = chosen();
  const on = !state.slideshow;
  // Start or stop on the picture that's already up.
  slide = p.id;
  browsing = on ? null : p.id;
  keep({ slideshow: on });
  showBar(true);
};
$("pin").onclick = () => {
  const p = chosen();
  const unpin = state.pinned === p.id;
  browsing = unpin ? p.id : null;
  keep({ pinned: unpin ? null : p.id });
  showBar(true);
};

// ---------- pages ----------

function open(name) {
  page = name;
  for (const el of document.querySelectorAll(".page")) el.hidden = el.id !== name;
  if (name !== "ask" && name !== "gallery") stopDeleting();
  if (name) showBar(false);
  restartIdle();
}
// Go back to the picture if someone walks away.
function restartIdle() {
  clearTimeout(idleTimer);
  if (page && page !== "setup" && page !== "busy") idleTimer = setTimeout(() => { open(null); sync(); }, 120000);
}
addEventListener("pointerdown", restartIdle);
for (const b of document.querySelectorAll("[data-close]")) b.onclick = () => { open(null); sync(); };

$("openGallery").onclick = () => { drawGallery(); open("gallery"); $("grid").scrollTop = 0; drawArrows(); };
for (const b of document.querySelectorAll("[data-filter]")) {
  b.onclick = () => {
    filter = b.dataset.filter;
    for (const o of document.querySelectorAll("[data-filter]")) o.setAttribute("aria-pressed", String(o === b));
    drawGallery();
    $("grid").scrollTop = 0;
  };
}

let deleting = null; // ids marked for deletion, or null when not deleting

function drawDeleteBar() {
  $("galleryBar").hidden = !!deleting;
  $("deleteBar").hidden = !deleting;
  $("doDelete").disabled = !deleting?.size;
  $("doDelete").textContent = deleting?.size ? `Delete ${deleting.size}` : "Delete";
}
function stopDeleting() {
  deleting = null;
  drawDeleteBar();
}
$("startDelete").onclick = () => { deleting = new Set(); drawDeleteBar(); };
$("stopDelete").onclick = () => { stopDeleting(); drawGallery(); };
$("doDelete").onclick = () => {
  const ids = [...deleting];
  const what = ids.length === 1 ? "this picture" : `these ${ids.length} pictures`;
  confirmFirst(`Delete ${what} from the frame?`, "Delete", async () => {
    await post("/delete", { ids });
    state.pictures = state.pictures.filter((p) => !ids.includes(p.id));
    stopDeleting();
    open("gallery");
    drawGallery();
    paint();
  });
};
const CROSS = '<svg viewBox="0 0 100 80" preserveAspectRatio="none"><path d="M8 9Q55 34 92 72M91 7Q48 36 10 73"/></svg>';

function drawGallery() {
  $("startDelete").hidden = !state.pictures.length;
  const list = state.pictures.filter((p) => filter === "all" || p.kind === filter);
  if (!list.length) {
    const p = document.createElement("p");
    p.textContent = filter === "photo" ? "No photos yet." : filter === "drawing" ? "No drawings yet." : "Nothing here yet.";
    $("grid").replaceChildren(p);
    return drawArrows();
  }
  const parts = [];
  let month = "";
  for (const p of list) {
    const name = new Date(p.createdAt).toLocaleDateString([], { month: "long", year: "numeric" });
    if (name !== month) {
      month = name;
      parts.push(Object.assign(document.createElement("h2"), { textContent: name }), document.createElement("div"));
    }
    const b = document.createElement("button");
    const img = document.createElement("img");
    img.loading = "lazy";
    img.src = `/media/${p.id}/thumb`;
    img.alt = p.caption || day(p.createdAt);
    b.append(img);
    const mark = () => {
      const on = !!deleting?.has(p.id);
      b.setAttribute("aria-pressed", String(on));
      b.querySelector("svg")?.remove();
      if (on) b.insertAdjacentHTML("beforeend", CROSS);
    };
    mark();
    b.onclick = () => {
      if (deleting) {
        deleting.has(p.id) ? deleting.delete(p.id) : deleting.add(p.id);
        mark();
        drawDeleteBar();
        return;
      }
      browsing = p.id;
      open(null);
      keep({});
    };
    parts.at(-1).append(b);
  }
  $("grid").replaceChildren(...parts);
  drawArrows();
}

// ---------- scrolling ----------

// Raspberry Pi OS can turn touches into mouse clicks, and browsers don't scroll
// when a mouse drags. So the frame does its own scrolling, whatever arrives.
function dragToScroll(box) {
  let drag = null, glide = 0;

  box.addEventListener("pointerdown", (e) => {
    cancelAnimationFrame(glide);
    if (drag || e.button > 0) return;
    drag = { id: e.pointerId, y: e.clientY, top: box.scrollTop, moved: false, speed: 0, lastY: e.clientY, lastT: e.timeStamp };
  });
  // On the window, so a drag that wanders off the list keeps working.
  addEventListener("pointermove", (e) => {
    if (drag?.id !== e.pointerId) return;
    if (!drag.moved && Math.abs(e.clientY - drag.y) < 12) return; // still a tap
    drag.moved = true;
    box.scrollTop = drag.top + drag.y - e.clientY;
    const t = e.timeStamp - drag.lastT;
    if (t > 0) {
      drag.speed = drag.speed * 0.6 + ((drag.lastY - e.clientY) / t) * 0.4;
      drag.lastY = e.clientY;
      drag.lastT = e.timeStamp;
    }
  });
  const end = (e) => {
    if (drag?.id !== e.pointerId) return;
    const { moved, lastT } = drag;
    let speed = e.timeStamp - lastT < 80 ? drag.speed : 0; // held still before letting go
    drag = null;
    if (!moved) return;
    // Letting go after a drag must not also open the picture under the finger.
    const stop = (c) => { c.stopPropagation(); c.preventDefault(); };
    addEventListener("click", stop, { capture: true, once: true });
    setTimeout(() => removeEventListener("click", stop, { capture: true }), 50);
    let last = performance.now();
    const step = (now) => {
      const t = Math.min(now - last, 40);
      last = now;
      box.scrollTop += speed * t;
      speed *= 0.996 ** t;
      if (Math.abs(speed) > 0.03) glide = requestAnimationFrame(step);
    };
    glide = requestAnimationFrame(step);
  };
  addEventListener("pointerup", end);
  addEventListener("pointercancel", end);
}
dragToScroll($("grid"));
dragToScroll($("networks"));

function drawArrows() {
  const box = $("grid");
  const room = box.scrollHeight - box.clientHeight;
  const [up, down] = document.querySelectorAll("[data-go]");
  up.hidden = box.scrollTop < 4;
  down.hidden = box.scrollTop > room - 4;
}
$("grid").addEventListener("scroll", drawArrows);
for (const b of document.querySelectorAll("[data-go]")) {
  b.onclick = () => $("grid").scrollBy({ top: b.dataset.go * $("grid").clientHeight * 0.8, behavior: "smooth" });
}

// ---------- Wi-Fi ----------

let picked = null;

$("openSettings").onclick = () => openWifi();
$("rescan").onclick = () => scan();

function openWifi() {
  open("settings");
  drawWifi();
  scan();
}

async function scan() {
  if ($("rescan").disabled) return;
  $("rescan").disabled = true;
  if (!$("networks").children.length) note("Looking for networks");
  try {
    const { networks } = await (await fetch("/wifi/networks")).json();
    $("networks").replaceChildren(...networks.map(networkRow));
    if (!networks.length) note("No networks found. Move the frame closer to the router, then look again.");
  } catch {
    note("Couldn't look for networks. Try again.");
  }
  $("rescan").disabled = false;
}
function note(text) {
  $("networks").replaceChildren(Object.assign(document.createElement("p"), { textContent: text }));
}

function networkRow(n) {
  const b = document.createElement("button");
  const name = Object.assign(document.createElement("b"), { textContent: n.ssid });
  const tag = document.createElement("small");
  tag.textContent = n.ssid === state.wifi.ssid ? "Connected" : n.login ? "Needs a username" : n.saved ? "Saved" : n.locked ? "" : "No password";
  const bars = document.createElement("span");
  bars.className = "bars";
  for (const level of [1, 30, 55, 75]) bars.append(Object.assign(document.createElement("i"), { className: n.signal >= level ? "on" : "" }));
  b.append(name, tag, bars);
  b.disabled = n.login;
  b.onclick = () => {
    if (n.ssid === state.wifi.ssid) return;
    if (n.saved || !n.locked) join(n.ssid, "");
    else askPassword(n.ssid);
  };
  return b;
}

function drawWifi() {
  const w = state.wifi;
  $("wifiNow").className = w.error ? "error" : "";
  $("wifiNow").textContent = w.error
    ?? (w.ssid ? (state.online ? `On ${w.ssid}` : `On ${w.ssid}, but it has no internet`)
      : w.wired ? "Connected by cable" : "Pick a Wi-Fi network");
  $("forget").hidden = !w.ssid;
}

$("usePhone").onclick = () => { setupHidden = false; waiting("Starting the setup network"); post("/wifi/setup", { on: true }); };
$("setupClose").onclick = () => {
  if (state.wifi.setup && state.pictures.length) { setupHidden = true; open(null); }
  post("/wifi/setup", { on: false });
};
$("setupHere").onclick = async () => {
  setupHidden = true;
  waiting("Looking for networks");
  await post("/wifi/setup", { on: false });
  openWifi();
};
$("forget").onclick = () => {
  const ssid = state.wifi.ssid;
  confirmFirst(`Forget ${ssid}? You'll need its password to use it again.`, "Forget", async () => {
    await post("/wifi/forget", { ssid });
    openWifi();
  });
};

function waiting(text) { $("busyText").textContent = text; open("busy"); }

async function join(ssid, password, hidden = false) {
  waiting(`Joining ${ssid}`);
  const res = await post("/wifi/join", { ssid, password, hidden });
  if (!res.ok) {
    askPassword(ssid, hidden);
    $("pwHint").textContent = await res.text();
  }
}

// ---------- questions ----------

function confirmFirst(text, yes, action) {
  const from = page;
  $("askText").textContent = text;
  $("askYes").textContent = yes;
  $("askYes").onclick = action;
  $("askNo").onclick = () => open(from);
  open("ask");
}
$("restart").onclick = () => confirmFirst("Restart the frame? It takes about a minute.", "Restart", () => { waiting("Restarting"); post("/power", { action: "reboot" }); });
$("off").onclick = () => confirmFirst("Turn the frame off? To turn it back on, unplug it and plug it in again.", "Turn off", () => { waiting("Turning off. Wait 10 seconds before unplugging."); post("/power", { action: "poweroff" }); });
$("desktop").onclick = () => confirmFirst("Leave the pictures and show the desktop? Restart the frame to come back.", "Show desktop", () => post("/power", { action: "desktop" }));

// ---------- keyboard ----------

const LAYOUTS = {
  abc: ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm"],
  sym: ["1234567890", "!@#$%^&*()", "-_=+[]{}\\|", ";:'\",.<>/?`~"],
};
let typed = "", shift = false, layout = "abc", step = "password";

function askPassword(ssid, hidden = false) {
  picked = { ssid, hidden };
  step = "password";
  typed = "";
  shift = false;
  layout = "abc";
  $("pwTitle").textContent = `Password for ${ssid}`;
  $("pwHint").textContent = "";
  drawKeys();
  open("password");
}
$("hiddenNet").onclick = () => {
  step = "name";
  typed = "";
  shift = true;
  layout = "abc";
  $("pwTitle").textContent = "Network name";
  $("pwHint").textContent = "Type it exactly, including capital letters.";
  drawKeys();
  open("password");
};
$("pwBack").onclick = () => openWifi();
$("pwJoin").onclick = () => {
  if (step === "name") {
    if (typed.trim()) askPassword(typed.trim(), true);
  } else if (typed.length < 8 && !(picked.hidden && !typed)) {
    $("pwHint").textContent = "Wi-Fi passwords have at least 8 characters.";
  } else join(picked.ssid, typed, picked.hidden);
};

function drawKeys() {
  const button = (label, action, cls = "") => {
    const b = Object.assign(document.createElement("button"), { textContent: label, className: cls });
    b.onpointerdown = (e) => { e.preventDefault(); action(); };
    return b;
  };
  const type = (ch) => { if (typed.length < 63) typed += ch; const was = shift; shift = false; was ? drawKeys() : drawTyped(); };
  const rows = LAYOUTS[layout].map((row, i) => {
    const div = document.createElement("div");
    const keys = [...row].map((ch) => { const c = shift ? ch.toUpperCase() : ch; return button(c, () => type(c)); });
    if (layout === "abc" && i === 3) {
      const up = button("Shift", () => { shift = !shift; drawKeys(); }, "big");
      up.setAttribute("aria-pressed", String(shift));
      keys.unshift(up);
      keys.push(button("Delete", () => { typed = typed.slice(0, -1); drawTyped(); }, "big"));
    }
    div.append(...keys);
    return div;
  });
  const last = document.createElement("div");
  last.append(
    button(layout === "abc" ? "#+=" : "abc", () => { layout = layout === "abc" ? "sym" : "abc"; shift = false; drawKeys(); }, "big"),
    button("Space", () => type(" "), "space"),
  );
  if (layout !== "abc") last.append(button("Delete", () => { typed = typed.slice(0, -1); drawTyped(); }, "big"));
  $("keys").replaceChildren(...rows, last);
  $("pwJoin").textContent = step === "name" ? "Next" : "Join";
  drawTyped();
}
const drawTyped = () => { $("typed").textContent = typed; };

// ---------- following the frame's state ----------

let wasJoining = null, autoHidden = false;
$("noWifi").onclick = () => { setupHidden = false; sync(); };

function sync() {
  const w = state.wifi;

  const top = state.pictures[0]?.sentAt ?? 0;
  // Only a later picture is new. Deleting the newest one isn't.
  if (newest !== null && top > newest) {
    browsing = null;
    slide = state.pictures[0].id;
    restartSlides();
    if (state.pinned && state.pictures[0].id !== state.pinned) $("fresh").hidden = false;
    else if (page === "gallery" && !deleting) open(null);
  }
  if (newest === null) restartSlides();
  newest = Math.max(newest ?? 0, top);
  if (!state.pinned) $("fresh").hidden = true;

  // A dropped connection at home shouldn't cover up the picture. The full setup
  // screen is for when the frame has just been plugged in somewhere.
  if (!w.setup) autoHidden = false;
  else if (!autoHidden && !w.manual && w.wasConnected && !w.error && state.pictures.length) autoHidden = setupHidden = true;
  $("noWifi").hidden = !(w.setup && setupHidden && !w.joining);

  if (w.joining) {
    waiting(`Joining ${w.joining}`);
  } else if (w.setup && !setupHidden) {
    $("sName").textContent = w.setup.ssid;
    $("sPass").textContent = w.setup.password;
    if (!$("qrWifi").src) { $("qrWifi").src = "/qr/wifi"; $("qrPage").src = "/qr/page"; }
    $("setupError").textContent = w.error ?? "";
    if (page !== "setup") open("setup");
  } else if (wasJoining) {
    if (w.error) openWifi();
    else { open(null); }
  } else if (page === "setup" && !w.setup) {
    open(null);
  } else if (page === "busy" && w.error) {
    openWifi();
  }
  if (!w.setup && w.connected) setupHidden = false;
  wasJoining = w.joining;

  if (page === "settings") drawWifi();
  if (page === "gallery") drawGallery();
  paint();
}

const events = new EventSource("/events");
events.onmessage = (e) => {
  const same = e.data === events.last;
  events.last = e.data;
  if (same) return;
  state = JSON.parse(e.data);
  sync();
};
