# Threat model

This page is for developers who consider running agents, or code that agents
write, in Yurt. It says what Yurt protects, from whom, on which host, what we
tested, and what is still open. It describes the release of 2027-01-02.

**Yurt is not yet a boundary to rely on against code that tries to break out.**
Today it suits a program you trust that works on data you do not. It limits what
such a program can reach by mistake, and it has several layers of protection
with tests. But no outside party has audited it yet, and the gaps below are
open. To run hostile code today, put Yurt inside a boundary of your own: a
separate virtual machine, with no credentials in it, on a network you control.

The kernel source is not public, so you cannot check these claims against it.

## What we protect, and from whom

Yurt aims to protect the host's files, processes, credentials and network
position, one sandbox from another, and the host's ability to keep running. How
far it does depends on the platform, the setup and the threat, and the
[known gaps](#known-gaps) limit it.

| Who                                  | Position today                                                                                                                                                                                                          |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A program in the sandbox             | Checks and limits on the host stand in its way. Not yet qualified as a boundary                                                                                                                                         |
| An image you did not make            | Its programs are treated as above. Yurt checks sizes and digests while it imports the image, with your user's rights. It then prepares and compiles the image on the host, in a confined process outside the first wall |
| A program that took over Yurt itself | Yurt's kernel is WebAssembly too, so the host still checks its calls. No test yet plays a hostile kernel end to end                                                                                                     |
| Code that broke out into the host    | On Linux and macOS, `yurt` and the desktop app confine each sandbox's host process. This has known limits, below                                                                                                        |
| Another sandbox on the same computer | Each has its own process and memory. **Not enough for parties that are hostile to each other**, see below                                                                                                               |
| Another user of the computer         | The `yurt` daemon refuses them                                                                                                                                                                                          |
| Another program of the same user     | **Not protected against.** It can control your sandboxes                                                                                                                                                                |

**Do not put customers who do not trust each other on one computer with only
Yurt between them.** Separate sandboxes keep tasks from getting in each other's
way by accident. They are not qualified to hold an attacker. Give each party a
virtual machine of its own, and run Yurt inside it.

Not covered: bugs in your operating system, processor or browser, timing side
channels, a hostile administrator, and a program that only exhausts its own
sandbox.

## What you have to trust

A fault in any of these can undo a wall, or hand you something other than what
we built:

| Part                                                                            | What it does                                                              | What it can reach                                                                                                                                                   |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The WebAssembly engine (Wasmtime with our patches; in the page, your browser's) | Is the first wall                                                         | Runs inside the sandbox's host process, or the tab                                                                                                                  |
| Yurt's host code                                                                | Checks each call and does the real work: files, network, terminal         | What the sandbox's host process may reach                                                                                                                           |
| The `yurt` command, its daemon and the desktop app                              | Start, stop and confine sandboxes; import images; restore checkpoints     | All that your user can                                                                                                                                              |
| The image compiler                                                              | Prepares an image's programs on the host. Sandboxes run the code it makes | What a confined process may reach. The [known gaps](#known-gaps) in confinement apply                                                                               |
| Your operating system or browser                                                | Enforces the second wall                                                  | Everything                                                                                                                                                          |
| The network relay, for the page only                                            | Carries the sandbox's connections when Network is on                      | Names looked up, addresses reached, and the contents of connections that are not encrypted or whose program does not check certificates, which it could also change |
| Our release process, on GitHub, Cloudflare and Docker Hub                       | Builds and serves what you install                                        | All that your user can, and more during an install with `sudo`                                                                                                      |

Yurt's kernel is not in the list on purpose: the walls are meant to hold when it
fails. That is not fully tested yet. What is inside the sandbox, such as keys,
is not protected from the kernel.

What is signed, and what is not:

- Packages for `pkg` are signed by our release workflow, and `pkg` checks the
  signature, the sha256 and the size before it installs. The apt repository is
  signed too.
- **The macOS app is not notarized.**
- **A digest does not say who made an image.** It shows that you got the bytes
  you asked for, not that their maker is honest. Yurt checks no signature on
  images or checkpoints.
- What you install with `pip`, `npm` and the like comes from those registries,
  and we do not check it.

## The walls, host by host

The first wall is the same everywhere: guest programs and Yurt's kernel are
WebAssembly. They have their own memory and can call only the functions the host
gives them, and the host checks those calls. The second wall is for code that
breaks through the first, and it differs.

This is `yurt run` on Linux or macOS. The frames named first and second wall are
the walls, and the arrows are what crosses them:

```mermaid
flowchart TB
  image["Images"]
  checkpoint["Checkpoints"]
  subgraph computer["Your computer, with your user's rights"]
    daemon["yurt command and daemon"]
    folder["Folders you bind with -v"]
        private["Your other files"]
    subgraph compile["A confined process of its own"]
      compiler["Image compiler"]
    end

    subgraph process["Second wall: one confined host process for each sandbox"]
      host["Yurt's host code: checks every call"]
      subgraph wasm["First wall: WebAssembly"]
        programs["Programs in the sandbox"]
        kernel["Yurt's kernel"]
      end
    end
  end
  internet["Internet"]
  internal["Internal networks and your computer's own services"]

  image -->|"sizes and digests checked on import"| daemon
  checkpoint -->|"nobody checks who made it"| daemon
    daemon -->|"programs of the image"| compiler
  compiler -->|"compiled programs"| host
  daemon -->|"starts and stops"| host

  programs <-->|"system calls"| host
  kernel <-->|"system calls and host calls"| host
  host <-->|"read and write, or only read with :ro"| folder
  host <-->|"on by default"| internet
  host -.-x|"blocked by default, except on some clouds"| internal
  host -.-x|"not visible"| private
```

The blocked arrows hold for programs in the sandbox. Code that breaks through
the first wall is held only by the second, which does not stop network access
and, on Linux, does not fully protect the owner and permissions of your files
([known gaps](#known-gaps)). On macOS, do not count on the second wall. In the
browser, the browser's own protections take the place of the second wall, and
the network goes through Yurt's relay.

### Linux

- The operating system confines each sandbox's process: which files it can
  reach, which system calls it can make, and that it cannot touch other
  processes.
- **This needs Linux 6.2 or later, with Landlock enabled.** Without it `yurt`
  and the desktop app do not start, and say why. You can force them with
  `YURT_UNCONFINED_RUNTIMES=1`. Then there is no second wall: code that breaks
  out can do whatever your user can.
- The number of tasks of a sandbox's host process is limited, and processor time
  is shared fairly between sandboxes, only when the daemon has a control group
  of its own, for example as a systemd service with `Delegate=yes`. That is a
  share, not a cap: a sandbox alone may use every processor. A daemon that
  `yurt` starts from a shell has neither.
- The daemon checks at its start whether it has such a group, with the `pids`
  and `cpu` controllers. If not, it starts all the same and writes a warning to
  its log. The `yurt` command does not show that warning.
- Run the daemon as an ordinary user made for it, not as root. Confinement is
  weaker under root.

### macOS

- **Do not count on a second wall like the one on Linux.** `yurt` does confine
  each sandbox's process, with a macOS sandbox profile, but this is new and has
  had little testing. Running untrusted code on macOS is not supported.
- There are no operating-system limits on the memory, processor time or number
  of tasks that a sandbox's host process uses.

### In the browser

- The sandbox relies on WebAssembly and on the browser's own protections, such
  as its sandboxed processes and the separation of sites. Yurt adds no wall of
  the operating system here.
- The sandbox has no network until you turn it on, except for package files,
  which the page fetches for it. Then it goes only through Yurt's relay
  ([details](KNOWN_LIMITS.md#in-the-browser)).

## What a sandbox can do by default

- **`yurt run` gives the sandbox access to the internet**, because ordinary
  programs expect it. A program in it can send out anything it can read.
  `--network none` turns the network off. Your computer's own services and
  internal networks are blocked by default, with an exception on some clouds
  ([known gaps](#known-gaps)).
- **A folder you bind with `-v` is writable unless you add `:ro`.** Programs in
  the sandbox can change and delete what is in a writable one. With
  `-v HOST:GUEST:ro`, in `yurt run` and `yurt restore`, they can read the folder
  but not change it. A read-only folder inside a writable one is refused. The
  rest of your files are not visible.
- **Memory is limited to 1 GiB** for the guest's programs unless you set another
  limit. Yurt's own memory on the host comes on top.
- **Processor time and disk space have no limit.**

## Secrets

- Every program in a sandbox can read a secret you give to that sandbox, and
  send it out if there is a network. Yurt does not hide it.
- **A checkpoint contains the secrets that were in memory** when you made it.
  Treat the file like the secrets themselves: do not share it or put it in a
  repository.
- Give an agent keys made for the job: narrow, short-lived and easy to revoke.

## When an AI agent works in the sandbox

An agent reads text from files, web pages and the output of programs, and that
text can hold instructions. An agent can follow them with the rights you gave
it. **Every wall on this page can hold, and you can still be harmed:** the agent
leaks a key, pushes bad code or deletes the folder you bound, all with access
that it was given.

Yurt does not detect this. It limits what the agent can reach, and that depends
on you:

- Treat whatever the agent can read, change or send as available to whoever
  wrote the text it reads.
- Give one task one sandbox, with keys for that task alone. Do not put the keys
  of two tasks in one sandbox. Give two customers
  [a virtual machine each](#what-we-protect-and-from-whom).
- Turn the network off when the task does not need it. `yurt run` cannot allow
  only some addresses on the internet, so an agent that has the network can
  reach all of it.
- Bind a folder with `:ro` when the task only reads it. When the task changes
  files, bind a copy of the folder rather than the original, and read the
  changes before you take them back.
- Keep the steps that cannot be undone outside the sandbox, behind a person's
  OK: paying, publishing, merging, sending, deleting.

## What we tested, and where

"Passed" means that our own automated tests of this passed: on Linux in
continuous integration, on macOS in runs on one Apple Silicon Mac, on
2026-12-31. The test of the memory limit on Linux ran on 2027-01-01. The
browser's host code was tested in Deno, not in a real browser. The tests ran on
development versions made after the release of 2026-12-29. They have not been
run again on the release of 2027-01-02. "Passed" says only that the specific
scenarios we tested behaved as expected on the tested versions and setups.

| Attack                                                         | Linux                                | macOS                     | Browser's host code, in Deno |
| -------------------------------------------------------------- | ------------------------------------ | ------------------------- | ---------------------------- |
| A guest program reaches files outside its folders              | Passed, one test not run             | Passed                    | Passed                       |
| A guest program reaches networks it should not                 | Passed                               | Passed, two tests not run | Passed                       |
| A guest program runs past a time limit that you set            | Passed                               | Passed                    | Not tested                   |
| A guest program uses up open files                             | Passed                               | Passed                    | Not tested                   |
| A guest program reaches the memory limit                       | Passed                               | Passed                    | Not tested                   |
| A guest program fills the in-memory disk                       | Not tested                           | Not tested                | Passed                       |
| One sandbox takes the processor time or tasks of the others    | Passed, with a control group         | Not run                   | Not tested                   |
| Something is left running after a sandbox is killed            | Passed                               | Not run                   | Not tested                   |
| Code that broke out reads or writes files it was not given     | Passed, except owner and permissions | Not run                   | Not tested                   |
| A taken-over kernel makes a host call that the sandbox may not | Passed, call by call                 | Not run                   | Not tested                   |

- Without a time limit of your own, nothing stops a busy program: there is no
  default one.
- One test of file access, a race, is not run in Linux continuous integration.
  Two tests of network access were not run on macOS.
- The test of one sandbox against the others ran with a control group, as
  described under [Linux](#linux).
- The row on code that broke out does not cover the owner and permissions of
  files, which are known gap 2.
- The last row tests calls one by one. It is not a full attack by a hostile
  kernel.

## Known gaps

The most serious come first. This list is not complete: smaller open items are
left out.

1. **Code that breaks out keeps your network access**, on Linux and macOS, even
   when the sandbox itself had none. That includes your internal networks and
   your computer's own services.
2. **Confinement is not complete.** It is missing where you turned it off, and
   on macOS it is new. On Linux, code that breaks out can in some setups still
   change the owner and permissions of your other files. Assume that yours is
   one of them.
3. **Secrets are readable inside the sandbox** and are kept in checkpoints.
4. **Nothing checks who made a checkpoint.** Restore only files you trust.
5. **The host's memory is not capped for each sandbox.** Only on Linux, and only
   with a control group, are tasks capped and processor time shared fairly. On
   macOS, preparing an image has no memory limit either.
6. **No disk limit.** A sandbox can fill the host's disk.
7. **No default limit on processor time or on how long a sandbox runs.**
8. **No full test with a hostile kernel.**
9. **The block on internal cloud addresses is not complete** for every cloud.
10. **Users and permissions inside a sandbox are not a wall.** Two parties that
    do not trust each other need a virtual machine each, not only a sandbox
    each.

## Reporting a problem

Please report privately, as the [security policy](../SECURITY.md) describes.
