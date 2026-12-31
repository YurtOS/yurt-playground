"""The guest half of the playground's suspend/resume notebook kernel.

One CPython process: an ipykernel on its main thread, and a client of it on
another, fed cells over stdin and answering over stdout, one JSON object per
line. Each frame out begins with FRAME: what is not a frame is Python's own, such
as why it did not start. The page-side worker turns the frames back into Jupyter
messages. No socket leaves the sandbox, so a suspend cuts no connection: it can
land mid-cell, and the resume carries on exactly there.

Frames in:  {"t": "exec", "code": "..."}
            {"t": "visitor", "tz": "..."}   between cells, for an image several
                readers start from: new random seeds and this TZ, then `ready`
Frames out: {"t": "ready", "starts": true}   `starts`: it says `started`
            {"t": "started"}   it has the cell: an interrupt from now on ends it
            {"t": "stream", "name": "stdout"|"stderr", "text": "..."}
            {"t": "result", "data": {...}, "metadata": {...}}
            {"t": "display", "type": "display_data"|"update_display_data"|
                "clear_output", "content": {...}}
            {"t": "error", "ename": "...", "evalue": "...", "traceback": [...]}
            {"t": "done", "count": N}                 after every cell
"""
import contextlib
import functools
import json
import os
import random
import signal
import socket
import sys
import threading
import time
import traceback
import tty

FRAME = "\x1e"
CONNECTION_FILE = "/tmp/yurt-cells.json"

# Where the package has them; the interpreter's own library may be elsewhere.
for path in ("/usr/local/lib/python3.14/site-packages", "/usr/share/yurt-jupyter"):
    if path not in sys.path:
        sys.path.append(path)

# The pty carries a protocol, not a terminal session: no echo, no CR/LF
# rewriting, no ^C (the host interrupts with a signal instead). These are the
# server's own copies: ipykernel takes 1 and 2 for the cells' output, and a
# command that read 0 would take the next cell.
tty.setraw(0)
IN = os.dup(0)
OUT = os.dup(1)
null = os.open(os.devnull, os.O_RDWR)
os.dup2(null, 0)

# Not staged (src/notebook_stage.ts), but their empty directories are, and those
# would import.
sys.modules["debugpy"] = sys.modules["jedi"] = None

try:
    import zmq
    import ipykernel.ipkernel
    import ipykernel.kernelbase
    from ipykernel.iostream import IOPubThread, OutStream
    from ipykernel.kernelapp import IPKernelApp
    from ipykernel.zmqshell import ZMQInteractiveShell
    from IPython.core.events import EventManager
    from IPython.core.interactiveshell import ExecutionResult, InteractiveShell
    from jupyter_client import BlockingKernelClient
    from jupyter_client.channels import ZMQSocketChannel
    from tornado.ioloop import IOLoop
except ImportError as error:
    reason = str(error).partition("\n")[0]
    sys.exit(f"this Python cannot run a notebook, which needs pyzmq and ipykernel: {reason}")


class Kernel(IPKernelApp):
    def log_connection_info(self):
        """Nobody else connects."""

    def init_iopub(self, context):
        # No limit, here and in serve(): past one, zmq drops messages, and
        # without the one that ends a cell the cell never ends. AHEAD is the
        # limit.
        context.setsockopt(zmq.SNDHWM, 0)
        super().init_iopub(context)

    def start(self):
        # ipykernel's threads started with SIGINT blocked (below) and keep it so:
        # once one has taken an interrupt, the sandbox can fail to suspend.
        # Only this thread takes them, from here on.
        IOLoop.current().add_callback(signal.pthread_sigmask, signal.SIG_UNBLOCK, [signal.SIGINT])
        # A cell's own thread may still, which does not end the loop's wait: the
        # byte Python writes for a signal does.
        woken, wake = socket.socketpair()
        woken.setblocking(False)
        wake.setblocking(False)
        IOLoop.current().asyncio_loop.add_reader(woken, woken.recv, 4096)
        signal.set_wakeup_fd(wake.detach(), warn_on_full_buffer=False)
        super().start()


