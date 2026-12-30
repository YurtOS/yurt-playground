# Running your own server

One container serves the playground from your own machine: the page, the kernel,
the sandbox's image, packages and, if you want it, a way out to the network. The
sandbox runs in the user's browser tab. Users install nothing, and the page
itself contacts no host but yours.

You can let sandboxes reach a list of names on the network. That narrows what
they can reach; it is no barrier to an agent that is trying to send data out
([The network](#the-network)).

```text
browser                                your machine
┌─────────────────────┐    HTTPS     ┌─ yurtos/yurt-server ─────────┐
│ page, kernel and    │ ───────────▶ │ sign-in                      │
│ sandbox, in the tab │  one origin  │  ├ page, kernel, image       │
└─────────────────────┘              │  ├ packages                  │
                                     │  └ relay (off by default) ───┼─▶ the names
                                     │ a record on stdout           │   you list
                                     └──────────────────────────────┘
```

The container keeps no state. It runs as an ordinary user, needs no privilege,
and writes nothing. It is published for linux/amd64 and linux/arm64 on
[Docker Hub](https://hub.docker.com/r/yurtos/yurt-server/tags), one tag for each
release (`playground-<date>-<revision>`), and `-2` after it when the page was
fixed later. Name a tag rather than `latest` for a server that others use, so
that it changes when you decide.

## Try it on your own machine

```sh
mkdir -p -m 700 yurt-trial && cd yurt-trial &&
  docker run --rm yurtos/yurt-server new-code > code && chmod 644 code
docker run -d --name yurt-server -p 127.0.0.1:8080:8080 \
  --read-only --cap-drop ALL \
  -v "$PWD/code:/run/yurt/code:ro" \
  -e YURT_ORIGIN=http://localhost:8080 \
  -e YURT_ACCESS_CODE_FILE=/run/yurt/code \
  -e YURT_PACKAGES=yurt \
  yurtos/yurt-server
```

Open <http://localhost:8080>, type the code from the file `code`, and start a
sandbox. `docker logs yurt-server` shows the record, or, when the server did not
start, the one line that says why. `docker rm -f yurt-server` removes it again.

## Run it for others

A browser gives the page what the kernel needs only over HTTPS. So other
machines need a certificate that they already trust, for a host name that is the
server's own: browsers send the sign-in cookie to every port of a host name, so
another service on the same name would receive it.

The server runs as user 65532, which must be able to read the files you give it,
and nobody else needs to. With `cert.pem` and `key.pem` in this directory:

```sh
RELEASE='playground-<date>-<revision>'
(umask 077 && docker run --rm yurtos/yurt-server:$RELEASE new-code > code)
cat code
sudo chown 65532 code key.pem && sudo chmod 400 code key.pem
docker run -d --name yurt-server --restart unless-stopped -p 443:8080 \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -v "$PWD/code:/run/yurt/code:ro" \
  -v "$PWD/cert.pem:/run/yurt/cert.pem:ro" \
  -v "$PWD/key.pem:/run/yurt/key.pem:ro" \
  -e YURT_ORIGIN=https://yurt.example.com \
  -e YURT_ACCESS_CODE_FILE=/run/yurt/code \
  -e YURT_TLS_CERT=/run/yurt/cert.pem \
  -e YURT_TLS_KEY=/run/yurt/key.pem \
  yurtos/yurt-server:$RELEASE
```

`cert.pem` holds the certificate and any intermediate ones after it.

**To change something:**

- **A file's content** (a renewed certificate, a new code, a new image): make
  the new file under another name, give it the owner and mode above, move it
  over the old one, and run `docker restart yurt-server`.
- **A setting, a mount or the release:** `docker rm -f yurt-server`, then the
  `docker run` command with the change. A restart alone keeps the old settings.

Both sign everyone out. Their sandboxes go on in their tabs, and work with the
server again after a new sign-in. After a change that the page depends on, such
as another image or release, the tab asks its user to save their work and go on
in a new tab.

### Behind a proxy

A proxy can do the HTTPS instead. Leave out the two `YURT_TLS_` settings, keep
`YURT_ORIGIN` the address users open, and publish the container's port only
where the proxy reaches it (`-p 127.0.0.1:8080:8080`, or a private container
network). The proxy must keep the `Host` header, pass WebSockets on, and leave
the response headers alone. For nginx:

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }
server {
  listen 443 ssl;
  server_name yurt.example.com;
  ssl_certificate     /etc/nginx/cert.pem;
  ssl_certificate_key /etc/nginx/key.pem;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 1h;
  }
}
```

A tab's short-lived relay tokens are in the addresses it asks for, so nginx
writes them to its access log. They work only with that user's cookie; to keep
them out all the same, add `access_log off;`: the server has a record of its
own.

A connection of a sandbox ends after 5 minutes without data and after 20 at
most, whatever the proxy allows. The record then shows the proxy's address for
every sign-in. The limits are not affected: they belong to a session, not to an
address. The server sends no `Strict-Transport-Security`; if you want it, set it
at the proxy.

## Settings

Environment variables. An unknown `YURT_` variable, a bad value or two settings
that contradict each other stop the start.

| Variable                        | Meaning                                                                                                                                | When unset                                  |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `YURT_ORIGIN`                   | The address users open, such as `https://yurt.example.com`, without a path. `http` only for `localhost` or `127.0.0.1`.                | does not start                              |
| `YURT_ACCESS_CODE_FILE`         | A file with the access code. `new-code` makes one; your own needs 32 to 1,024 printable ASCII characters, no spaces, and to be random. | does not start without the next             |
| `YURT_ACCESS=open`              | No code: everyone who can reach the server may use it.                                                                                 |                                             |
| `YURT_TLS_CERT`, `YURT_TLS_KEY` | Files with the certificate and its key, in PEM. The server then speaks HTTPS.                                                          | HTTP                                        |
| `YURT_PACKAGES=yurt`            | Pass package requests on to Yurt's public repository.                                                                                  | packages only from `/data/packages`         |
| `YURT_PACKAGES_REPO_ID`         | The `id` of the image's trust entry the packages are checked against.                                                                  | `official`, Yurt's                          |
| `YURT_RELAY_ALLOW`              | The names sandboxes may reach. Narrows the way out, does not close it: see "The network".                                              | no network                                  |
| `YURT_RELAY_PORTS`              | The TCP ports they may reach, comma-separated.                                                                                         | `80,443,9418`                               |
| `YURT_RELAY_PRIVATE_NETS`       | Private IPv4 networks they may reach, comma-separated, such as `10.20.0.0/16`.                                                         | public addresses only                       |
| `YURT_RELAY_PRIVATE_NAMES`      | Those of the allowed names that may be in these networks.                                                                              | needed with networks, unless all is allowed |

| Mount                 | What it is                                |
| --------------------- | ----------------------------------------- |
| `/data/packages`      | Your copy of a package repository.        |
| `/data/image.yurtimg` | Your own sandbox image, instead of Yurt's |

`GET /healthz` answers `ok` without a sign-in, for a health check.

## Who may use it

Everyone types the same access code, once. A session lasts 12 hours, or until
the user signs out, or the server restarts. Only the sign-in page, `/healthz`
and one public script (`/worker_bootstrap.js`) answer without a session.

- **One code for everyone.** The record knows sessions, not people. To shut one
  person out, make a new code, as in "To change something" above, and give it to
  the others.
- **`YURT_ACCESS=open`** is for a server behind your own sign-in proxy, or on a
  network where everyone may use it. Make sure that nobody can go around the
  proxy to the container's port. The record still has no names. Safer is to
  leave this setting out and keep the code, behind the proxy too.
- **Anyone who gets in can use up the relay for the others:** it serves at most
  1,000 sessions and 1,000 connections at a time.
- **The server is trusted by its users.** It supplies the page, the kernel and
  the image, so whoever controls it controls what runs in the tab.

When a session ends, the tab says so. The sandbox in it goes on without packages
or network until someone signs in again, in another tab.

## Packages

With neither `/data/packages` nor `YURT_PACKAGES=yurt`, a sandbox has what its
image holds and installs nothing.

**Passed on.** `YURT_PACKAGES=yurt` fetches each of Yurt's packages from
`packages.yurtos.com` (Cloudflare) when a sandbox asks for it. The browser still
talks only to your server.

**Your own copy** needs no internet once it is made. All of Yurt's packages are
about 2 GB. Leave out `YURT_PACKAGES=yurt`: with both, the server does not
start.

```sh
git clone --depth 1 https://github.com/YurtOS/yurt-packages.git packages
docker run ... -v "$PWD/packages:/data/packages:ro" ... yurtos/yurt-server:$RELEASE
```

Keep it fresh with `git -C packages pull`; that needs no restart. An index says
when it expires, a week after it was made, and `pkg` refuses it 30 days after
that. The record has both dates at the start, and again every day once the index
has expired.

Either way `pkg`, in the sandbox, checks every package against a signer the
image trusts. A copy of Yurt's repository therefore works with Yurt's image and
needs no signature of yours. For a repository that you sign yourself, see
[Serving your own packages](SELF_HOSTED_PACKAGES.md): add your entry to your
image, and name its `id` in `YURT_PACKAGES_REPO_ID`. The address in the entry
does not matter here, and only the named entry is used.

A saved sandbox keeps the signers of the image it was made from. If you drop one
because its key was stolen, sandboxes saved earlier still trust it: discard
them.

## Your own image

Mount a `.yurtimg` file at `/data/image.yurtimg`.
[Build your own service](BUILD_YOUR_OWN.md) shows how to make one from a sandbox
with `yurt commit`, which prints where the file is. If Yurt runs in a container,
as it does there, copy the file out before you remove that container:

```sh
docker cp doc-yurt:/var/lib/yurt/.yurt/images/py-server.yurtimg image.yurtimg
docker run ... -v "$PWD/image.yurtimg:/data/image.yurtimg:ro" ... yurtos/yurt-server:$RELEASE
```

Two things differ from Yurt's image:

- It starts more slowly, because Yurt's starts from a saved snapshot.
- The full-page Notebook and JupyterLab need that snapshot, so they are not
  offered. The notebook on the home page is, if the image or the packages have
  what it needs.

## The network

A sandbox has no network unless you set `YURT_RELAY_ALLOW` and its user turns
"Network" on. Its connections then leave from your server, over IPv4 and TCP.

```sh
-e 'YURT_RELAY_ALLOW=registry.npmjs.org,github.com'
```

An entry is a name, or `*.` and a domain for every name under it. `*` alone
allows every public address. Keep the quotes: a shell may read a `*` itself. A
name that is not listed is refused before it is looked up, and only addresses
that a listed name led to can be connected to.

> **This list narrows what a sandbox can reach. It does not stop an agent that
> is trying to send data out.** The server sees addresses, not sites. Large
> hosting networks serve many customers from one address, so a sandbox that may
> reach one site there can reach others, an attacker's included, and the record
> shows the name you listed. A wildcard can cover storage that anyone can rent.
> And every listed site can receive whatever the agent can read. Give an agent
> only data that you would let it send to the places you list.

**Private networks.** Unless you list them, private address ranges cannot be
reached (`10.0.0.0/8`, `192.168.0.0/16` and the like). That goes by the address
alone: an internal service on a public address is reachable with `*`, or by a
name you list. And every connection comes from your server, so a service that
trusts your server's address trusts the sandboxes. If that matters, limit what
the server's machine can reach with a firewall too.

To let a sandbox reach an internal service, give all three:

```sh
-e 'YURT_RELAY_ALLOW=registry.npmjs.org,git.corp.example' \
-e YURT_RELAY_PRIVATE_NETS=10.20.0.0/16 \
-e YURT_RELAY_PRIVATE_NAMES=git.corp.example
```

A listed name that is not among the private ones is refused when it leads to a
private address. With `*`, every address in the private networks is reachable,
by number too. List the smallest network that will do, and none that holds the
container's own neighbours and gateway, or your cloud's own services, unless you
mean them. Whatever you list, `0.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16`
(where most clouds keep a machine's credentials), `224.0.0.0/3` and
`168.63.129.16` (Azure's platform) stay refused.

The relay connects directly. It cannot use a proxy that your servers may need to
reach the internet.

## The record

One line of JSON for each event, on stdout, for your own log system. It never
holds what a connection carried, the code, a cookie or a token that works. The
lines about names and connections also have `token`, which is only an id, and
`request`, a label that the page chooses. Names, addresses and labels come from
the sandbox or the page, so they can hold anything a user or an agent put there.

| `event`                      | What it says                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- |
| `start`                      | the version and the settings, without the code                                                        |
| `package index`              | until when your copy's index is good (`expires`), and when `pkg` refuses it (`refused`)               |
| `sign-in`, `refused sign-in` | the address; for a sign-in the new session                                                            |
| `lookup`                     | session, name, whether it was allowed                                                                 |
| `connecting`                 | session, address, port and the listed names that led to it, before a connection is made               |
| `connection`                 | when it is over: session, address, port, those names, bytes each way, how long, or why it was refused |
| `package file`               | session, path, status and size                                                                        |
| `not recorded`               | how many more of the limited events (below) there were in a minute than are written                   |

It shows what left through your server. It does not show what happened inside a
sandbox: that is in the user's browser, which the user controls.

Some events are written at most 30 times a minute and then only counted: a
session's refused lookups, connections and package files, together; the refused
sign-ins of the whole server; and with `YURT_ACCESS=open` its sign-ins. With
`open` anyone can start many sessions, so do not take the record there as
complete, and limit its size in your log system. (Docker's own log grows without
a limit unless you set one: `--log-opt max-size=50m --log-opt max-file=5`.)

## Limits today

- One container: sessions and the relay's limits live in the process. Two behind
  a load balancer do not know each other's sessions.
- A sandbox runs in the memory of the user's machine. In a desktop browser its
  files and the kernel can take almost 2 GiB (1 GiB in Safari and in the Suspend
  notebook), and its programs up to 1 GiB more. Installed packages count as
  files.
- The relay does TCP over IPv4 only, and cannot use an outgoing proxy.
- Without the network, `pip` cannot install packages from PyPI.
- The page's local agent, uploaded snapshots and the Playwright bridge need
  other hosts, so your server's page does not offer them.

## Licenses

The image's third-party notices are in it, in `/usr/share/doc/yurt-server/`. If
you pass the image on to others, pass them on too.
