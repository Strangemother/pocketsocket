import std/[asyncdispatch, asynchttpserver, deques, httpcore, json,
            mimetypes, os, sequtils, strutils, unicode, uri]
import ws

const
  DefaultPage = """
<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Pocket Hop</title></head>
<body><h1>Pocket Hop</h1><p>HTTP to WebSocket relay is running.</p></body>
</html>
"""
  MaxBody = 64 * 1024

type
  Relay = ref object
    config: JsonNode
    socket: WebSocket
    pinned: bool
    busy: bool
    waiters: Deque[Future[void]]
    appDir: string
    mime: MimeDB

proc acquire(relay: Relay) {.async.} =
  if not relay.busy:
    relay.busy = true
    return
  let waiter = newFuture[void]("relay.acquire")
  relay.waiters.addLast(waiter)
  await waiter

proc release(relay: Relay) =
  if relay.waiters.len == 0:
    relay.busy = false
  else:
    relay.waiters.popFirst().complete()

proc disconnect(relay: Relay) =
  relay.pinned = false
  if relay.socket != nil:
    let socket = relay.socket
    relay.socket = nil
    socket.hangup()

proc watch(relay: Relay, socket: WebSocket) {.async.} =
  try:
    while socket.readyState == Open:
      let (opcode, data) = await socket.receivePacket()
      case opcode
      of Ping:
        await relay.acquire()
        try:
          if relay.socket == socket and socket.readyState == Open:
            await socket.send(data, Pong)
        finally:
          relay.release()
      of Close:
        break
      else:
        discard
  except CatchableError as error:
    if relay.socket == socket:
      stderr.writeLine("WebSocket disconnected: " & error.msg)
  if relay.socket == socket:
    relay.disconnect()

proc connect(relay: Relay) {.async.} =
  if relay.socket != nil and relay.socket.readyState == Open:
    return
  relay.disconnect()
  let url = relay.config["url"].getStr()
  if url.len == 0:
    raise newException(ValueError, "No WebSocket URL configured")
  let socket = await newWebSocket(url)
  relay.socket = socket
  asyncCheck relay.watch(socket)

proc validateUpdate(update: JsonNode) =
  if update.kind != JObject:
    raise newException(ValueError, "Configuration must be a JSON object")
  if update.hasKey("url"):
    if update["url"].kind != JString:
      raise newException(ValueError, "url must be a string")
    let url = update["url"].getStr()
    if url.len > 0:
      let parsed = parseUri(url)
      if parsed.scheme != "ws" or parsed.hostname.len == 0 or
          parsed.username.len > 0 or parsed.password.len > 0 or
          parsed.anchor.len > 0:
        raise newException(ValueError, "url must be a ws:// URL")
      if parsed.port.len > 0:
        let port = parseInt(parsed.port)
        if port < 1 or port > 65535:
          raise newException(ValueError, "Invalid WebSocket port")
  if update.hasKey("method"):
    if update["method"].kind != JString or
        update["method"].getStr() notin ["on-demand", "keep-alive"]:
      raise newException(ValueError, "method must be on-demand or keep-alive")

proc updateConfig(
    relay: Relay, update: JsonNode, connectAfter: bool
) {.async.} =
  validateUpdate(update)
  let oldUrl = relay.config["url"].getStr()
  let oldMethod = relay.config["method"].getStr()
  for key, value in update:
    relay.config[key] = value
  let newUrl = relay.config["url"].getStr()
  let newMethod = relay.config["method"].getStr()
  if oldUrl != newUrl or oldMethod != newMethod:
    relay.disconnect()
    if connectAfter and newMethod == "keep-alive" and newUrl.len > 0:
      await relay.connect()

proc sendMessage(relay: Relay, message: string) {.async.} =
  if validateUtf8(message) != -1:
    raise newException(ValueError, "Message must be valid UTF-8")
  await relay.connect()
  let socket = relay.socket
  await socket.send(message)
  if socket.readyState != Open:
    relay.disconnect()
    raise newException(IOError, "WebSocket send failed")
  if relay.config["method"].getStr() == "on-demand" and not relay.pinned:
    relay.disconnect()

proc jsonResponse(request: Request, code: HttpCode, body: JsonNode) {.async.} =
  await request.respond(
    code, $body, newHttpHeaders({"Content-Type": "application/json"})
  )

