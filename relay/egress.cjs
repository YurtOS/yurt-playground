// The program in the relay's container: it connects to the address it is
// asked for and passes the bytes on. container.ts says what is spoken here
// and what `EGRESS` holds; worker.js starts it with `node -e`.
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
/** Past the Worker's own limits (15 seconds, 5 minutes): for connections
 * the Worker is gone from. */
const CONNECT_MS = 20_000;
const IDLE_MS = 6 * 60_000;

const { listen, nets, ports, max } = JSON.parse(process.env.EGRESS);
const reach = new net.BlockList();
for (const cidr of nets) {
  const [base, bits] = cidr.split("/");
  reach.addSubnet(base, Number(bits), "ipv4");
}

/** The target a line asks for, if it may be reached. */
function targetOf(line) {
  const [host, port] = line.trimEnd().split(" ");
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

function serve(client, line) {
  const refuse = (answer) => client.end(answer).resume();
  const target = targetOf(line);
  if (target === undefined) return refuse(REFUSED);
  if (open >= max) return refuse(FULL);
  open++;
  client.on("close", () => open--);
  const server = net.connect(target);
  const refused = () => {
    server.destroy();
    refuse(REFUSED);
  };
  server.setTimeout(CONNECT_MS, refused);
  server.once("error", refused);
  client.on("close", () => server.destroySoon());
  server.once("connect", () => {
    server.setTimeout(0);
    server.off("error", refused);
    client.write(CONNECTED);
    client.pipe(server);
    // The server's failure cuts `client` without the empty frame.
    pipeline(server, framed(), client, () => client.resume());
  });
}

net.createServer((client) => {
  client.on("error", () => client.destroy());
  client.setTimeout(IDLE_MS, () => client.destroy());
  let line = "";
  // Nothing follows the line until it is answered.
  client.on("data", function read(chunk) {
    line += chunk.toString("latin1");
    if (!line.endsWith("\n") && line.length < 64) return;
    client.off("data", read);
    client.pause();
    serve(client, line);
  });
}).listen(listen);
