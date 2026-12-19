import { DurableObject } from "cloudflare:workers";

// ---------- Settings you can tweak ----------
const CHAT_MS = 5 * 60 * 1000;      // length of one chat window
const WAIT_FALLBACK_MS = 8000;      // after this, interest-matching relaxes to "anyone"
const BAN_MS = 24 * 60 * 60 * 1000; // temporary ban length after 3 reports
const MAX_ONLINE = 5000;            // safety cap on simultaneous connections
const REACTIONS = ["😂", "❤️", "🔥", "😮", "👏", "💀"];

const SPARKS = [
  "What's a small thing that made you happy this week?",
  "If you could teleport anywhere right now, where would you go?",
  "What's the worst advice you've ever been given?",
  "Which movie can you quote almost word for word?",
  "What skill would you learn instantly if you could?",
  "What's your most irrational fear?",
  "Describe your day using only a movie title.",
  "What's the best meal you've ever had?",
  "If your life had a soundtrack, what's playing right now?",
  "What did you believe as a kid that turned out to be wrong?",
  "Would you rather speak every language or play every instrument?",
  "What's your most unpopular opinion?",
  "What would you do with a free day and no phone?",
  "What would you tell your 15-year-old self?",
  "Pineapple on pizza: yes or no, and defend it.",
  "What's the weirdest thing you've ever eaten?",
  "What's a place you've never been but feel like you know?",
  "What's the last thing that made you laugh out loud?",
  "Which fictional world would you live in?",
  "What's a tiny habit that changed your life?",
  "Morning person or night owl? Prove it.",
  "What's the most useless talent you have?",
  "Who would you invite to dinner, living or not?",
  "What song do you secretly love?",
  "What's your go-to comfort show?",
  "If you could only eat one food forever, what is it?",
  "What are you proud of that nobody knows about?",
  "Which app wastes most of your time?",
  "What would your superhero name be?",
  "What's the best compliment you've ever received?",
  "Cats, dogs, or something more unusual?",
  "What's the best trip you've ever taken?",
  "If you could add one rule to the world, what would it be?",
  "Two truths and a lie. Go, and the other person guesses.",
  "Rate the last thing you watched out of 10 and defend it.",
  "Tea or coffee? Wrong answers only.",
];

// Blocks links, handles, emails and phone numbers (keeps people from moving chats off-site
// and cuts spam). Extend this list as you see abuse.
const BLOCKED = /(https?:\/\/|www\.|\b[a-z0-9-]{2,}\.(com|net|org|io|me|gg|ly|co|in|app|xyz|tv|link|ru|cc)\b|@\w{3,}|(?:\d[\s\-().]*){9,})/i;

// ---------- Entry point ----------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("Expected a WebSocket", { status: 426 });
      }
      // Allow the Pages website and the Worker itself.
const origin = request.headers.get("Origin");
if (origin) {
  let originHost = "";
  try { originHost = new URL(origin).host; } catch (e) {}
  const allowedOrigins = new Set([
    "spark5.pages.dev",
    url.host
  ]);
  if (!allowedOrigins.has(originHost)) {
    return new Response("Forbidden", { status: 403 });
  }
}
      const stub = env.LOBBY.get(env.LOBBY.idFromName("global"));
      return stub.fetch(request);
    }

    if (url.pathname === "/health") return new Response("ok");

    // Everything else is a static file from /public
    return env.ASSETS.fetch(request);
  },
};