proc fileResponse(relay: Relay, request: Request) {.async.} =
  if relay.appDir.len == 0:
    if request.url.path == "/":
      await request.respond(
        Http200, DefaultPage,
        newHttpHeaders({"Content-Type": "text/html; charset=utf-8"})
      )
    else:
      await request.respond(Http404, "Not found")
    return

  let path = decodeUrl(request.url.path)
  if '\0' in path or '\\' in path:
    await request.respond(Http400, "Invalid path")
    return
  let relative = if path == "/": "index.html" else: path.strip(chars = {'/'})
  if relative.split('/').anyIt(it == ".."):
    await request.respond(Http403, "Forbidden")
    return
  let file = relay.appDir / relative
  if not fileExists(file):
    await request.respond(Http404, "Not found")
    return
  let resolved = expandFilename(file)
  let prefix = relay.appDir.normalizedPath().strip(
    trailing = true, leading = false, chars = {DirSep}
  ) & DirSep
  if not resolved.startsWith(prefix):
    await request.respond(Http403, "Forbidden")
    return
  let content = readFile(resolved)
  let extension = splitFile(resolved).ext.strip(chars = {'.'})
  let contentType = relay.mime.getMimetype(extension)
  await request.respond(
    Http200, content, newHttpHeaders({"Content-Type": contentType})
  )

proc handle(relay: Relay, request: Request) {.async.} =
  let path = request.url.path
  if path notin ["/config/post/", "/config/connect/", "/config/disconnect/",
                 "/message/post/"]:
    if request.reqMethod == HttpGet:
      try:
        await relay.fileResponse(request)
      except CatchableError as error:
        stderr.writeLine("Static file error: " & error.msg)
        await request.respond(Http500, "Could not serve file")
    else:
      await request.respond(Http404, "Not found")
    return

  if (path == "/config/connect/" or path == "/config/disconnect/"):
    if request.reqMethod notin [HttpGet, HttpPost]:
      await request.respond(Http405, "Method not allowed")
      return
  elif request.reqMethod != HttpPost:
    await request.respond(Http405, "Method not allowed")
    return

  await relay.acquire()
  try:
    if path == "/message/post/":
      await relay.sendMessage(request.body)
      await request.respond(Http204, "")
    else:
      if request.reqMethod == HttpPost and request.body.len > 0:
        await relay.updateConfig(
          parseJson(request.body), path != "/config/disconnect/"
        )
      elif path == "/config/post/":
        raise newException(ValueError, "Configuration body is required")
      if path == "/config/connect/":
        await relay.connect()
        relay.pinned = true
      elif path == "/config/disconnect/":
        relay.disconnect()
      await request.jsonResponse(Http200, relay.config)
  except ValueError as error:
    await request.jsonResponse(Http400, %*{"error": error.msg})
  except CatchableError as error:
    stderr.writeLine("Relay error: " & error.msg)
    await request.jsonResponse(Http502, %*{"error": error.msg})
  finally:
    relay.release()

proc usage() =
  echo """
Usage: pocket_hop [--host HOST] [--port PORT] [--app-dir DIR]
                  [--ws-url URL] [--method on-demand|keep-alive]

Defaults: host 127.0.0.1, port 9393, method on-demand.
"""

proc main() =
  var
    host = "127.0.0.1"
    port = 9393
    appDir = ""
    url = ""
    mode = "on-demand"
    args = commandLineParams()
    index = 0
  while index < args.len:
    let option = args[index]
    if option in ["--help", "-h"]:
      usage()
      return
    if index + 1 >= args.len:
      raise newException(ValueError, "Missing value for " & option)
    inc index
    case option
    of "--host": host = args[index]
    of "--port": port = parseInt(args[index])
    of "--app-dir": appDir = args[index]
    of "--ws-url": url = args[index]
    of "--method": mode = args[index]
    else: raise newException(ValueError, "Unknown option: " & option)
    inc index
  if port < 1 or port > 65535:
    raise newException(ValueError, "HTTP port must be between 1 and 65535")
  if appDir.len > 0:
    if not dirExists(appDir):
      raise newException(ValueError, "App directory does not exist: " & appDir)
    appDir = expandFilename(appDir)
  let config = %*{"url": url, "method": mode}
  validateUpdate(config)
  let relay = Relay(config: config, appDir: appDir, mime: newMimetypes())
  if mode == "keep-alive" and url.len > 0:
    try:
      waitFor relay.connect()
    except CatchableError as error:
      stderr.writeLine("Initial WebSocket connection failed: " & error.msg)
  let server = newAsyncHttpServer(maxBody = MaxBody)
  echo "Listening on http://", host, ":", port
  proc callback(request: Request) {.async, gcsafe.} =
    await relay.handle(request)
  waitFor server.serve(Port(port), callback, address = host)

when isMainModule:
  try:
    main()
  except CatchableError as error:
    stderr.writeLine("pocket_hop: " & error.msg)
    quit(1)
