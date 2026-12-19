import { Editor } from "/editor.js";

const $ = (id) => document.getElementById(id);
const PENS = { Black: "#1d1d24", Red: "#e2341d", Orange: "#ff8a1f", Yellow: "#ffd02e", Green: "#2c9c57", Blue: "#2f6df0", Purple: "#7d48c9", Pink: "#ff85b3", White: "#ffffff" };
const PAPERS = { White: "#ffffff", Pink: "#ffd9e2", Yellow: "#fff0b8", Green: "#d3eed8", Blue: "#cfe1ff", Night: "#161b3a" };

// ---------- server ----------

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, options);
  } catch {
    throw new Error("You seem to be offline. Check your connection, then try again.");
  }
  const body = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== "/login") showLogin();
  if (!res.ok) throw new Error(body.error ?? "Something went wrong. Try again.");
  return body;
}

let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  $("toast").classList.add("up");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("toast").classList.remove("up"), 4200);
}

// Runs an action with its button disabled, so a double tap can't send twice.
async function withButton(button, label, action) {
  const before = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try {
    await action();
  } catch (err) {
    toast(err.message);
  } finally {
    button.disabled = false;
    button.textContent = before;
  }
}

// ---------- sign in ----------

function showLogin() {
  live.stop();
  $("app").hidden = true;
  $("login").hidden = false;
  $("passcode").focus();
}

$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginError").textContent = "";
  try {
    await api("/login", { method: "POST", body: JSON.stringify({ passcode: $("passcode").value }) });
    $("passcode").value = "";
    start();
  } catch (err) {
    $("loginError").textContent = err.message;
  }
});

$("logout").addEventListener("click", async () => {
  await api("/logout", { method: "POST" }).catch(() => {});
  showLogin();
});

// ---------- frame status ----------

const when = (ms) => {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (d.toDateString() === new Date().toDateString()) return time;
  const year = d.getFullYear() === new Date().getFullYear() ? undefined : "numeric";
  return `${d.toLocaleDateString([], { month: "short", day: "numeric", year })}, ${time}`;
};

let pictures = [];
let frame = { online: false, lastSeen: null };

function drawStatus() {
  const el = $("status");
  if (frame.online) el.textContent = "Her frame is on";
  else el.textContent = frame.lastSeen ? `Her frame has been off since ${when(frame.lastSeen)}` : "Her frame hasn't connected yet";
}

async function refresh() {
  const [list, status] = await Promise.all([api("/pictures"), api("/status")]);
  pictures = list.pictures;
  frame = status;
  drawStatus();
  drawGrid();
}

const live = {
  socket: null, timer: 0, wait: 1000, on: false,
  start() { this.on = true; this.open(); },
  stop() { this.on = false; clearTimeout(this.timer); this.socket?.close(); this.socket = null; },
  open() {
    clearTimeout(this.timer);
    if (!this.on || this.socket) return;
    const ws = (this.socket = new WebSocket(`${location.origin.replace(/^http/, "ws")}/api/live`));
    ws.onopen = () => { this.wait = 1000; refresh().catch(() => {}); };
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.type === "status") { frame = msg; drawStatus(); }
      if (msg.type === "changed") refresh().catch(() => {});
    };
    ws.onclose = () => {
      if (this.socket === ws) this.socket = null;
      if (!this.on) return;
      this.timer = setTimeout(() => this.open(), this.wait);
      this.wait = Math.min(this.wait * 2, 30000);
    };
  },
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && live.on) { live.open(); refresh().catch(() => {}); }
});
// The frame losing power sends no goodbye, so look again now and then.
setInterval(() => { if (!document.hidden && live.on) refresh().catch(() => {}); }, 60000);

// ---------- making a picture ----------

const editor = new Editor($("canvas"), { onChange: drawTools });

