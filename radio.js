// Pixel Fishing radio: passes voice between players. Nothing is kept.
// Runs as a service of its own (`node radio.js`), apart from the Colyseus server in server.js.
//
// A browser connects, sends { token, talk, listen } first (the token is made by the game's PHP, see app/rooms.php)
// and from then on sends sound as binary frames.
//   talk:   "here" (those in the same room) or "all" (everybody, wherever they are)
//   listen: "here", "all", or a player's number to hear only them
// What is "here" for its sender never leaves the room. A listener gets each frame with the sender's number in front
// (4 bytes, big endian), and before the first one { is: [number, name] }. { who: 1 } asks who can be heard.
const http = require("node:http");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");

/** 8000 bytes of sound a second, and a little room for a slow line that sends late */
const BYTES_PER_SECOND = 10_000;
const BURST = 24_000;
const MAX_FRAME = 2048;
/** a listener this far behind misses frames instead of hearing old ones */
const BEHIND = 24_000;
const AUTH_MS = 5000;

function readToken(token, secret, now = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string" || token.length > 2048) return null;
  const [head, body, signature, more] = token.split(".");
  if (!signature || more !== undefined) return null;
  const expected = crypto.createHmac("sha256", secret).update(`${head}.${body}`).digest();
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    const good = p.iss === "pixel-fishing-radio" && Number.isInteger(p.uid) && p.uid > 0 && p.uid <= 0xffffffff
      && typeof p.name === "string" && typeof p.room === "string" && Number.isInteger(p.exp) && p.exp > now;
    return good ? { uid: p.uid, name: p.name, room: p.room, exp: p.exp } : null;
  } catch {
    return null;
  }
}

function createRadio({ secret = process.env.RADIO_SECRET, origins = process.env.ALLOWED_ORIGINS } = {}) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("RADIO_SECRET must have at least 32 characters");
  const allowed = String(origins || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  /** player's number -> their socket, with `me`, `talk`, `listen` and the names it was told */
  const lines = new Map();

  const server = http.createServer((req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 404, { "Content-Type": "text/plain" });
    res.end(req.url === "/health" ? "ok" : "not found");
  });
  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_FRAME,
    verifyClient: ({ origin }) => !allowed.length || allowed.includes(origin),
  });

  /** May `from` be heard by `to` at all? */
  const reaches = (from, to) => from.talk === "all" || from.me.room === to.me.room;
  const wants = (to, from) => (to.listen === "all" ? true : to.listen === "here" ? to.me.room === from.me.room : to.listen === from.me.uid);

  const choose = (ws, msg) => {
    if (msg.talk === "here" || msg.talk === "all") ws.talk = msg.talk;
    if (msg.listen === "here" || msg.listen === "all" || (Number.isInteger(msg.listen) && msg.listen > 0)) ws.listen = msg.listen;
  };

  wss.on("connection", (ws) => {
    let budget = BURST;
    let last = Date.now();
    let asked = 0;
    ws.me = null;
    ws.deadline = 0; // the pass's expiry; past it the line closes unless a fresh pass has come in (see below)
    ws.talk = "here";
    ws.listen = "here";
    ws.told = new Set();
    ws.alive = true;
    ws.on("pong", () => (ws.alive = true));
    ws.on("error", () => ws.terminate());
    const wait = setTimeout(() => ws.close(4001, "no token"), AUTH_MS);

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        let msg;
        try {
          msg = JSON.parse(data.toString()) ?? {};
        } catch {
          msg = {};
        }
        if (!ws.me) {
          ws.me = readToken(msg.token, secret);
          if (!ws.me) return ws.close(4002, "bad token");
          ws.deadline = ws.me.exp * 1000;
          clearTimeout(wait);
          choose(ws, msg);
          lines.get(ws.me.uid)?.close(4003, "connected again");
          lines.set(ws.me.uid, ws);
          return ws.send("ready");
        }
        // a fresh pass keeps the line open and follows the player to a new room; the game only hands one out to a
        // seated, non-banned player, so a banned player or one who left can't refresh and drops at the deadline below.
        if (typeof msg.token === "string") {
          const next = readToken(msg.token, secret);
          if (next && next.uid === ws.me.uid) {
            ws.me = next;
            ws.deadline = next.exp * 1000;
          }
        }
        choose(ws, msg);
        if (msg.who && Date.now() - asked > 500) {
          asked = Date.now();
          const on = [];
          for (const other of lines.values()) {
            if (other !== ws && reaches(other, ws)) on.push({ id: other.me.uid, name: other.me.name, room: other.me.room });
          }
          ws.send(JSON.stringify({ on: on.slice(0, 100) }));
        }
        return;
      }
      if (!ws.me) return ws.close(4002, "bad token");
      const now = Date.now();
      budget = Math.min(BURST, budget + ((now - last) * BYTES_PER_SECOND) / 1000);
      last = now;
      if (data.length > budget) return;
      budget -= data.length;
      const frame = Buffer.allocUnsafe(data.length + 4);
      frame.writeUInt32BE(ws.me.uid, 0);
      data.copy(frame, 4);
      for (const other of lines.values()) {
        if (other === ws || other.readyState !== other.OPEN || other.bufferedAmount >= BEHIND) continue;
        if (!reaches(ws, other) || !wants(other, ws)) continue;
        if (!other.told.has(ws.me.uid)) {
          other.told.add(ws.me.uid);
          other.send(JSON.stringify({ is: [ws.me.uid, ws.me.name] }));
        }
        other.send(frame);
      }
    });

    ws.on("close", () => {
      clearTimeout(wait);
      if (ws.me && lines.get(ws.me.uid) === ws) lines.delete(ws.me.uid);
    });
  });

  // lines that died without saying so
  const sweep = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }, 30_000);
  // close a line once its pass has run out and no fresh one came in: this is what ends a banned player's voice,
  // and stops someone who left a room from being heard or from listening in, within a pass lifetime.
  const expire = setInterval(() => {
    const now = Date.now();
    for (const ws of wss.clients) {
      if (ws.me && ws.deadline && now > ws.deadline) ws.close(4004, "pass expired");
    }
  }, 10_000);
  server.on("close", () => {
    clearInterval(sweep);
    clearInterval(expire);
  });

  return {
    server,
    listen: (port) => new Promise((done) => server.listen(port, () => done(server.address().port))),
    close: () => {
      for (const ws of wss.clients) ws.terminate();
      return new Promise((done) => server.close(done));
    },
  };
}

module.exports = { createRadio, readToken };

if (require.main === module) {
  createRadio()
    .listen(Number(process.env.PORT) || 2568)
    .then((port) => console.log(`Radio listening on ${port}`));
}
