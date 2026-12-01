import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const root = resolve(import.meta.dirname, "..");

async function listen(server) {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return server.address().port;
}

async function until(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
}

async function examplePage() {
  const html = await readFile(resolve(root, "example/index.html"), "utf8");
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const elements = Object.fromEntries(
    ["connect", "status", "messages", "send", "message", "send-button",
      "send-status", "config", "config-url", "config-method",
      "config-extra", "config-button", "config-view", "relay-connect",
      "relay-disconnect", "config-status", "config-result"].map((id) => [id, {
      value: "",
      textContent: "",
      disabled: false,
      addEventListener(event, callback) {
        this[event] = callback;
      }
    }])
  );
  const requests = { fetch: null };
  const document = {
    querySelector(selector) {
      return elements[selector.slice(1)];
    }
  };
  runInNewContext(script, {
    document,
    fetch: (...args) => requests.fetch(...args)
  });
  return { elements, requests };
}

test("example form posts text and reports relay failures", async () => {
  const { elements, requests } = await examplePage();
  let prevented = false;
  const event = { preventDefault() { prevented = true; } };
  elements.message.value = "Hello <world>";
  requests.fetch = async (url, options) => {
    assert.equal(url, "/message/post/");
    assert.equal(options.method, "POST");
    assert.equal(options.body, "Hello <world>");
    assert.equal(elements["send-button"].disabled, true);
    return { ok: true };
  };
  await elements.send.submit(event);
  assert.equal(prevented, true);
  assert.equal(elements.message.value, "");
  assert.equal(elements["send-status"].textContent, "Sent to relay.");
  assert.equal(elements["send-button"].disabled, false);

  elements.message.value = "Keep this";
  requests.fetch = async () => ({
    ok: false, status: 502, text: async () => "Upstream unavailable"
  });
  await elements.send.submit(event);
  assert.equal(elements.message.value, "Keep this");
  assert.match(elements["send-status"].textContent, /Upstream unavailable/);
  assert.equal(elements["send-button"].disabled, false);

  requests.fetch = async () => { throw new Error("Network unavailable"); };
  await elements.send.submit(event);
  assert.match(elements["send-status"].textContent, /Network unavailable/);
  assert.equal(elements.message.value, "Keep this");

  requests.fetch = async () => {
    elements.message.value = "Next message";
    return { ok: true };
  };
  await elements.send.submit(event);
  assert.equal(elements.message.value, "Next message");
});

test("example configures and controls the relay", async () => {
  const { elements, requests } = await examplePage();
  const calls = [];
  requests.fetch = async (path, options) => {
    calls.push({ path, ...options });
    assert.equal(elements["config-button"].disabled, true);
    return { ok: true, json: async () => JSON.parse(options.body) };
  };
  const event = { preventDefault() {} };
  elements["config-url"].value = " ws://localhost:9001/server/ ";
  elements["config-method"].value = "keep-alive";
  elements["config-extra"].value = '{"name":"demo","method":"on-demand"}';
  await elements.config.submit(event);
  assert.equal(calls[0].path, "/config/post/");
  assert.equal(calls[0].method, "POST");
  assert.deepEqual(JSON.parse(calls[0].body), {
    url: "ws://localhost:9001/server/",
    method: "keep-alive",
    name: "demo"
  });
  assert.match(elements["config-result"].textContent, /"name": "demo"/);
  assert.equal(elements["config-button"].disabled, false);

  elements["config-url"].value = "";
  elements["config-method"].value = "";
  elements["config-extra"].value = '{"url":""}';
  await elements.config.submit(event);
  assert.deepEqual(JSON.parse(calls[1].body), { url: "" });
  elements["config-extra"].value = "[]";
  await elements.config.submit(event);
  assert.equal(calls.length, 2);
  assert.match(elements["config-status"].textContent, /must be a JSON object/);
  elements["config-extra"].value = "{";
  await elements.config.submit(event);
  assert.equal(calls.length, 2);
  assert.match(elements["config-status"].textContent, /Invalid configuration/);

  await elements["config-view"].click();
  await elements["relay-connect"].click();
  await elements["relay-disconnect"].click();
  assert.deepEqual(calls.slice(2).map((call) => call.path), [
    "/config/post/", "/config/connect/", "/config/disconnect/"
  ]);
  assert.ok(calls.slice(2).every((call) => call.body === "{}"));

  requests.fetch = async () => ({
    ok: false, status: 502, text: async () => "Upstream unavailable"
  });
  elements["config-extra"].value = "";
  await elements.config.submit(event);
  assert.match(elements["config-status"].textContent, /Upstream unavailable/);
  assert.match(elements["config-status"].textContent, /may have changed/);
  assert.equal(elements["config-button"].disabled, false);
});

