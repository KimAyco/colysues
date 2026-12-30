const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { createRadio } = require("../radio");

const SECRET = "s".repeat(32);

function token(uid, room, secret = SECRET) {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const text = `${part({ alg: "HS256" })}.${part({ iss: "pixel-fishing-radio", uid, name: `P${uid}`, room, exp: Math.floor(Date.now() / 1000) + 60 })}`;
  return `${text}.${crypto.createHmac("sha256", secret).update(text).digest("base64url")}`;
}

/** Connects and keeps the numbers of whoever was heard, and the last list of who is on. */
function join(port, pass, choice = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const me = { ws, heard: [], on: null };
  return new Promise((done) => {
    ws.on("open", () => ws.send(JSON.stringify({ token: pass, ...choice })));
    ws.on("message", (data, isBinary) => {
      if (isBinary) return me.heard.push(data.readUInt32BE(0));
      if (String(data) === "ready") return done(me);
      const msg = JSON.parse(data);
      if (msg.on) me.on = msg.on.map((p) => p.id).sort();
    });
    ws.on("close", (code) => done({ ...me, code }));
  });
}

const soon = () => new Promise((done) => setTimeout(done, 200));

test("who hears whom: this room, everybody, or one player, and a forged pass gets nowhere", async (t) => {
  const radio = createRadio({ secret: SECRET, origins: "" });
  const port = await radio.listen(0);
  t.after(() => radio.close());

  const ann = await join(port, token(1, "w0001-1"));
  const bob = await join(port, token(2, "w0001-1"));
  const far = await join(port, token(3, "w0002-1"), { listen: "all" });
  const fan = await join(port, token(4, "w0003-1"), { listen: 1 });
  assert.strictEqual((await join(port, token(5, "w0001-1", "x".repeat(32)))).code, 4002);
  const all = [ann, bob, far, fan];
  const say = async (who) => {
    all.forEach((p) => (p.heard.length = 0));
    who.ws.send(Buffer.from([1, 2, 3]));
    await soon();
    return all.map((p) => p.heard.join());
  };

  // said to this room only: nobody elsewhere gets it, whatever they listen to
  assert.deepStrictEqual(await say(ann), ["", "1", "", ""]);
  ann.ws.send(JSON.stringify({ talk: "all" }));
  // said to everybody: heard by those who listen to all, to Ann, or are here
  assert.deepStrictEqual(await say(ann), ["", "1", "1", "1"]);
  bob.ws.send(JSON.stringify({ talk: "all" }));
  assert.deepStrictEqual(await say(bob), ["2", "", "2", ""]);

  far.ws.send(JSON.stringify({ who: 1 }));
  await soon();
  assert.deepStrictEqual(far.on, [1, 2]);
});
