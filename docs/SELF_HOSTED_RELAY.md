# Running your own network relay

The sandbox in a browser tab has no network of its own. When its user turns
"Network" on, its TCP connections and name lookups go out through a relay
(`relay/`). play.yurtos.com uses Yurt's relay. If you serve the page yourself,
you can run your own relay and point your page at it, with no change to the
source.

This page covers the relay only. Serving your own packages is not possible yet
(the page fetches packages from YurtOS/yurt-packages only).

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

| Variable             | Meaning                                                                                                       | Default                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `RELAY_SECRET`       | Signs the relay's tokens. At least 32 characters. Required.                                                   |                                        |
| `RELAY_ORIGINS`      | The exact origins of your page, comma-separated. Only pages there get tokens. Required.                       |                                        |
| `TURNSTILE_SECRET`   | The secret key of a Cloudflare Turnstile widget: a visitor must pass it to get a token.                       | Required unless the next one is `none` |
| `RELAY_HUMAN_CHECK`  | `none`: no Turnstile. Every page on `RELAY_ORIGINS` gets a token.                                             | Turnstile                              |
| `RELAY_PORTS`        | The TCP ports tabs may reach, comma-separated. Replaces the default list.                                     | `80,443,9418`                          |
| `RELAY_PRIVATE_NETS` | IPv4 networks tabs may reach besides public addresses, comma-separated (`10.20.0.0/16`). See the limit below. | none                                   |
| `RELAY_HOSTNAME`     | The address the relay listens on.                                                                             | `127.0.0.1`                            |

The port is the program's argument (`8788` above).

## Page settings

| Variable                         | Meaning                                                                    |
| -------------------------------- | -------------------------------------------------------------------------- |
| `PLAYGROUND_NETWORK_RELAY`       | Your relay's URL. Empty: no network and no "Network" control.              |
| `PLAYGROUND_TURNSTILE_SITE_KEY`  | Your Turnstile widget's site key, when the relay has a `TURNSTILE_SECRET`. |
| `PLAYGROUND_NETWORK_HUMAN_CHECK` | `none`, when the relay runs with `RELAY_HUMAN_CHECK=none`.                 |
| `PLAYGROUND_NETWORK_PORTS`       | The same list as the relay's `RELAY_PORTS`, when you set it.               |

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

Whatever `RELAY_PRIVATE_NETS` lists, the relay never connects to `0.0.0.0/8`,
`127.0.0.0/8` (its own host), `169.254.0.0/16` (where cloud metadata services
live) or `224.0.0.0/3`.

## Limits today

- **The page's own text still names Yurt's relay.** The "Network" control's note
  and the privacy section in `public/index.html` say that traffic leaves through
  Yurt's relay and that Cloudflare Turnstile checks the browser. With your own
  relay that text is wrong until you edit it.

- **Private addresses are still refused by the sandbox itself.** The kernel's
  host in the page refuses any connection to an address that is not public,
  before the relay is asked. `RELAY_PRIVATE_NETS` is the relay's half of
  reaching your internal services; the page's half is not built yet.
- TCP only, IPv4 only, no UDP.
- Behind a proxy, the relay sees the proxy's address as every caller's. A token
  is then no longer tied to one user's address, and the per-caller limits (10
  tokens a minute, connections, bytes, name lookups) are shared by everyone
  behind the proxy.
