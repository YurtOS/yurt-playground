# Threat model

This page is for developers who consider running agents, or code that agents
write, in Yurt. It says what Yurt protects, from whom, on which host, what we
tested, and what is still open. It describes the release of 2026-12-29.

**Yurt is not yet a boundary to rely on against code that tries to break out.**
Today it suits a program you trust that works on data you do not. It limits what
such a program can reach by mistake, and it has several layers of protection
with tests. But no outside party has audited it yet, and the gaps below are
open. To run hostile code today, put Yurt inside a boundary of your own: a
separate virtual machine, with no credentials in it, on a network you control.

The kernel source is not public, so you cannot check these claims against it.

## What we protect, and from whom

We protect the host's files, processes, credentials and network position, one
sandbox from another, and the host's ability to keep running.

| Who                                  | Position today                                                                                                                                                                                 |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A program in the sandbox             | Checks and limits on the host stand in its way. Not yet qualified as a boundary                                                                                                                |
| An image you did not make            | Its programs are treated as above. Yurt checks sizes and digests while it imports the image. It also prepares and compiles the image on the host, in a confined process outside the first wall |
| A program that took over Yurt itself | Yurt's kernel is WebAssembly too, so the host still checks its calls. No test yet plays a hostile kernel end to end                                                                            |
| Code that broke out into the host    | On Linux and macOS, `yurt` and the desktop app confine each sandbox's host process. This has known limits, below                                                                               |
| Another sandbox on the same computer | Each has its own process and memory                                                                                                                                                            |
| Another user of the computer         | The `yurt` daemon refuses them                                                                                                                                                                 |
| Another program of the same user     | **Not protected against.** It can control your sandboxes                                                                                                                                       |

Not covered: bugs in your operating system, processor or browser, timing side
channels, a hostile administrator, and a program that only exhausts its own
sandbox.

## The walls, host by host

The first wall is the same everywhere: guest programs and Yurt's kernel are
WebAssembly. They have their own memory and can call only the functions the host
gives them, and the host checks those calls. The second wall is for code that
breaks through the first, and it differs.

This is `yurt run` on Linux or macOS. The two inner frames are the walls, and
the arrows are what crosses them:

```mermaid
flowchart TB
  image["Images"]
  checkpoint["Checkpoints"]
  subgraph computer["Your computer, with your user's rights"]
    daemon["yurt daemon"]
    folder["Folders you bind with -v"]
    private["Your other files"]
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
  daemon -->|"starts and stops"| host
  programs <-->|"system calls"| host
  kernel <-->|"system calls and host calls"| host
  host <-->|"read and write"| folder
  host <-->|"on by default"| internet
  host -.-x|"blocked by default, except on some clouds"| internal
  host -.-x|"not visible"| private
```

The blocked arrows hold for programs in the sandbox. Code that breaks through
the first wall is held only by the second, which does not stop network access
and, on Linux, does not fully protect the owner and permissions of your files
([known gaps](#known-gaps)). On macOS, do not count on the second wall. In the
browser, the tab takes the place of the host process, and the network goes
through Yurt's relay.

### Linux

- The operating system confines each sandbox's process: which files it can
  reach, which system calls it can make, and that it cannot touch other
  processes.
- **This needs Linux 6.2 or later, with Landlock enabled.** Without it `yurt`
  and the desktop app do not start, and say why. You can force them with
  `YURT_UNCONFINED_RUNTIMES=1`. Then there is no second wall: code that breaks
  out can do whatever your user can.
- Limits on the processor time and number of tasks of a sandbox's host process
  exist only when the daemon has a control group of its own, for example as a
  systemd service with `Delegate=yes`. A daemon that `yurt` starts from a shell
  has none.
- Run the daemon as an ordinary user made for it, not as root. Confinement is
  weaker under root.

### macOS

- **Do not count on a second wall like the one on Linux.** `yurt` does confine
  each sandbox's process, with a macOS sandbox profile, but this is new and has
  had little testing. Running untrusted code on macOS is not supported.
- There are no operating-system limits on the memory, processor time or number
  of tasks that a sandbox's host process uses.

### In the browser

- The browser's tab is the wall between the sandbox and your computer. We rely
  on the browser's maker for it.
- The sandbox has no network until you turn it on, except for package files,
  which the page fetches for it. Then it goes only through Yurt's relay
  ([details](KNOWN_LIMITS.md#in-the-browser)).

## What a sandbox can do by default

- **`yurt run` gives the sandbox access to the internet**, because ordinary
  programs expect it. A program in it can send out anything it can read.
  `--network none` turns the network off. Your computer's own services and
  internal networks are blocked by default, with an exception on some clouds
  ([known gaps](#known-gaps)).
- **A folder you bind with `-v` is writable.** Programs in the sandbox can
  change and delete what is in it. The rest of your files are not visible.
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

## What we tested, and where

"Passed" means that our own automated tests of this passed: on Linux in
continuous integration, on macOS in one run on one Apple Silicon Mac, on
2026-12-31. The browser's host code was tested in Deno, not in a real browser.
The tests ran on development versions made after the release. Passing tests show
that known attacks fail, not that no attack works.

| Attack                                                         | Linux      | macOS      | Browser code, in Deno |
| -------------------------------------------------------------- | ---------- | ---------- | --------------------- |
| A guest program reaches files outside its folders              | Passed     | Passed     | Passed                |
| A guest program reaches networks it should not                 | Passed     | Passed     | Passed                |
| A guest program runs past a time limit that you set            | Passed     | Passed     | Not tested            |
| A guest program uses up open files                             | Passed     | Passed     | Not tested            |
| A guest program reaches the memory limit                       | Not run    | Passed     | Not tested            |
| A guest program fills the in-memory disk                       | Not tested | Not tested | Passed                |
| One sandbox takes the processor time or tasks of the others    | Passed     | Not run    | Not tested            |
| Something is left running after a sandbox is killed            | Passed     | Not run    | Not tested            |
| Code that broke out reads or writes files it was not given     | Passed     | Not run    | Not tested            |
| A taken-over kernel makes a host call that the sandbox may not | Passed     | Not run    | Not tested            |

- Without a time limit of your own, nothing stops a busy program: there is no
  default one.
- One test of file access, a race, is not run in Linux continuous integration.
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
   on macOS it is new. On Linux, code that breaks out can in some setups, such
   as a sandbox with a bound folder, still change the owner and permissions of
   your other files.
3. **Secrets are readable inside the sandbox** and are kept in checkpoints.
4. **Nothing checks who made a checkpoint.** Restore only files you trust.
5. **The host's memory is not capped for each sandbox.** Processor time and
   tasks are capped only on Linux, and only with a control group. On macOS,
   preparing an image has no memory limit either.
6. **No disk limit.** A sandbox can fill the host's disk.
7. **No default limit on processor time or on how long a sandbox runs.**
8. **No full test with a hostile kernel.**
9. **The block on internal cloud addresses is not complete** for every cloud.
10. **`yurt run` cannot bind a folder as read-only.**
11. **Users and permissions inside a sandbox are not a wall.** Give two parties
    that do not trust each other a sandbox each.

## Reporting a problem

Please report privately, as the [security policy](../SECURITY.md) describes.