stream_write = OutStream.write
run_code = InteractiveShell.run_code
run_cell_async = InteractiveShell.run_cell_async
showtraceback = InteractiveShell.showtraceback
send_error = ZMQInteractiveShell._showtraceback
cancel_on_sigint = ipykernel.ipkernel.IPythonKernel._cancel_on_sigint
interrupted = False
# The cell's code has started; and an interrupt came before that, while IPython
# still prepared the cell, which takes a second for one of a few MB.
begun = early = False
# An interrupt came while IPython showed the cell's error, whose __str__ may never
# end.
unshown = False
raised = float("-inf")


def interrupt():
    global interrupted, raised
    interrupted, raised = False, time.monotonic()
    if unshown:
        # Else showing this one calls the cell's error's __str__ again.
        raise KeyboardInterrupt from None
    raise KeyboardInterrupt


def on_interrupt(signum, frame):
    """Raise only inside a cell: ipykernel, interrupted around one, would
    never answer it. And not inside its write(), which can leave its lock held,
    and every later output waiting: write() below raises once that is over. Nor
    from a second click, once the cell's code has ended and IPython shows the
    first one's error, which would be lost. A later one may: showing it can run
    the cell's own code. One that comes before the cell's code starts is kept
    for its start: run_cell_code() below. If a hook of the user's runs then
    (%autoreload, an AST transformer), it is raised there too: IPython goes on
    to the cell. True if it is dealt with."""
    global interrupted, early, unshown
    writing = running = showing = executing = hook = False
    called = None
    while frame is not None:
        code = frame.f_code
        if code is stream_write.__code__:
            writing = True
        elif code is run_code.__code__:
            # It calls the cell's code, or IPython's own.
            running = called is not None and called.co_filename != code.co_filename
        elif code is show_cell_error.__code__:
            # Called by IPython, for %run's script too, not by the cell.
            showing = (frame.f_back is not None
                       and frame.f_back.f_code.co_filename == run_code.__code__.co_filename)
        elif code is run_cell_async.__code__:
            early = not begun
            if hook if early else running and not showing or time.monotonic() - raised >= 3:
                unshown = showing
                if not writing:
                    interrupt()
                interrupted = True
                return True
            # The one that ran it, if any, is still running.
            showing = False
        elif code in (EventManager.trigger.__code__, InteractiveShell.transform_ast.__code__):
            # It calls a hook, or IPython's own.
            hook = called is not None and called.co_filename != code.co_filename
        elif code is ipykernel.kernelbase.Kernel.execute_request.__code__:
            executing = True
        called, frame = code, frame.f_back
    if executing and not begun:
        early = True
    return early


@contextlib.contextmanager
def cancel_on_interrupt(kernel, cell):
    """Around a cell with a top-level await. ipykernel's own handler cancels the
    await, which a loop that awaits nothing never notices: on_interrupt() first."""
    with cancel_on_sigint(kernel, cell):
        cancel = signal.getsignal(signal.SIGINT)

        def handler(signum, frame):
            global early
            if on_interrupt(signum, frame):
                return
            if begun:
                cancel()
            else:
                early = True

        signal.signal(signal.SIGINT, handler)
        yield


@functools.wraps(run_cell_async)
async def run_whole_cell(shell, *args, **kwargs):
    """An interrupt raised in IPython's own code, around the cell's, is the cell's
    too: the event loop, and the kernel with it, would end."""
    try:
        return await run_cell_async(shell, *args, **kwargs)
    except KeyboardInterrupt as error:
        shell.showtraceback()
        result = ExecutionResult(None)
        result.error_in_exec = error
        return result


def show_cell_error(shell, *args, **kwargs):
    showtraceback(shell, *args, **kwargs)
    if unshown:
        # IPython only printed that it was interrupted: the cell failed, too.
        shell._showtraceback(KeyboardInterrupt, KeyboardInterrupt(), ["KeyboardInterrupt"])