// ---------- Helpers ----------
function cleanTags(t) {
  if (!Array.isArray(t)) return [];
  const out = [];
  for (const x of t.slice(0, 3)) {
    const s = String(x).toLowerCase().replace(/[^a-z0-9 ]/g, "").trim().slice(0, 16);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function cleanRoom(r) {
  const s = typeof r === "string" ? r.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 12) : "";
  return s.length >= 6 ? s : "";
}

async function hashIp(ip) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("spark5|" + ip));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------- The lobby: one Durable Object that matches and relays ----------
export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS strikes (h TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0, ts INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0)"
    );
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected a WebSocket", { status: 426 });
    }
    if (this.ctx.getWebSockets().length >= MAX_ONLINE) {
      return new Response("Busy", { status: 503 });
    }

    const h = await hashIp(request.headers.get("CF-Connecting-IP") || "unknown");
    const row = this.ctx.storage.sql.exec("SELECT until FROM strikes WHERE h = ?", h).toArray()[0];
    if (row && row.until > Date.now()) return new Response("Banned", { status: 403 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 10);

    // Tagging with the id lets us find a socket's partner instantly.
    this.ctx.acceptWebSocket(server, [id]);
    this.save(server, {
      id, h, st: "idle", tags: [], room: "", p: "", end: 0, ext: 0,
      since: 0, last: 0, lr: 0, lp: "", lph: "", rp: "",
    });
    this.send(server, { t: "hello", n: this.ctx.getWebSockets().length });

    return new Response(null, { status: 101, webSocket: client });
  }

  // --- small utilities ---
  get(ws) { try { return ws.deserializeAttachment(); } catch (e) { return null; } }
  save(ws, a) { try { ws.serializeAttachment(a); } catch (e) { /* socket may be closed */ } }
  send(ws, o) { try { ws.send(JSON.stringify(o)); } catch (e) { /* socket may be closed */ } }
  partnerOf(a) { return a.p ? this.ctx.getWebSockets(a.p)[0] || null : null; }

  // --- incoming messages ---
  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > 1500) return;
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== "string") return;
    const a = this.get(ws);
    if (!a) return;
    const now = Date.now();

    switch (m.t) {
      case "ping":
        this.send(ws, { t: "pong", n: this.ctx.getWebSockets().length });
        return;

      case "find": {
        if (a.st === "chat") this.endChat(ws, a, "skipped");
        a.tags = cleanTags(m.tags);
        a.room = cleanRoom(m.room);
        a.st = "wait";
        a.since = now;
        this.save(ws, a);
        this.send(ws, { t: "waiting" });
        this.tryMatch(ws, a, now);
        return;
      }

      case "poke": // client nudges every few seconds while waiting, so interest-matching can relax
        if (a.st === "wait") this.tryMatch(ws, a, now);
        return;

      case "stop":
        this.endChat(ws, a, "left");
        return;

      case "msg":
        this.onText(ws, a, m, now);
        return;

      case "typing": {
        if (a.st !== "chat") return;
        const b = this.partnerOf(a);
        if (b) this.send(b, { t: "typing", on: !!m.on });
        return;
      }

      case "react": {
        if (a.st !== "chat" || !REACTIONS.includes(m.e)) return;
        if (now - a.lr < 300) return;
        a.lr = now;
        this.save(ws, a);
        const b = this.partnerOf(a);
        if (b) this.send(b, { t: "react", e: m.e });
        return;
      }

      case "extend": {
        if (a.st !== "chat" || now > a.end) return;
        const b = this.partnerOf(a);
        if (!b) return;
        const ba = this.get(b);
        if (!ba || ba.st !== "chat" || ba.p !== a.id) return;
        if (ba.ext) {
          a.end += CHAT_MS;
          ba.end = a.end;
          a.ext = 0;
          ba.ext = 0;
          this.save(ws, a);
          this.save(b, ba);
          this.send(ws, { t: "extended", left: a.end - now });
          this.send(b, { t: "extended", left: a.end - now });
        } else {
          a.ext = 1;
          this.save(ws, a);
          this.send(b, { t: "extwant" });
        }
        return;
      }

      case "report": {
        const partnerId = a.st === "chat" ? a.p : a.lp;
        if (!partnerId || a.rp === partnerId) {
          this.send(ws, { t: "reported" });
          return;
        }
        const b = this.ctx.getWebSockets(partnerId)[0] || null;
        const ba = b ? this.get(b) : null;
        const target = ba ? ba.h : a.lph;
        a.rp = partnerId;
        if (target && target !== a.h) {
          const banned = this.strike(target);
          if (banned && b) {
            try { b.close(4003, "banned"); } catch (e) { /* ignore */ }
          }
        }
        if (a.st === "chat") this.endChat(ws, a, "skipped");
        else this.save(ws, a);
        this.send(ws, { t: "reported" });
        return;
      }
    }
  }

  onText(ws, a, m, now) {
    if (a.st !== "chat") return;
    if (now > a.end + 3000) { this.send(ws, { t: "over" }); return; }
    if (now - a.last < 400) { this.send(ws, { t: "slow" }); return; }
    const x = typeof m.x === "string" ? m.x.replace(/\s+/g, " ").trim().slice(0, 400) : "";
    if (!x) return;
    if (BLOCKED.test(x)) { this.send(ws, { t: "blocked" }); return; }
    const b = this.partnerOf(a);
    if (!b) {
      this.endChat(ws, a, "left");
      this.send(ws, { t: "ended", why: "left" });
      return;
    }
    a.last = now;
    this.save(ws, a);
    this.send(b, { t: "msg", x });
  }

  // --- matching ---
  tryMatch(ws, a, now) {
    let best = null;
    let bestAtt = null;
    let bestScore = -1;

    for (const s of this.ctx.getWebSockets()) {
      if (s === ws) continue;
      const b = this.get(s);
      if (!b || b.st !== "wait") continue;

      let score;
      if (a.room || b.room) {
        if (a.room !== b.room) continue; // private rooms only match each other
        score = 1000;
      } else {
        if (b.id === a.lp || a.id === b.lp) continue; // no instant rematch with the last person
        const overlap = a.tags.filter((t) => b.tags.includes(t)).length;
        const open = !a.tags.length || !b.tags.length;
        const patient = now - a.since > WAIT_FALLBACK_MS || now - b.since > WAIT_FALLBACK_MS;
        if (!overlap && !open && !patient) continue;
        score = overlap * 100 + (open ? 5 : 0) + Math.min((now - b.since) / 1000, 60) * 0.1;
      }
      if (score > bestScore) { best = s; bestAtt = b; bestScore = score; }
    }
    if (!best) return;

    const end = now + CHAT_MS;
    const spark = SPARKS[Math.floor(Math.random() * SPARKS.length)];
    const shared = a.tags.filter((t) => bestAtt.tags.includes(t));
    const friend = !!(a.room && a.room === bestAtt.room);

    for (const [sock, att, other] of [[ws, a, bestAtt], [best, bestAtt, a]]) {
      att.st = "chat";
      att.p = other.id;
      att.end = end;
      att.ext = 0;
      att.since = 0;
      this.save(sock, att);
      this.send(sock, { t: "match", spark, left: CHAT_MS, shared, friend });
    }
  }

  // --- ending chats ---
  endChat(ws, a, why) {
    if (a.st === "chat") {
      const b = this.partnerOf(a);
      let theirHash = "";
      if (b) {
        const ba = this.get(b);
        if (ba && ba.p === a.id) {
          theirHash = ba.h;
          ba.st = "idle";
          ba.p = "";
          ba.lp = a.id;
          ba.lph = a.h;
          this.save(b, ba);
          this.send(b, { t: "ended", why });
        }
      }
      a.lp = a.p;
      a.lph = theirHash || a.lph;
    }
    a.st = "idle";
    a.p = "";
    a.since = 0;
    this.save(ws, a);
  }

  async webSocketClose(ws) {
    const a = this.get(ws);
    if (a) this.endChat(ws, a, "left");
    try { ws.close(1000, "bye"); } catch (e) { /* ignore */ }
  }

  async webSocketError(ws) {
    const a = this.get(ws);
    if (a) this.endChat(ws, a, "left");
  }

  // --- moderation: 3 reports within 24h = 24h ban ---
  strike(h) {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const r = sql.exec("SELECT n, ts FROM strikes WHERE h = ?", h).toArray()[0];
    let n = r && now - r.ts < BAN_MS ? r.n + 1 : 1;
    let until = 0;
    if (n >= 3) { until = now + BAN_MS; n = 0; }
    sql.exec(
      "INSERT INTO strikes (h, n, ts, until) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(h) DO UPDATE SET n = excluded.n, ts = excluded.ts, until = MAX(strikes.until, excluded.until)",
      h, n, now, until
    );
    return until > 0;
  }
}