const MARKER = `<svg viewBox="0 0 40 100" preserveAspectRatio="xMidYMin meet" aria-hidden="true">
  <path class="c" d="M16 14 23 4q2-2 2.5 1L27 16z"/><path fill="#fff" d="M13 15h16l3 15H10z"/>
  <path class="c" d="M7 30h28v170H7z"/><path class="shine" d="M13 38v150"/></svg>`;
const RAINBOW = `<svg viewBox="0 0 40 100" preserveAspectRatio="xMidYMin meet" aria-hidden="true">
  <path class="c" d="M16 14 23 4q2-2 2.5 1L27 16z"/><path fill="#fff" d="M13 15h16l3 15H10z"/>
  <g stroke="none"><path fill="#ff85b3" d="M7 30h28v14H7z"/><path fill="#ffd02e" d="M7 44h28v12H7z"/><path fill="#4cb873" d="M7 56h28v12H7z"/><path fill="#5a8cf5" d="M7 68h28v132H7z"/></g>
  <path d="M7 30h28v170H7z"/></svg>`;
const ERASER = `<svg viewBox="0 0 40 100" preserveAspectRatio="xMidYMin meet" aria-hidden="true">
  <path fill="#ffb3c4" d="M6 24q0-6 6-6h16q6 0 6 6v20H6z"/><path fill="#fff" d="M4 42h32v160H4z"/><path d="M4 52h32"/></svg>`;

function choice(name, color, pick, inside = "") {
  const b = document.createElement("button");
  b.style.setProperty("--c", color);
  b.setAttribute("aria-label", name);
  b.title = name;
  b.dataset.color = color;
  b.innerHTML = inside;
  b.onclick = () => pick(color);
  return b;
}
function mixer(className, pick, inside = "") {
  const mix = document.createElement("label");
  mix.className = className;
  mix.title = "Any color";
  mix.innerHTML = inside;
  const input = document.createElement("input");
  input.type = "color";
  input.setAttribute("aria-label", "Any color");
  input.oninput = input.onclick = () => { mix.style.setProperty("--c", input.value); pick(input.value); };
  mix.append(input);
  return mix;
}

const usePen = (color) => { editor.color = color; editor.erasing = false; drawTools(); };
for (const [name, color] of Object.entries(PENS)) $("colors").append(choice(`${name} marker`, color, usePen, MARKER));
const anyPen = mixer("marker mix", usePen, RAINBOW);
anyPen.style.setProperty("--c", "#ffffff");
const eraser = choice("Eraser", "", () => { editor.erasing = true; drawTools(); }, ERASER);
eraser.id = "eraser";
$("colors").append(anyPen, eraser);
for (const el of $("colors").children) el.classList.add("marker");

const usePaper = (color) => editor.setPaper(color);
for (const [name, color] of Object.entries(PAPERS)) $("papers").append(choice(`${name} paper`, color, usePaper));
$("papers").append(mixer("mix", usePaper));
$("paperToggle").onclick = () => {
  const open = $("papers").hidden;
  $("papers").hidden = !open;
  $("sizeRow").hidden = open;
  $("paperToggle").setAttribute("aria-expanded", String(open));
};

function press(box, value) {
  let found = false;
  for (const b of box.querySelectorAll("[data-color]")) {
    const on = !!value && b.dataset.color === value;
    found ||= on;
    b.setAttribute("aria-pressed", String(on));
  }
  box.querySelector(".mix").setAttribute("aria-pressed", String(!!value && !found));
}

function drawTools() {
  const photo = editor.mode === "photo";
  $("drawTools").hidden = photo;
  $("photoTools").hidden = !photo;
  $("adjust").hidden = $("removePhoto").hidden = !editor.photo;
  $("choose").textContent = editor.photo ? "Change" : "Choose a photo";
  $("undo").disabled = !editor.ops.length;
  $("redo").disabled = !editor.undone.length;
  $("clear").disabled = editor.isBlank;
  press($("colors"), editor.erasing ? null : editor.color);
  eraser.setAttribute("aria-pressed", String(editor.erasing));
  press($("papers"), editor.paper);
  const scale = $("canvas").clientWidth / 800 || 0.5;
  $("size").style.setProperty("--d", `${Math.max(3, editor.size * scale)}px`);
  $("size").style.setProperty("--c", editor.erasing ? "#ffb3c4" : editor.color);
  if (editor.photo) {
    $("zoom").value = editor.zoomPercent;
    $("tilt").value = editor.photo.tilt;
  }
  $("canvas").classList.toggle("moving", photo && !!editor.photo);
}

