# Running your own network relay

The sandbox in a browser tab has no network of its own. When its user turns
"Network" on, its TCP connections and name lookups go out through a relay
(`relay/`). play.yurtos.com uses Yurt's relay. If you serve the page yourself,
you can run your own relay and point your page at it, with no change to the
source.

[Your own server](SELF_HOSTED_SERVER.md) has a relay in it that takes a list of
names: use that unless you build and serve the page yourself. (Such a list
narrows what a sandbox can reach. It does not stop an agent that is trying to
send data out.) This page covers a relay on its own.

## What you run

1. The relay, as a Deno program:

   ```sh
   RELAY_SECRET="$(openssl rand -hex 32)" \
   RELAY_ORIGINS=https://sandbox.example.com \
   RELAY_HUMAN_CHECK=none \
   RELAY_HOSTNAME=0.0.0.0 \
     deno run --allow-net --allow-env relay/deno.ts 8788
   ```

2. The page, told where the relay is, when you build or serve it:

   ```sh
   PLAYGROUND_NETWORK_RELAY=https://relay.example.com \
   PLAYGROUND_NETWORK_HUMAN_CHECK=none \
     deno task build-static      # or: deno task serve
   ```

The page writes these into `config/network.json` and admits the relay in its
Content Security Policy. A page served over HTTPS needs a relay over HTTPS: put
the relay behind your TLS proxy.

## Relay settings

| Variable             | Meaning                                                                                                                   | Default                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `RELAY_SECRET`       | Signs the relay's tokens. At least 32 characters. Required.                                                               |                                        |
| `RELAY_ORIGINS`      | The exact origins of your page, comma-separated. Only pages there get tokens. Required.                                   |                                        |
| `TURNSTILE_SECRET`   | The secret key of a Cloudflare Turnstile widget: a visitor must pass it to get a token.                                   | Required unless the next one is `none` |
| `RELAY_HUMAN_CHECK`  | `none`: no Turnstile. Every page on `RELAY_ORIGINS` gets a token.                                                         | Turnstile                              |
| `RELAY_PORTS`        | The TCP ports tabs may reach, comma-separated. Replaces the default list.                                                 | `80,443,9418`                          |
| `RELAY_PRIVATE_NETS` | IPv4 networks tabs may reach besides public addresses, comma-separated (`10.20.0.0/16`). See "Reaching private networks". | none                                   |
| `RELAY_HOSTNAME`     | The address the relay listens on.                                                                                         | `127.0.0.1`                            |
| `RELAY_LOG`          | `1`: print what tabs reached. See "The log".                                                                              | no log                                 |

The port is the program's argument (`8788` above).

## Page settings

| Variable                          | Meaning                                                                    |
| --------------------------------- | -------------------------------------------------------------------------- |
| `PLAYGROUND_NETWORK_RELAY`        | Your relay's URL. Empty: no network and no "Network" control.              |
| `PLAYGROUND_TURNSTILE_SITE_KEY`   | Your Turnstile widget's site key, when the relay has a `TURNSTILE_SECRET`. |
| `PLAYGROUND_NETWORK_HUMAN_CHECK`  | `none`, when the relay runs with `RELAY_HUMAN_CHECK=none`.                 |
| `PLAYGROUND_NETWORK_PORTS`        | The same list as the relay's `RELAY_PORTS`, when you set it.               |
| `PLAYGROUND_NETWORK_PRIVATE_NETS` | The same list as the relay's `RELAY_PRIVATE_NETS`, when you set it.        |

With `PLAYGROUND_NETWORK_RELAY` unset the page uses Yurt's relay, as before. A
relay you name needs either its own site key or `none`: Yurt's key works only
with Yurt's relay.

## What `RELAY_HUMAN_CHECK=none` means

Turnstile is what stops a stranger's script from using a public relay as an open
proxy. Without it, anyone who can reach the relay and send your page's `Origin`
header gets a token. Use `none` only where you already decide who can reach the
relay: inside your own network or behind your own sign-in proxy. Do not put such
a relay on the open internet.

The other limits stay: tokens are bound to the caller's address and last 20
minutes, and connections, bytes and name lookups are capped per token and per
caller (`docs/MAINTAINING.md`, "The network relay").

