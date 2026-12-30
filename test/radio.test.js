const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const WebSocket = require("ws");
const { createRadio } = require("../radio");

const SECRET = "s".repeat(32);

function token(seat, room, secret = SECRET) {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const text = `${part({ alg: "HS256" })}.${part({ iss: "pixel-fishing-radio", seat, room, exp: Math.floor(Date.now() / 1000) + 60 })}`;
  return `${text}.${crypto.createHmac("sha256", secret).update(text).digest("base64url")}`;
}

function join(port, pass) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const got = [];
  return new Promise((done) => {
    ws.on("open", () => ws.send(JSON.stringify({ token: pass })));
    ws.on("message", (data, isBinary) => (isBinary ? got.push(data) : done({ ws, got })));
    ws.on("close", (code) => done({ ws, got, code }));
  });
}

test("sound reaches the others in the same spot only, and a forged pass gets nowhere", async (t) => {
  const radio = createRadio({ secret: SECRET, origins: "" });
  const port = await radio.listen(0);
  t.after(() => radio.close());

  const ann = await join(port, token(1, "w0001-1"));
  const bob = await join(port, token(2, "w0001-1"));
  const far = await join(port, token(3, "w0001-2"));
  assert.strictEqual((await join(port, token(4, "w0001-1", "x".repeat(32)))).code, 4002);

  ann.ws.send(Buffer.from([1, 2, 3]));
  await new Promise((done) => setTimeout(done, 200));
  assert.deepStrictEqual([...bob.got[0]], [0, 0, 0, 1, 1, 2, 3]);
  assert.strictEqual(ann.got.length, 0);
  assert.strictEqual(far.got.length, 0);
});