test("HTTP relay serves files and forwards using both connection modes",
  async (t) => {
    let connections = 0;
    const messages = [];
    const sockets = new Set();
    const upstream = createServer();
    upstream.on("upgrade", (request, socket) => {
      connections++;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("end", () => socket.end());
      const key = request.headers["sec-websocket-key"];
      const accept = createHash("sha1")
        .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );

      let buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (buffer.length >= 6) {
          let length = buffer[1] & 127;
          let offset = 2;
          if (length === 126) {
            if (buffer.length < 8) return;
            length = buffer.readUInt16BE(2);
            offset = 4;
          }
          assert.notEqual(length, 127);
          if (buffer.length < offset + 4 + length) return;
          assert.ok(buffer[1] & 128, "client frames must be masked");
          const mask = buffer.subarray(offset, offset + 4);
          const payload = Buffer.from(
            buffer.subarray(offset + 4, offset + 4 + length)
          );
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= mask[i % 4];
          }
          if ((buffer[0] & 15) === 1) messages.push(payload.toString());
          buffer = buffer.subarray(offset + 4 + length);
        }
      });
    });
    const wsPort = await listen(upstream);
    t.after(() => {
      for (const socket of sockets) socket.destroy();
      if (upstream.listening) upstream.close();
    });

    const probe = createServer();
    const port = await listen(probe);
    await new Promise((done) => probe.close(done));
    const url = `ws://127.0.0.1:${wsPort}/ws/`;
    const appDir = await mkdtemp(resolve(tmpdir(), "pocket-hop-"));
    t.after(() => rm(appDir, { recursive: true, force: true }));
    await mkdir(resolve(appDir, "css"));
    await copyFile(
      resolve(root, "example/index.html"), resolve(appDir, "index.html")
    );
    await writeFile(resolve(appDir, "css/main.css"), "body { color: red }");
    await symlink(resolve(root, "readme.md"), resolve(appDir, "outside.txt"));
    const app = spawn(resolve(root, "pocket_hop"), [
      "--port", String(port), "--ws-url", url,
      "--app-dir", appDir
    ]);
    let output = "";
    app.stderr.on("data", (data) => output += data);
    t.after(() => app.kill());
    const base = `http://127.0.0.1:${port}`;
    await until(async () => {
      if (app.exitCode !== null) throw new Error(output);
      try {
        return (await fetch(base)).ok;
      } catch {
        return false;
      }
    });

    const post = (path, body) => fetch(base + path, {
      method: "POST",
      body
    });
    const config = (value) => post("/config/post/", JSON.stringify(value));
    assert.match(await (await fetch(base)).text(), /Pocket Hop example/);
    const css = await fetch(base + "/css/main.css");
    assert.match(css.headers.get("content-type"), /text\/css/);
    assert.equal(await css.text(), "body { color: red }");
    assert.equal((await fetch(base + "/outside.txt")).status, 403);
    assert.equal((await fetch(base + "/%2e%2e%2Freadme.md")).status, 403);
    assert.equal((await fetch(base + "/missing.css")).status, 404);
    assert.equal((await post("/message/post/", "first")).status, 204);
    await until(() => messages.length === 1 && sockets.size === 0);
    assert.equal(messages[0], "first");
    assert.equal(connections, 1);

    let response = await post("/config/connect/", '{"source":"backend"}');
    assert.equal(response.status, 200);
    assert.equal((await response.json()).source, "backend");
    assert.equal((await post("/message/post/", "pinned")).status, 204);
    await until(() => messages.length === 2);
    assert.equal(sockets.size, 1);
    assert.equal(connections, 2);
    assert.equal((await post("/config/disconnect/", "{}")).status, 200);
    await until(() => sockets.size === 0);

    response = await config({ method: "keep-alive", custom: 42 });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).custom, 42);
    assert.equal(connections, 3);
    assert.equal((await post("/message/post/", '{"msg":"hello"}')).status, 204);
    await until(() => messages.length === 3);
    assert.equal(messages[2], '{"msg":"hello"}');
    assert.equal(sockets.size, 1);
    assert.equal((await post("/message/post/", "again")).status, 204);
    await until(() => messages.length === 4);
    assert.equal(connections, 3);

    for (const socket of sockets) socket.destroy();
    await until(() => sockets.size === 0);
    await sleep(50);
    assert.equal((await post("/message/post/", "reconnected")).status, 204);
    await until(() => messages.length === 5);
    assert.equal(connections, 4);

    assert.equal((await config({ method: "invalid" })).status, 400);
    assert.equal((await config({ url: "http://example.com" })).status, 400);
    assert.equal((await post("/config/post/", "{")).status, 400);
    response = await fetch(base + "/config/connect/");
    assert.equal((await response.json()).method, "keep-alive");
    assert.equal((await fetch(base + "/message/post/")).status, 405);
    assert.equal(
      (await post("/message/post/", Buffer.from([255]))).status, 400
    );
    assert.equal(
      (await post("/message/post/", "x".repeat(65537))).status, 413
    );
    assert.equal((await config({ url: "" })).status, 200);
    assert.equal((await post("/message/post/", "no upstream")).status, 400);
    await until(() => sockets.size === 0);
    const startupProbe = createServer();
    const startupPort = await listen(startupProbe);
    await new Promise((done) => startupProbe.close(done));
    const keepAlive = spawn(resolve(root, "pocket_hop"), [
      "--port", String(startupPort),
      "--ws-url", url,
      "--method", "keep-alive"
    ]);
    t.after(() => keepAlive.kill());
    await until(() => connections === 5 && sockets.size === 1);
    await until(async () => {
      try {
        return (await fetch(`http://127.0.0.1:${startupPort}/`)).ok;
      } catch {
        return false;
      }
    });
    response = await fetch(`http://127.0.0.1:${startupPort}/message/post/`, {
      method: "POST", body: "startup connection"
    });
    assert.equal(response.status, 204);
    await until(() => messages.length === 6);
    assert.equal(connections, 5);
    keepAlive.kill();
    await until(() => sockets.size === 0);
    assert.equal((await config({ method: "on-demand", url })).status, 200);
    await new Promise((done) => upstream.close(done));
    response = await post("/message/post/", "unavailable");
    assert.equal(response.status, 502);
  }
);