$("modeDraw").onclick = () => editor.setMode("draw");
$("modePhoto").onclick = () => { editor.setMode("photo"); if (!editor.photo) $("file").click(); };
$("undo").onclick = () => editor.undo();
$("redo").onclick = () => editor.redo();
$("clear").onclick = () => editor.clear();
$("size").oninput = () => { editor.size = Number($("size").value); drawTools(); };
$("choose").onclick = () => $("file").click();
$("zoom").oninput = () => { editor.zoomPercent = Number($("zoom").value); };
$("tilt").oninput = () => editor.adjust({ tilt: Number($("tilt").value) });
$("left").onclick = () => editor.turn(-90);
$("right").onclick = () => editor.turn(90);
$("flip").onclick = () => editor.adjust({ flip: !editor.photo.flip });
$("fill").onclick = () => editor.place("fill");
$("fit").onclick = () => editor.place("fit");
$("removePhoto").onclick = () => editor.removePhoto();

async function usePhoto(file) {
  if (!file) return;
  try {
    await editor.loadPhoto(file);
  } catch {
    toast("That photo couldn't be opened. Try a JPEG or PNG.");
  }
}
$("file").onchange = () => { usePhoto($("file").files[0]); $("file").value = ""; };
addEventListener("paste", (e) => {
  const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith("image/"));
  if (file && !$("app").hidden && !$("make").hidden) usePhoto(file);
});
addEventListener("dragover", (e) => { e.preventDefault(); $("drop").hidden = $("make").hidden; });
addEventListener("dragleave", (e) => { if (!e.relatedTarget) $("drop").hidden = true; });
addEventListener("drop", (e) => {
  e.preventDefault();
  $("drop").hidden = true;
  if (!$("app").hidden && !$("make").hidden) usePhoto(e.dataTransfer.files[0]);
});
addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "z" || /INPUT/.test(e.target.tagName)) return;
  if ($("app").hidden || $("make").hidden) return;
  e.preventDefault();
  e.shiftKey ? editor.redo() : editor.undo();
});

function setCaption(text) {
  if ($("caption").value !== text) $("caption").value = text;
  $("preview").textContent = text.trim();
  editor.saveDraft(text);
}
$("caption").oninput = () => setCaption($("caption").value);
setCaption(editor.restoreDraft());

$("send").onclick = () => withButton($("send"), "Sending", async () => {
  if (editor.isEmpty) throw new Error("Draw something or choose a photo first.");
  const { image, thumb } = await editor.export();
  const form = new FormData();
  form.append("image", image, "image");
  form.append("thumb", thumb, "thumb");
  form.append("kind", editor.photo ? "photo" : "drawing");
  form.append("caption", $("caption").value);
  const { frameOnline } = await api("/pictures", { method: "POST", body: form });
  editor.reset();
  setCaption("");
  toast(frameOnline ? "It's on its way to her frame" : "Sent. She'll get it when her frame is back on.");
});

// ---------- sent pictures ----------

let filter = "all";
let viewing = null;

function showPage(sent) {
  $("make").hidden = sent;
  $("sent").hidden = !sent;
  $("navSent").toggleAttribute("aria-current", sent);
  $("navMake").toggleAttribute("aria-current", !sent);
  scrollTo(0, 0);
}
$("navMake").onclick = () => showPage(false);
$("navSent").onclick = () => showPage(true);

