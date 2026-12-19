import { DurableObject } from "cloudflare:workers";

// Everything lives in one Durable Object: the picture files, their notes, and
// the live connections to the frame and to your open browser tabs.

const SESSION_DAYS = 180;
const MAX_IMAGE = 1_800_000; // a Durable Object row holds at most 2 MB
const MAX_THUMB = 100_000;
const MAX_CAPTION = 140;
const LOGIN_TRIES = 8;
const LOGIN_WINDOW = 15 * 60_000;
const FRAME_TIMEOUT = 75_000; // the frame checks in every 25 seconds

const enc = new TextEncoder();

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const fail = (status, error) => json({ error }, status);

async function sameText(a, b) {
  const [x, y] = await Promise.all(
    [a, b].map((s) => crypto.subtle.digest("SHA-256", enc.encode(String(s)))),
  );
  return crypto.subtle.timingSafeEqual(x, y);
}

// The passcode is part of the key, so changing it signs every device out.
async function sign(env, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`${env.SESSION_SECRET}\n${env.PASSCODE}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function imageType(bytes) {
  const b = new Uint8Array(bytes);
  const at = (i, ...v) => v.every((x, n) => b[i + n] === x);
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    if (!env.PASSCODE || !env.FRAME_TOKEN || !env.SESSION_SECRET) {
      return fail(503, "Setup isn't finished. Run the setup command again.");
    }
    return env.BOX.get(env.BOX.idFromName("main")).fetch(request);
  },
};

export class Box extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS pictures (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        caption TEXT NOT NULL,
        type TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        sent_at INTEGER NOT NULL,
        shown_at INTEGER,
        image BLOB NOT NULL,
        thumb BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS pictures_sent ON pictures (sent_at);
      CREATE TABLE IF NOT EXISTS logins (ip TEXT PRIMARY KEY, fails INTEGER, until INTEGER);
    `);
    // Added after the first release, so existing boxes need the extra column.
    const columns = this.sql.exec("PRAGMA table_info(pictures)").toArray();
    if (!columns.some((c) => c.name === "removed_at")) {
      this.sql.exec("ALTER TABLE pictures ADD COLUMN removed_at INTEGER");
    }
    // Answers the frame's check-ins without waking the object up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (err) {
      console.error(err);
      return fail(500, "Something went wrong on the server. Try again.");
    }
  }

  async role(request) {
    const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
    if (bearer) return (await sameText(bearer, this.env.FRAME_TOKEN)) ? "frame" : null;
    const cookie = request.headers.get("cookie")?.match(/(?:^|;\s*)session=(\d+)\.([0-9a-f]+)/);
    if (!cookie || Number(cookie[1]) < Date.now()) return null;
    return (await sameText(cookie[2], await sign(this.env, cookie[1]))) ? "sender" : null;
  }

  async route(request) {
    const url = new URL(request.url);
    const path = url.pathname.slice(4);
    const method = request.method;
    const key = `${method} ${path}`;

    // Browsers always send Origin on writes and live connections.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return fail(403, "Wrong site.");

    if (key === "POST /login") return this.login(request, url);

    const role = await this.role(request);
    if (!role) return fail(401, "Sign in first.");

    if (key === "GET /live") return this.live(request, role);
    if (key === "GET /pictures") return json({ pictures: this.list(role) });

    const file = path.match(/^\/pictures\/(\d+)\/(image|thumb)$/);
    if (file && method === "GET") return this.file(Number(file[1]), file[2]);

    const one = path.match(/^\/pictures\/(\d+)(\/show)?$/);
    if (role === "frame" && one && method === "DELETE" && !one[2]) return this.takeDown(Number(one[1]));
    if (role !== "sender") return fail(403, "Not allowed.");

    if (key === "GET /status") return json(this.status());
    if (key === "POST /pictures") return this.add(request);
    if (key === "POST /logout") return json({ ok: true }, 200, { "set-cookie": this.cookie("", 0, url) });

    if (one && method === "POST" && one[2]) return this.showAgain(Number(one[1]));
    if (one && method === "DELETE" && !one[2]) return this.remove(Number(one[1]));
    return fail(404, "Not found.");
  }

  cookie(value, maxAge, url) {
    const secure = url.protocol === "https:" ? "; Secure" : "";
    return `session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
  }

  async login(request, url) {
    const ip = request.headers.get("cf-connecting-ip") ?? "local";
    const now = Date.now();
    this.sql.exec("DELETE FROM logins WHERE until < ?", now);
    // Count the attempt before checking it, so parallel guesses can't slip through.
    const { fails } = this.sql
      .exec(
        `INSERT INTO logins VALUES (?, 1, ?)
         ON CONFLICT (ip) DO UPDATE SET fails = fails + 1 RETURNING fails`,
        ip,
        now + LOGIN_WINDOW,
      )
      .one();
    if (fails > LOGIN_TRIES) return fail(429, "Too many tries. Wait 15 minutes, then try again.");

    const { passcode = "" } = await request.json().catch(() => ({}));
    if (!(await sameText(passcode, this.env.PASSCODE))) return fail(401, "That passcode isn't right.");

    this.sql.exec("DELETE FROM logins WHERE ip = ?", ip);
    const seconds = SESSION_DAYS * 86400;
    const expires = String(now + seconds * 1000);
    const token = `${expires}.${await sign(this.env, expires)}`;
    return json({ ok: true }, 200, { "set-cookie": this.cookie(token, seconds, url) });
  }

  list(role) {
    return this.sql
      .exec(
        `SELECT id, kind, caption, created_at AS createdAt, sent_at AS sentAt, shown_at AS shownAt,
                removed_at AS removedAt
         FROM pictures ${role === "frame" ? "WHERE removed_at IS NULL" : ""} ORDER BY sent_at DESC, id DESC`,
      )
      .toArray();
  }

  file(id, which) {
    const row = this.sql
      .exec(`SELECT type, ${which === "thumb" ? "thumb" : "image"} AS data FROM pictures WHERE id = ?`, id)
      .toArray()[0];
    if (!row) return fail(404, "That picture was deleted.");
    return new Response(row.data, {
      headers: {
        "content-type": which === "thumb" ? "image/jpeg" : row.type,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      },
    });
  }

  // Always later than anything already sent, so "newest" is never ambiguous.
  nextSentAt() {
    const { last } = this.sql.exec("SELECT MAX(sent_at) AS last FROM pictures").one();
    return Math.max(Date.now(), (last ?? 0) + 1);
  }

  async add(request) {
    if (Number(request.headers.get("content-length") ?? 0) > MAX_IMAGE + MAX_THUMB + 10_000) {
      return fail(413, "That picture is too big to send.");
    }
    const form = await request.formData();
    const image = form.get("image");
    const thumb = form.get("thumb");
    if (!(image instanceof Blob) || !(thumb instanceof Blob)) return fail(400, "No picture was attached.");
    if (image.size > MAX_IMAGE || thumb.size > MAX_THUMB) return fail(413, "That picture is too big to send.");

    const [imageData, thumbData] = await Promise.all([image.arrayBuffer(), thumb.arrayBuffer()]);
    const type = imageType(imageData);
    if (!type || imageType(thumbData) !== "image/jpeg") return fail(415, "That file isn't a picture.");

    const kind = form.get("kind") === "photo" ? "photo" : "drawing";
    const caption = String(form.get("caption") ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_CAPTION);
    const now = Date.now();
    const { id } = this.sql
      .exec(
        `INSERT INTO pictures (kind, caption, type, created_at, sent_at, image, thumb)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        kind, caption, type, now, this.nextSentAt(), imageData, thumbData,
      )
      .one();
    this.broadcast({ type: "changed" });
    return json({ id, frameOnline: this.status().online }, 201);
  }

  showAgain(id) {
    const changed = this.sql
      .exec("UPDATE pictures SET sent_at = ?, shown_at = NULL, removed_at = NULL WHERE id = ? RETURNING id", this.nextSentAt(), id)
      .toArray();
    if (!changed.length) return fail(404, "That picture was deleted.");
    this.broadcast({ type: "changed" });
    return json({ ok: true, frameOnline: this.status().online });
  }

  // Deleting on the frame only takes a picture off the frame. The sender keeps
  // it, and can send it back with "Show it again".
  takeDown(id) {
    this.sql.exec("UPDATE pictures SET removed_at = ? WHERE id = ? AND removed_at IS NULL", Date.now(), id);
    this.broadcast({ type: "changed" });
    return json({ ok: true });
  }

  remove(id) {
    this.sql.exec("DELETE FROM pictures WHERE id = ?", id);
    this.broadcast({ type: "changed" });
    return json({ ok: true });
  }

  // ---- live connections ----

  live(request, role) {
    if (request.headers.get("upgrade") !== "websocket") return fail(426, "Expected a live connection.");
    const [client, server] = Object.values(new WebSocketPair());
    if (role === "frame") {
      for (const old of this.ctx.getWebSockets("frame")) old.close(4000, "replaced");
    }
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ since: Date.now() });
    if (role === "frame") {
      this.ctx.storage.kv.put("lastSeen", Date.now());
      this.sendStatus();
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  status(leaving) {
    let lastSeen = this.ctx.storage.kv.get("lastSeen") ?? null;
    let online = false;
    for (const ws of this.ctx.getWebSockets("frame")) {
      if (ws === leaving || ws.readyState !== WebSocket.OPEN) continue;
      const beat = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? ws.deserializeAttachment().since;
      lastSeen = Math.max(lastSeen ?? 0, beat);
      if (Date.now() - beat < FRAME_TIMEOUT) online = true;
    }
    return { online, lastSeen };
  }

  broadcast(message, tag) {
    const text = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets(tag)) {
      try {
        ws.send(text);
      } catch {
        // already closing
      }
    }
  }

  sendStatus(leaving) {
    this.broadcast({ type: "status", ...this.status(leaving) }, "sender");
  }

  webSocketMessage(ws, text) {
    if (!this.ctx.getTags(ws).includes("frame")) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg?.type !== "shown") return;
    const updated = this.sql
      .exec(
        "UPDATE pictures SET shown_at = ? WHERE id = ? AND sent_at = ? AND shown_at IS NULL RETURNING id",
        Date.now(), Number(msg.id) || 0, Number(msg.sentAt) || 0,
      )
      .toArray();
    if (updated.length) this.broadcast({ type: "changed" }, "sender");
  }

  webSocketClose(ws) {
    if (!this.ctx.getTags(ws).includes("frame")) return;
    this.ctx.storage.kv.put("lastSeen", Math.max(this.status().lastSeen ?? 0, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0));
    this.sendStatus(ws);
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }
}