test("relays a backend POST through PocketSocket to browser clients", {
  skip: !process.env.POCKETSOCKET_CLI
}, async (t) => {
  const reservePort = async () => {
    const server = createServer();
    const port = await listen(server);
    await new Promise((done) => server.close(done));
    return port;
  };
  const wsPort = await reservePort();
  const httpPort = await reservePort();
  const pocket = spawn(process.env.POCKETSOCKET_CLI, [
    "--run", "--broadcast", "--workers=2", `--port=${wsPort}`
  ]);
  const hop = spawn(resolve(root, "pocket_hop"), [
    "--port", String(httpPort),
    "--ws-url", `ws://127.0.0.1:${wsPort}/ws/`
  ]);
  let errors = "";
  pocket.stderr.on("data", (data) => errors += data);
  hop.stderr.on("data", (data) => errors += data);
  t.after(() => {
    pocket.kill();
    hop.kill();
  });
  await until(async () => {
    if (pocket.exitCode !== null || hop.exitCode !== null) {
      throw new Error(errors);
    }
    try {
      const responses = await Promise.all([
        fetch(`http://127.0.0.1:${wsPort}/`),
        fetch(`http://127.0.0.1:${httpPort}/`)
      ]);
      return responses.every((response) => response.ok);
    } catch {
      return false;
    }
  });
  const clients = [0, 1].map(() => {
    const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/ws/`);
    t.after(() => socket.close());
    return socket;
  });
  await Promise.all(clients.map((socket) => new Promise((done, reject) => {
    socket.addEventListener("open", done, { once: true });
    socket.addEventListener("error", reject, { once: true });
  })));
  const received = clients.map((socket) => new Promise((done) => {
    socket.addEventListener("message", (event) => done(event.data), {
      once: true
    });
  }));
  const response = await fetch(
    `http://127.0.0.1:${httpPort}/message/post/`,
    { method: "POST", body: "real broadcast" }
  );
  assert.equal(response.status, 204);
  const results = await Promise.race([
    Promise.all(received),
    sleep(2000).then(() => { throw new Error("Broadcast timed out"); })
  ]);
  assert.deepEqual(results, ["real broadcast", "real broadcast"]);
});
