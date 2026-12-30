// The program in the relay's container: it connects to the address it is
// asked for and passes the bytes on. container.ts says what is spoken here
// and what `EGRESS` holds; container_worker.js starts it with `node -e`.
//
// It looks up no name, and checks every address and port itself. Tokens and
// all other limits are the Worker's.
const { Buffer } = require("node:buffer");
const net = require("node:net");
const process = require("node:process");
const { pipeline, Transform } = require("node:stream");

const CONNECTED = Buffer.of(1);
const FULL = Buffer.of(2);
const REFUSED = Buffer.of(3);

const {
  listen,
  nets,
  ports,
  max,
  maxPerCaller,
  connectMs,
  stallMs,
  idleMs,
} = JSON.parse(process.env.EGRESS);
const reach = new net.BlockList();
for (const cidr of nets) {
  const [base, bits] = cidr.split("/");
  reach.addSubnet(base, Number(bits), "ipv4");
}

/** The target, if it may be reached. */
function targetOf(host, port) {
  return net.isIPv4(host) && reach.check(host, "ipv4") &&
      ports.includes(Number(port))
    ? { host, port: Number(port) }
    : undefined;
}

/** The server's bytes in frames, and the empty frame at its end. */
const framed = () =>
  new Transform({
    transform(chunk, _encoding, done) {
      const length = Buffer.alloc(4);
      length.writeUInt32BE(chunk.length);
      this.push(length);
      done(null, chunk);
    },
    flush: (done) => done(null, Buffer.alloc(4)),
  });

let open = 0;
/** Connections by caller. */
const held = new Map();

/** Take a place for `caller`; the answer gives it back. */
function hold(caller) {
  open++;
  held.set(caller, (held.get(caller) ?? 0) + 1);
  return () => {
    open--;
    const left = held.get(caller) - 1;
    if (left > 0) held.set(caller, left);
    else held.delete(caller);
  };
}

function serve(client, line) {
  const refuse = (answer) => client.end(answer).resume();
  const [host, port, caller] = line.trimEnd().split(" ");
  const target = targetOf(host, port);
  if (target === undefined) return refuse(REFUSED);
  if ((held.get(caller) ?? 0) >= maxPerCaller) return refuse(REFUSED);
  if (open >= max) return refuse(FULL);
  const free = hold(caller);
  // Half open, so that the server's end does not cut the page's last bytes.
  const server = net.connect({ ...target, allowHalfOpen: true });
  let sockets = 2;
  const closed = () => --sockets === 0 && free();
  client.on("close", closed);
  server.on("close", closed);
  const refused = () => {
    server.destroy();
    refuse(REFUSED);
  };
  server.once("error", refused);
  // One without a listener would end the program, and everyone's connections.
  server.on("error", () => {});
  server.setTimeout(connectMs);
  server.on("timeout", () => {
    if (server.connecting) refused();
    // It takes nothing: the end of a page that left waits behind the bytes.
    else if (server.writableLength > 0) server.destroy();
  });
  client.on("close", () => {
    if (server.connecting) return server.destroy();
    // Once it has taken what waits for it. The timeout above does not end
    // this wait when the server still sends.
    server.destroySoon();
    const late = setTimeout(() => server.destroy(), stallMs);
    server.on("close", () => clearTimeout(late));
  });
  server.once("connect", () => {
    if (!client.writable) return server.destroy();
    server.setTimeout(stallMs);
    server.off("error", refused);
    client.write(CONNECTED);
    client.pipe(server);
    // The server's failure cuts `client` without the empty frame. `server` is
    // not in the pipeline, which would destroy it when the page leaves, and
    // with it bytes that wait for it.
    const frames = framed();
    server.on("close", () => server.readableEnded || frames.destroy());
    // After the server's end nothing more goes to it, and `client` is read on
    // for its own end.
    pipeline(server.pipe(frames), client, () => {
      client.unpipe(server);
      client.resume();
    });
  });
}

net.createServer((client) => {
  client.on("error", () => client.destroy());
  client.setTimeout(idleMs, () => client.destroy());
  let line = "";
  // Nothing follows the line until it is answered.
  client.on("data", function read(chunk) {
    line += chunk.toString("latin1");
    if (!line.endsWith("\n") && line.length < 128) return;
    client.off("data", read);
    client.pause();
    serve(client, line);
  });
}).listen(listen);
