# HTTP Hop App

> A tiny HTTP to WebSocket relay, allowing you to POST messages into your websocket server

```
./pocket_hop --host 127.0.0.1 --port 9393 --ws-url ws://localhost:9001/server/
```

A simple HTTP and WebSocket server using PocketSocket.
Supports broadcasting messages to all clients.

- The HTTP Template can be deployed to serve HTML pages.

  ```
  ls ./app
     - index.html
     - css/main.css
     - js/main.js

  ./pocket_hop --app-dir ./app
  ```
  
  if no app dir is given, it serves a default HTML page.

- Run this client

   ```
   ./pocket_hop --host 127.0.0.1 --port 9393
   # http server running
   ```

- Add websocket address through two methods:
  
   ```
   ./pocket_hop --host 127.0.0.1 --port 9393 --ws-url ws://localhost:9001/server/
   # http server running - ws added
   ```

   or through the config endpoint   

   ```
   curl -X POST -d '{"url":"ws://localhost:9001/server/"}' http://127.0.0.1:9393/config/post/
   ```

   This is just dict format, any generic key value can be stored.


- POST messages to this server. The body will be broadcast to all clients.
- Provide the message in the POST body. For JSON format - send JSON formatted text like `{"msg":"hello"}`

Example:

   curl -X POST -d '{"msg":"hello"}' http://127.0.0.1:9393/message/post/
   curl -X POST -d 'some random string' http://127.0.0.1:9393/message/post/

- The websocket connection can perform two routines:
  - Connect on request: 
    - `./pocket_hop --method on-demand --ws-url ws://localhost:9001/server/`
    - Will connect when needed, disconnect when done
  - Keep alive: 
    - `./pocket_hop --method keep-alive --ws-url ws://localhost:9001/server/`
    - Open immediately and stay connected until disconnected
  - Can switch methods dynamically with the right flags

The method can be changed without restarting the server through the config endpoints. For example, post `{"method":"keep-alive"}` to `/config/post/`.

- We can connect on demand (ignoring the configured):

   ```
   curl -X POST -d '{}' http://127.0.0.1:9393/config/connect/ 
   curl -X GET http://127.0.0.1:9393/config/connect/ 
   ```

   This will attempt a websocket _connect_. Posting data can add config like `{"method":"on-demand"}`, but it's not required.

   The same applies for disconnect: use `/config/disconnect/`.

---

And that's it. A hop socket for POST to websocket. 

## Build and run the PoC

The relay is a separate process. It uses Nim's standard HTTP server and the
`ws` Nim package; it does not modify or embed PocketSocket. Install Nim 2.0.2
or newer, then:

```bash
cd http-hop-app
nimble build -y
./pocket_hop --app-dir example --ws-url ws://127.0.0.1:8090/ws/
```

In another terminal, from the repository root, start a built PocketSocket CLI
with its broadcast mode enabled:

```bash
(cd server && nimble build)
./dist/pocketsocket-cli-release --run --broadcast
```

Open `http://127.0.0.1:9393/`. Use the relay configuration form to change its
WebSocket URL, connection method, or additional JSON configuration. You can
also view the current configuration and connect or disconnect the relay.
Connect the page separately to PocketSocket to receive messages, then use the
send form to post a message to the relay. The send form uses the relay's
configured WebSocket URL; the receiving connection has its own URL. You can
also send a message from a backend:

```bash
curl -i --data-binary 'Hello from the backend' \
  http://127.0.0.1:9393/message/post/
```

PocketSocket forwards the message to its other connected clients. The relay
does not itself host those WebSocket clients. `--app-dir` can point at your
own static site; without it, the relay serves a basic status page.

## Behavior

- The default bind address is `127.0.0.1:9393`; the default method is
  `on-demand`. The configured WebSocket URL is empty until supplied.
- Message bodies are sent as WebSocket text and must be valid UTF-8. A
  successful send returns HTTP 204. This means the message was written to
  the upstream socket, not that any client received it.
- Configuration POSTs accept a JSON object and merge its keys into the
  in-memory configuration. `url` must be a `ws://` URL (or an empty string),
  and `method` must be `on-demand` or `keep-alive`. Other JSON keys are kept
  unchanged. Configuration is not persisted.
- `on-demand` opens a connection for each send and closes it afterwards.
  `/config/connect/` pins an explicit connection until `/config/disconnect/`,
  disconnection by the server, or a change to `url` or `method`.
- `keep-alive` connects when enabled or started with a URL and reuses the
  connection. If it drops, the next send or explicit connect retries it;
  there is no background retry. A failed initial connection is logged and
  does not prevent the HTTP server starting.
- The config connect and disconnect endpoints accept GET or POST; POST may
  include a JSON configuration update. A disconnect does not reconnect until
  a later send, explicit connect, or relevant configuration change.
- Invalid configuration or text returns HTTP 400. An upstream connection or
  send failure returns HTTP 502. Messages are not queued or retried.
  Configuration updates remain applied if the subsequent connection fails.

The standard HTTP server limits bodies with a `Content-Length` to 64 KiB.
This PoC is for trusted local use: it has no authentication or TLS, does not
provide robust limits for chunked request bodies, and its WebSocket library
does not fully validate the server handshake. Do not expose it directly to
untrusted networks or connect it to an untrusted upstream. Protect it behind a
properly configured authenticated proxy if extending it beyond local use.

## Test

After building the relay, run the integration test with Node.js 22 or newer:

```bash
node --test tests/integration.mjs
```

To also test with a built PocketSocket CLI, set `POCKETSOCKET_CLI` to its
absolute path:

```bash
POCKETSOCKET_CLI=/path/to/pocketsocket-cli node --test tests/integration.mjs
```