## The log

With `RELAY_LOG=1` the relay prints one line of JSON on its standard output for
each of these, besides its first line. Keep and delete them with your own log
tools; the relay stores nothing.

| `event`      | When                                                     | Its own fields                                                                                |
| ------------ | -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `lookup`     | A tab asks for a name's address                          | `name`, `allowed`                                                                             |
| `connecting` | Just before the relay connects                           | `address`, `port`, `names`                                                                    |
| `connection` | A connection is over, failed or was refused by the relay | those, and `refused`, `result`, `durationMs`, and the bytes sent (`up`) and received (`down`) |

Every line also has `time`, `client` (the caller's address; for IPv6 its /64
network), `token` (the id of its token, which is no use as a token) and
`request`: what the page calls this request in its own log, or empty. The page
chooses that text, so use it to match the two logs, not as proof.

- `refused` is true when the relay's own rules refused the connection. `result`
  says why it was refused or ended; it is empty after an ordinary end.
- `up` counts what the relay took from the tab, and `down` what it sent towards
  the tab. When a connection ends early, less may have arrived.
- A `connecting` line with no `connection` line after it means that the relay
  stopped, or that the connection is still open.
- It holds nothing of what a connection carried. But a tab can ask for any name
  or address, and the first 253 characters of what it asked for are printed.
- A `lookup` line does not hold the answer. `names` is always empty here, so a
  connection's own line has only its address. Its name is in the page's log,
  under the same `request`, once the page keeps one; until then only `token` and
  `time` relate a connection to a lookup.
- Lookups over the limit and requests without a valid token are not printed.
  Refused connections are, each one: a tab can make many.
- It says which visitor went where, so tell your visitors that you keep it.
  Behind a proxy `client` is the proxy, and only `token` tells tabs apart. A tab
  gets a new token every few minutes. Yurt's own relay keeps no such log.
- The relay waits while a line is written, so give it an output that keeps up. A
  line that cannot be written is lost, and the relay goes on.

## Reaching private networks

Two checks stand between a tab and an address that is not public, and each needs
the same list:

- the relay's, set with `RELAY_PRIVATE_NETS`, and
- the sandbox's own, in the page, set with `PLAYGROUND_NETWORK_PRIVATE_NETS`
  when you build or serve the page. The page writes it into
  `config/network.json`, and the kernel's host admits those networks when a
  guest connects.

```sh
RELAY_PRIVATE_NETS=10.20.0.0/16,192.168.1.0/24 ...  deno run ... relay/deno.ts 8788
PLAYGROUND_NETWORK_RELAY=https://relay.example.com \
PLAYGROUND_NETWORK_PRIVATE_NETS=10.20.0.0/16,192.168.1.0/24 \
  deno task build-static
```

Each entry is an IPv4 network written exactly: `10.20.0.0/16`, not
`10.20.0.1/16` (host bits set), `010.20.0.0/16` or `10.20.0.0/016` (leading
zeros). The page accepts commas or spaces between entries. The build refuses a
malformed entry, and refuses the list without `PLAYGROUND_NETWORK_RELAY`. Unset,
only public addresses are reachable.

Whatever either list names, neither check lets a tab reach `0.0.0.0/8`,
`127.0.0.0/8` (loopback), `169.254.0.0/16` (where cloud metadata services live)
or `224.0.0.0/3`. The relay also always refuses `168.63.129.16`, the address of
Azure's platform services.

The page's half needs a kernel from yurtos-kernel#6957 or later; an older kernel
ignores the list and refuses every private address.

## Limits today

- **The page's own text still names Yurt's relay.** The "Network" control's note
  and the privacy section in `public/index.html` say that traffic leaves through
  Yurt's relay and that Cloudflare Turnstile checks the browser. With your own
  relay that text is wrong until you edit it.

- TCP only, IPv4 only, no UDP.
- Behind a proxy, the relay sees the proxy's address as every caller's. A token
  is then no longer tied to one user's address, and the per-caller limits (10
  tokens a minute, connections, bytes, name lookups) are shared by everyone
  behind the proxy.
