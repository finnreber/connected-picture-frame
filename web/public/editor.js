// The picture editor. Three layers: paper color, photo, drawing.
// Everything uses the frame's own pixels, so what you see is what she gets.

const W = 800;
const H = 480;
const MAX_PHOTO = 2400;
const DRAFT = "lovebox-draft";

const makeCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });
const toBlob = (canvas, type, quality) =>
  new Promise((ok, no) => canvas.toBlob((b) => (b ? ok(b) : no(new Error("The picture couldn't be saved. Try again."))), type, quality));

export class Editor {
  mode = "draw";
  color = "#1d1d24";
  size = 8;
  erasing = false;
  paper = "#ffffff";
  photo = null; // { img, x, y, scale, turn, tilt, flip }
  ops = []; // strokes and clears, oldest first
  undone = [];
  caption = "";

  constructor(canvas, { onChange }) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.ink = makeCanvas(W, H);
    this.inkCtx = this.ink.getContext("2d");
    this.onChange = onChange;
    this.pointers = new Map();
    canvas.addEventListener("pointerdown", (e) => this.down(e));
    canvas.addEventListener("pointermove", (e) => this.move(e));
    for (const t of ["pointerup", "pointercancel"]) canvas.addEventListener(t, (e) => this.up(e));
    canvas.addEventListener("wheel", (e) => {
      if (this.mode !== "photo" || !this.photo) return;
      e.preventDefault();
      this.zoomBy(Math.exp(-e.deltaY * 0.0015), this.point(e));
    }, { passive: false });
    this.render();
  }

  get isEmpty() {
    return !this.photo && !this.visibleOps().some((op) => !op.erase);
  }

  get isBlank() {
    return !this.visibleOps().length;
  }

  // ---- pointer input ----

  point(e) {
    const r = this.canvas.getBoundingClientRect();
    const b = parseFloat(getComputedStyle(this.canvas).borderLeftWidth) || 0;
    return { x: ((e.clientX - r.left - b) / (r.width - 2 * b)) * W, y: ((e.clientY - r.top - b) / (r.height - 2 * b)) * H };
  }

  down(e) {
    if (e.button > 0) return;
    e.preventDefault();
    document.activeElement?.blur();
    try { this.canvas.setPointerCapture(e.pointerId); } catch { /* already lifted */ }
    const p = this.point(e);
    if (this.mode === "photo") {
      this.pointers.set(e.pointerId, p);
      return;
    }
    if (this.stroke) return; // one finger draws; ignore a resting palm
    this.stroke = { id: e.pointerId, color: this.color, size: this.size, erase: this.erasing, points: [round(p)] };
    this.drawOp(this.stroke);
    this.render();
  }

  move(e) {
    if (this.mode === "photo") return this.movePhoto(e);
    if (this.stroke?.id !== e.pointerId) return;
    const events = e.getCoalescedEvents?.() ?? [];
    for (const ev of events.length ? events : [e]) {
      const p = round(this.point(ev));
      const last = this.stroke.points.at(-1);
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) < 1.5) continue;
      this.stroke.points.push(p);
      this.drawOp(this.stroke, this.stroke.points.length - 1);
    }
    this.render();
  }

  up(e) {
    this.pointers.delete(e.pointerId);
    if (this.stroke?.id !== e.pointerId) return;
    const { id, ...op } = this.stroke;
    this.stroke = null;
    this.drawTail(this.inkCtx, op);
    this.push(op);
  }

  movePhoto(e) {
    const before = this.pointers.get(e.pointerId);
    if (!before || !this.photo) return;
    const now = this.point(e);
    const other = [...this.pointers].find(([id]) => id !== e.pointerId)?.[1];
    this.pointers.set(e.pointerId, now);
    const ph = this.photo;
    if (other) {
      const factor = Math.hypot(now.x - other.x, now.y - other.y) / Math.max(1, Math.hypot(before.x - other.x, before.y - other.y));
      ph.x += (now.x - before.x) / 2;
      ph.y += (now.y - before.y) / 2;
      this.zoomBy(factor, { x: (now.x + other.x) / 2, y: (now.y + other.y) / 2 });
    } else {
      ph.x += now.x - before.x;
      ph.y += now.y - before.y;
      this.keepVisible();
      this.render();
    }
  }

  // ---- drawing ----

  // Smooth curves through the midpoints. Each piece depends only on earlier
  // points, so live drawing and redrawing after undo look identical.
  drawOp(op, from = 0) {
    const c = this.inkCtx;
    c.globalCompositeOperation = op.erase ? "destination-out" : "source-over";
    c.strokeStyle = c.fillStyle = op.erase ? "#000" : op.color;
    c.lineWidth = op.size;
    c.lineCap = c.lineJoin = "round";
    const p = op.points;
    const mid = (i) => [(p[i - 1][0] + p[i][0]) / 2, (p[i - 1][1] + p[i][1]) / 2];
    if (from === 0) {
      c.beginPath();
      c.arc(p[0][0], p[0][1], op.size / 2, 0, 7);
      c.fill();
    }
    for (let i = Math.max(1, from); i < p.length; i++) {
      c.beginPath();
      c.moveTo(...(i === 1 ? p[0] : mid(i - 1)));
      c.quadraticCurveTo(...p[i - 1], ...mid(i));
      c.stroke();
    }
    c.globalCompositeOperation = "source-over";
  }

  // The last half-step, from the final midpoint to the fingertip. It's kept out
  // of the drawing layer until the stroke ends, or it would leave bumps.
  drawTail(c, op) {
    const p = op.points;
    if (p.length < 2) return;
    const [a, b] = [p.at(-2), p.at(-1)];
    c.globalCompositeOperation = op.erase ? "destination-out" : "source-over";
    c.strokeStyle = op.erase ? "#000" : op.color;
    c.lineWidth = op.size;
    c.lineCap = "round";
    c.beginPath();
    c.moveTo((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    c.lineTo(...b);
    c.stroke();
    c.globalCompositeOperation = "source-over";
  }

  visibleOps() {
    return this.ops.slice(this.ops.findLastIndex((op) => op.clear) + 1);
  }

  redraw() {
    this.inkCtx.clearRect(0, 0, W, H);
    for (const op of this.visibleOps()) {
      this.drawOp(op);
      this.drawTail(this.inkCtx, op);
    }
    this.changed();
  }

  push(op) {
    this.ops.push(op);
    this.undone = [];
    op.clear ? this.redraw() : this.changed();
  }
  undo() { if (this.ops.length) { this.undone.push(this.ops.pop()); this.redraw(); } }
  redo() { if (this.undone.length) { this.ops.push(this.undone.pop()); this.redraw(); } }
  clear() { if (this.visibleOps().length) this.push({ clear: true }); }

  // ---- photo ----

  async loadPhoto(file) {
    const full = await createImageBitmap(file, { imageOrientation: "from-image" });
    const k = Math.min(1, MAX_PHOTO / Math.max(full.width, full.height));
    const img = makeCanvas(Math.max(1, Math.round(full.width * k)), Math.max(1, Math.round(full.height * k)));
    const c = img.getContext("2d");
    c.imageSmoothingQuality = "high";
    c.drawImage(full, 0, 0, img.width, img.height);
    full.close();
    this.photo = { img, x: W / 2, y: H / 2, scale: 1, turn: 0, tilt: 0, flip: false };
    this.pointers.clear();
    this.mode = "photo";
    this.place("fill");
  }

  bounds() {
    const { img, turn } = this.photo;
    const side = turn % 180 !== 0;
    const w = side ? img.height : img.width;
    const h = side ? img.width : img.height;
    const fit = Math.min(W / w, H / h);
    return { w, h, fit, fill: Math.max(W / w, H / h), min: fit * 0.5, max: Math.max(W / w, H / h) * 8 };
  }

  place(how) {
    Object.assign(this.photo, { x: W / 2, y: H / 2, tilt: 0, scale: this.bounds()[how] });
    this.changed();
  }
  turn(by) {
    const filled = this.photo.scale >= this.bounds().fill * 0.999;
    const ratio = this.photo.scale / this.bounds().fill;
    this.photo.turn = (this.photo.turn + by + 360) % 360;
    this.photo.scale = filled ? this.bounds().fill * ratio : this.bounds().fit;
    this.photo.x = W / 2;
    this.photo.y = H / 2;
    this.changed();
  }
  adjust(values) { Object.assign(this.photo, values); this.changed(); }
  removePhoto() { this.photo = null; this.changed(); }

  // The zoom slider is logarithmic so each step feels the same size.
  get zoomPercent() {
    const b = this.bounds();
    return (Math.log(this.photo.scale / b.min) / Math.log(b.max / b.min)) * 100;
  }
  set zoomPercent(v) {
    const b = this.bounds();
    this.zoomBy((b.min * (b.max / b.min) ** (v / 100)) / this.photo.scale, { x: W / 2, y: H / 2 });
  }
  zoomBy(factor, at) {
    const ph = this.photo;
    const b = this.bounds();
    const next = Math.min(b.max, Math.max(b.min, ph.scale * factor));
    const k = next / ph.scale;
    ph.x = at.x + (ph.x - at.x) * k;
    ph.y = at.y + (ph.y - at.y) * k;
    ph.scale = next;
    this.keepVisible();
    this.changed();
  }
  keepVisible() {
    const ph = this.photo;
    const b = this.bounds();
    const rx = (b.w * ph.scale) / 2 + W / 2 - 60;
    const ry = (b.h * ph.scale) / 2 + H / 2 - 60;
    ph.x = Math.min(W / 2 + rx, Math.max(W / 2 - rx, ph.x));
    ph.y = Math.min(H / 2 + ry, Math.max(H / 2 - ry, ph.y));
  }

  // ---- everything else ----

  setMode(mode) { this.mode = mode; this.pointers.clear(); this.changed(); }
  setPaper(color) { this.paper = color; this.changed(); }

  changed() {
    this.render();
    this.saveDraft();
    this.onChange();
  }

  render() {
    const c = this.ctx;
    c.fillStyle = this.paper;
    c.fillRect(0, 0, W, H);
    if (this.photo) {
      const { img, x, y, scale, turn, tilt, flip } = this.photo;
      c.save();
      c.imageSmoothingQuality = "high";
      c.translate(x, y);
      c.rotate(((turn + tilt) * Math.PI) / 180);
      const side = turn % 180 !== 0; // flip left-to-right as seen on screen
      c.scale(scale * (flip && !side ? -1 : 1), scale * (flip && side ? -1 : 1));
      c.drawImage(img, -img.width / 2, -img.height / 2);
      c.restore();
    }
    c.drawImage(this.ink, 0, 0);
    if (this.stroke && !this.stroke.erase) this.drawTail(c, this.stroke);
  }

  async export() {
    this.render();
    let image = this.photo ? await toBlob(this.canvas, "image/jpeg", 0.92) : await toBlob(this.canvas, "image/png");
    if (image.size > 1_500_000) image = await toBlob(this.canvas, "image/jpeg", 0.92);
    const small = makeCanvas(320, 192);
    const c = small.getContext("2d");
    c.imageSmoothingQuality = "high";
    c.drawImage(this.canvas, 0, 0, 320, 192);
    return { image, thumb: await toBlob(small, "image/jpeg", 0.82) };
  }

  reset() {
    this.ops = [];
    this.undone = [];
    this.photo = null;
    this.caption = "";
    this.mode = "draw";
    this.redraw();
  }

  // Keeps an unfinished drawing if the phone locks or the page reloads.
  saveDraft(caption = this.caption) {
    this.caption = caption;
    try {
      localStorage.setItem(DRAFT, JSON.stringify({ ops: this.visibleOps(), paper: this.paper, caption }));
    } catch { /* storage is full or off; the drawing on screen is unaffected */ }
  }
  restoreDraft() {
    try {
      const d = JSON.parse(localStorage.getItem(DRAFT));
      if (d) Object.assign(this, { ops: d.ops, paper: d.paper, caption: d.caption });
    } catch { /* no usable draft */ }
    this.redraw();
    return this.caption;
  }
}

const round = (p) => [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10];
