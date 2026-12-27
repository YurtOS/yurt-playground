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
    import ipykernel.kernelbase
    from ipykernel.kernelapp import IPKernelApp
    from IPython.core.interactiveshell import InteractiveShell
    from jupyter_client import BlockingKernelClient
except ImportError as error:
    reason = str(error).partition("\n")[0]
    sys.exit(f"this Python cannot run a notebook, which needs pyzmq and ipykernel: {reason}")


class Kernel(IPKernelApp):
    def log_connection_info(self):
        """Nobody else connects."""


def on_interrupt(signum, frame):
    """Raise only inside a cell: ipykernel, interrupted around one, would
    never answer it."""
    while frame is not None:
        if frame.f_code is InteractiveShell.run_cell_async.__code__:
            raise KeyboardInterrupt
        frame = frame.f_back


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


def serve():
    client = BlockingKernelClient(connection_file=CONNECTION_FILE)
    client.load_connection_file()
    client.start_channels()
    client.wait_for_ready(timeout=120)
    emit({"t": "ready"})
    for line in os.fdopen(IN, "rb"):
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
kernel = Kernel.instance(ip="127.0.0.1", connection_file=CONNECTION_FILE)
kernel.initialize(["--HistoryManager.enabled=False"])
threading.Thread(target=serve_and_exit, daemon=True).start()
kernel.start()
