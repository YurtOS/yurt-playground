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
Frames out: {"t": "ready"}
            {"t": "stream", "name": "stdout"|"stderr", "text": "..."}
            {"t": "result", "data": {...}, "metadata": {...}}
            {"t": "display", "type": "display_data"|"update_display_data"|
                "clear_output", "content": {...}}
            {"t": "error", "ename": "...", "evalue": "...", "traceback": [...]}
            {"t": "done", "count": N}                 after every cell
"""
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
    import ipykernel.kernelbase
    from ipykernel.iostream import IOPubThread, OutStream
    from ipykernel.kernelapp import IPKernelApp
    from ipykernel.zmqshell import ZMQDisplayPublisher
    from IPython.core.interactiveshell import InteractiveShell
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
interrupted = False


def on_interrupt(signum, frame):
    """Raise only inside a cell: ipykernel, interrupted around one, would
    never answer it. And not inside its write(), which can leave its lock held,
    and every later output waiting: write() below raises once that is over."""
    global interrupted
    writing = False
    while frame is not None:
        if frame.f_code is stream_write.__code__:
            writing = True
        elif frame.f_code is InteractiveShell.run_cell_async.__code__:
            if not writing:
                raise KeyboardInterrupt
            interrupted = True
        frame = frame.f_back


# The bytes of output the kernel sent and serve() has read. Each has one writer,
# the IOPub thread and serve()'s, so neither needs a lock: an interrupt can leave
# one held.
sent = received = 0
# How far ahead of the page a cell may write. Past it the cell waits, as a program
# does for a slow terminal: the output would pile up in memory, and an
# interrupted cell ends only once the page has all of it.
AHEAD = 1 << 20


def keep_pace():
    # A forked child's counts stand still, and the two threads must not wait for
    # themselves.
    while (sent - received > AHEAD and os.getpid() == PID
           and threading.current_thread() not in (server, kernel.iopub_thread.thread)):
        time.sleep(0.01)


def send(thread, message, *args, really_send=IOPubThread._really_send, **kwargs):
    global sent
    really_send(thread, message, *args, **kwargs)
    sent += sum(map(len, message))


def write(stream, string):
    global interrupted
    keep_pace()
    try:
        length = stream_write(stream, string)
    finally:
        if interrupted and threading.current_thread() is threading.main_thread():
            interrupted = False
            raise KeyboardInterrupt
    # Not sent yet, so not counted yet.
    stream.unsent = getattr(stream, "unsent", 0) + len(string)
    if stream.unsent > AHEAD // 16:
        stream.unsent = 0
        stream.flush()
    return length


def publish(publisher, *args, publish=ZMQDisplayPublisher.publish, **kwargs):
    keep_pace()
    publish(publisher, *args, **kwargs)


class Output(ZMQSocketChannel):
    def _recv(self, **kwargs):
        global received
        message = self.socket.recv_multipart(**kwargs)
        received += sum(map(len, message))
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
    client = BlockingKernelClient(connection_file=CONNECTION_FILE, iopub_channel_class=Output)
    client.context.setsockopt(zmq.RCVHWM, 0)
    client.load_connection_file()
    client.start_channels()
    client.wait_for_ready(timeout=120)
    emit({"t": "ready"})
    for line in lines(client):
        try:
            frame = json.loads(line)
        except ValueError:
            continue
        if frame.get("t") == "visitor":
            new_visitor(frame["tz"])
            emit({"t": "ready"})
        elif frame.get("t") == "exec":
            reply = client.execute_interactive(
                frame.get("code", ""), allow_stdin=False, stop_on_error=False,
                output_hook=on_output)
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
PID = os.getpid()
kernel = Kernel.instance(ip="127.0.0.1", connection_file=CONNECTION_FILE)
kernel.initialize(["--HistoryManager.enabled=False"])
kernel.shell.ask_exit = refuse_exit
server = threading.Thread(target=serve_and_exit, daemon=True)
OutStream.write, ZMQDisplayPublisher.publish = write, publish
server.start()
kernel.start()