def send_cell_error(shell, etype, evalue, stb):
    """It calls the error's __str__, as IPython did for `stb`."""
    global unshown
    if unshown:
        unshown, etype, evalue = False, KeyboardInterrupt, KeyboardInterrupt()
    send_error(shell, etype, evalue, stb)


async def run_cell_code(shell, code, *args, **kwargs):
    """IPython's run_code(), once for each statement of the cell."""
    global begun, early, raised
    begun = True
    if early:
        early, raised = False, time.monotonic()
        # Named after this file, which on_output() leaves out of the traceback.
        code = compile("raise KeyboardInterrupt", __file__, "exec")
        kwargs["async_"] = False
    return await run_code(shell, code, *args, **kwargs)


# The bytes of output the kernel sent and serve() has read. Each has one writer,
# the IOPub thread and serve()'s, so neither needs a lock: an interrupt can leave
# one held.
sent = received = 0
# The same two, 8 bytes each, for the children a cell forks: what they print goes
# through this process, and their own copies of the counts stand still.
COUNTS = "/tmp/yurt-cells.counts"
counts = os.open(COUNTS, os.O_WRONLY | os.O_CREAT | os.O_TRUNC)
# How far ahead of the page a cell may write. Past it the cell waits, as a program
# does for a slow terminal: the output would pile up in memory, and an
# interrupted cell ends only once the page has all of it.
AHEAD = 1 << 20
# Whether this is a child some cell forked. Every write asks, and os.getpid() is
# a call into the sandbox's kernel: too slow for that.
forked = False


def in_child():
    global forked
    forked = True


os.register_at_fork(after_in_child=in_child)


def ahead():
    if not forked:
        return sent - received
    # By name: a child may have closed every file it was given.
    try:
        with open(COUNTS, "rb") as file:
            both = file.read()
    except OSError:
        return 0
    return int.from_bytes(both[:8]) - int.from_bytes(both[8:])


def keep_pace():
    # The two threads must not wait for themselves.
    while (ahead() > AHEAD
           and threading.current_thread() not in (server, kernel.iopub_thread.thread)):
        time.sleep(0.01)


def size(message):
    return sum(memoryview(part).nbytes for part in message)


def send(thread, message, *args, really_send=IOPubThread._really_send, **kwargs):
    global sent
    really_send(thread, message, *args, **kwargs)
    sent += size(message)
    if not forked:
        os.pwrite(counts, sent.to_bytes(8), 0)


def send_multipart(thread, message, *args, send_multipart=IOPubThread.send_multipart, **kwargs):
    # An interrupt while a cell's error waited would lose it.
    if not message[0].endswith(b".error"):
        keep_pace()
    send_multipart(thread, message, *args, **kwargs)


def write(stream, string):
    keep_pace()
    try:
        length = stream_write(stream, string)
    finally:
        if interrupted and threading.current_thread() is threading.main_thread():
            interrupt()
    # Not sent yet, so not counted yet.
    stream.unsent = getattr(stream, "unsent", 0) + len(string)
    if stream.unsent > AHEAD // 16:
        stream.unsent = 0
        stream.flush()
    return length


class Output(ZMQSocketChannel):
    def _recv(self, **kwargs):
        global received
        message = self.socket.recv_multipart(**kwargs)
        received += size(message)
        os.pwrite(counts, received.to_bytes(8), 8)
        return self.session.deserialize(self.session.feed_identities(message)[1])


def refuse_exit():
    """`exit` and `quit`, which would stop the kernel: an error, as sys.exit()."""
    raise SystemExit


def emit(frame):
    data = (FRAME + json.dumps(frame) + "\n").encode()
    while data:
        data = data[os.write(OUT, data):]


