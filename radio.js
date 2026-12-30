// Pixel Fishing radio: passes voice from one player to the others in the same spot. Nothing is kept.
// Runs as a service of its own (`node radio.js`), apart from the Colyseus server in server.js.
//
// A browser connects, sends { "token": "..." } first (made by the game's PHP, see app/rooms.php) and from then on
// sends sound as binary frames. Every other listener in the same room gets the frame with the sender's seat
// in front of it (4 bytes, big endian).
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
    const good = p.iss === "pixel-fishing-radio" && Number.isInteger(p.seat) && p.seat > 0 && p.seat <= 0xffffffff
      && typeof p.room === "string" && Number.isInteger(p.exp) && p.exp > now;
    return good ? { seat: p.seat, room: p.room } : null;
  } catch {
    return null;
  }
}

function createRadio({ secret = process.env.RADIO_SECRET, origins = process.env.ALLOWED_ORIGINS } = {}) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("RADIO_SECRET must have at least 32 characters");
  const allowed = String(origins || "").split(",").map((s) => s.trim().replace(/\/$/, "")).filter(Boolean);
  /** room -> Map(seat -> socket) */
  const rooms = new Map();

  const server = http.createServer((req, res) => {
    res.writeHead(req.url === "/health" ? 200 : 404, { "Content-Type": "text/plain" });
    res.end(req.url === "/health" ? "ok" : "not found");
  });
  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_FRAME,
    verifyClient: ({ origin }) => !allowed.length || allowed.includes(origin),
  });

  wss.on("connection", (ws) => {
    let me = null;
    let budget = BURST;
    let last = Date.now();
    ws.alive = true;
    ws.on("pong", () => (ws.alive = true));
    ws.on("error", () => ws.terminate());
    const wait = setTimeout(() => ws.close(4001, "no token"), AUTH_MS);

    ws.on("message", (data, isBinary) => {
      if (!me) {
        let token;
        try {
          token = JSON.parse(data.toString()).token;
        } catch {}
        me = readToken(token, secret);
        if (!me) return ws.close(4002, "bad token");
        clearTimeout(wait);
        if (!rooms.has(me.room)) rooms.set(me.room, new Map());
        const room = rooms.get(me.room);
        room.get(me.seat)?.close(4003, "seat taken again");
        room.set(me.seat, ws);
        return ws.send("ready");
      }
      if (!isBinary) return;
      const now = Date.now();
      budget = Math.min(BURST, budget + ((now - last) * BYTES_PER_SECOND) / 1000);
      last = now;
      if (data.length > budget) return;
      budget -= data.length;
      const frame = Buffer.allocUnsafe(data.length + 4);
      frame.writeUInt32BE(me.seat, 0);
      data.copy(frame, 4);
      for (const [seat, other] of rooms.get(me.room) ?? []) {
        if (seat !== me.seat && other.readyState === other.OPEN && other.bufferedAmount < BEHIND) other.send(frame);
      }
    });

    ws.on("close", () => {
      clearTimeout(wait);
      const room = me && rooms.get(me.room);
      if (room?.get(me.seat) !== ws) return;
      room.delete(me.seat);
      if (!room.size) rooms.delete(me.room);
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
  server.on("close", () => clearInterval(sweep));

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