const seen = (p) => p.removedAt ? "She took it off her frame" : (p.shownAt ? `On her frame ${when(p.shownAt)}` : "Still waiting for her frame");

function tile(p, i) {
  const li = document.createElement("li");
  const b = document.createElement("button");
  const img = document.createElement("img");
  img.loading = "lazy";
  img.src = `/api/pictures/${p.id}/${p === pictures[0] && i === 0 ? "image" : "thumb"}`;
  img.alt = p.caption || (p.kind === "photo" ? "Photo" : "Drawing");
  b.append(img);
  if (p.caption) b.append(Object.assign(document.createElement("b"), { textContent: p.caption }));
  b.append(Object.assign(document.createElement("small"), { textContent: p.removedAt ? "Off her frame" : p.shownAt ? when(p.createdAt) : "Waiting for her frame" }));
  b.onclick = () => view(p);
  li.append(b);
  return li;
}

function drawGrid() {
  const shown = pictures.filter((p) => filter === "all" || p.kind === filter);
  $("empty").hidden = shown.length > 0;
  $("empty").textContent = filter === "all" ? "Nothing sent yet. Draw her something!" : `No ${filter === "photo" ? "photos" : "drawings"} sent yet.`;
  const months = new Map();
  for (const p of shown) {
    const name = new Date(p.createdAt).toLocaleDateString([], { month: "long", year: "numeric" });
    if (!months.has(name)) months.set(name, []);
    months.get(name).push(p);
  }
  $("grid").replaceChildren(...[...months].map(([name, list]) => {
    const section = document.createElement("section");
    const ul = document.createElement("ul");
    ul.append(...list.map(tile));
    section.append(Object.assign(document.createElement("h2"), { textContent: name }), ul);
    return section;
  }));
  if (viewing) {
    viewing = pictures.find((p) => p.id === viewing.id) ?? null;
    if (viewing) $("viewMeta").textContent = `Sent ${when(viewing.createdAt)}. ${seen(viewing)}.`;
    else $("viewer").close();
  }
}
for (const b of document.querySelectorAll("[data-filter]")) {
  b.onclick = () => {
    filter = b.dataset.filter;
    for (const o of document.querySelectorAll("[data-filter]")) o.setAttribute("aria-pressed", String(o === b));
    drawGrid();
  };
}

function view(p) {
  viewing = p;
  $("viewImage").src = `/api/pictures/${p.id}/image`;
  $("viewImage").alt = p.caption || "Sent picture";
  $("viewCaption").textContent = p.caption;
  $("viewMeta").textContent = `Sent ${when(p.createdAt)}. ${seen(p)}.`;
  $("viewSave").href = `/api/pictures/${p.id}/image`;
  $("viewSave").download = `lovebox-${p.id}`;
  $("viewer").showModal();
}
$("viewer").addEventListener("close", () => { viewing = null; });
$("viewer").addEventListener("click", (e) => { if (e.target === $("viewer")) $("viewer").close(); });
$("viewClose").onclick = () => $("viewer").close();
$("viewShow").onclick = () => withButton($("viewShow"), "Sending", async () => {
  await api(`/pictures/${viewing.id}/show`, { method: "POST" });
  $("viewer").close();
  toast("It's back on its way to her frame");
});
$("viewDelete").onclick = () => {
  if (!confirm("Delete this picture here and from her frame? This can't be undone.")) return;
  withButton($("viewDelete"), "Deleting", async () => {
    await api(`/pictures/${viewing.id}`, { method: "DELETE" });
    $("viewer").close();
    await refresh();
  });
};

// ---------- start ----------

async function start() {
  try {
    await refresh();
  } catch (err) {
    if ($("login").hidden) { // not a sign-in problem, so keep trying
      toast(err.message);
      setTimeout(start, 5000);
    }
    return;
  }
  $("login").hidden = true;
  $("app").hidden = false;
  drawTools();
  live.start();
}
addEventListener("resize", drawTools);
start();