def on_output(message):
    kind, content = message["msg_type"], message["content"]
    if kind == "stream":
        emit({"t": "stream", "name": content["name"], "text": content["text"]})
    elif kind == "execute_result":
        emit({"t": "result", "data": content["data"], "metadata": content["metadata"]})
    elif kind in ("display_data", "update_display_data", "clear_output"):
        emit({"t": "display", "type": kind, "content": content})
    elif kind == "execute_input":
        emit({"t": "started"})
    elif kind == "error":
        emit({"t": "error", "ename": content["ename"], "evalue": content["evalue"],
              # An interrupt is raised here, below the cell's frames.
              "traceback": [part for part in content["traceback"] if __file__ not in part]})


def new_visitor(tz):
    """Not as a cell: that would touch the namespace, `_` and the history."""
    os.environ["TZ"] = tz
    time.tzset()
    random.seed()
    if "numpy.random" in sys.modules:
        sys.modules["numpy.random"].seed()


def lines(client):
    """The lines of IN. What cells still write once they are done, from a thread,
    is read here and dropped: it would pile up."""
    poller = zmq.Poller()
    poller.register(IN, zmq.POLLIN)
    poller.register(client.iopub_channel.socket, zmq.POLLIN)
    rest = b""
    while True:
        if IN not in dict(poller.poll()):
            client.get_iopub_msg()
            continue
        data = os.read(IN, 65536)
        if not data:
            return
        *whole, rest = (rest + data).split(b"\n")
        yield from whole


def serve():
    global raised, begun, early, unshown
    client = BlockingKernelClient(connection_file=CONNECTION_FILE, iopub_channel_class=Output)
    client.context.setsockopt(zmq.RCVHWM, 0)
    client.load_connection_file()
    client.start_channels()
    client.wait_for_ready(timeout=120)
    emit({"t": "ready", "starts": True})
    for line in lines(client):
        try:
            frame = json.loads(line)
        except ValueError:
            continue
        if frame.get("t") == "visitor":
            new_visitor(frame["tz"])
            emit({"t": "ready", "starts": True})
        elif frame.get("t") == "exec":
            # No click was for this one yet.
            raised = float("-inf")
            reply = client.execute_interactive(
                frame.get("code", ""), allow_stdin=False, stop_on_error=False,
                output_hook=on_output)
            begun = early = unshown = False
            emit({"t": "done", "count": reply["content"].get("execution_count", 0)})


def serve_and_exit():
    try:
        serve()
    except BaseException:
        os.write(OUT, traceback.format_exc().encode())
        os._exit(1)
    os._exit(0)


# ipykernel sends what a command writes to 1 and 2 to the cell, and copies it to
# where they led before: here, that would show it twice.
os.dup2(null, 1)
os.dup2(null, 2)
ipykernel.kernelbase.default_int_handler = on_interrupt
signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGINT])
IOPubThread._really_send = send
# Before initialize(), which keeps the shell's own copy of it.
ZMQInteractiveShell._showtraceback = send_cell_error
kernel = Kernel.instance(ip="127.0.0.1", connection_file=CONNECTION_FILE)
kernel.initialize(["--HistoryManager.enabled=False"])
kernel.shell.ask_exit = refuse_exit
# It keeps all that cells ever print, for %notebook.
kernel.shell._tee = lambda channel: contextlib.nullcontext()
kernel.shell._format_exception_for_storage = lambda error: {
    "ename": type(error).__name__, "evalue": "", "traceback": []}
# For its reply, which nobody reads, it calls an error's __str__ after the cell.
ipykernel.ipkernel.str = lambda value: "" if isinstance(value, BaseException) else str(value)
server = threading.Thread(target=serve_and_exit, daemon=True)
InteractiveShell.run_code, InteractiveShell.run_cell_async = run_cell_code, run_whole_cell
InteractiveShell.showtraceback = show_cell_error
ipykernel.ipkernel.IPythonKernel._cancel_on_sigint = cancel_on_interrupt
OutStream.write, IOPubThread.send_multipart = write, send_multipart
server.start()
kernel.start()
