"""Times pyperformance workloads in this one Python process, on any system.

Usage: python3 bench.py BENCHMARKS_DIR [WORKLOAD ...]

The benchmark files are pyperformance's own, unmodified: a stand-in `pyperf`
module captures the function each one would time. For each workload, a number
of loops is picked that takes at least MIN_S, then WARMUP values are thrown
away and VALUES are kept, each in seconds per loop. Prints one JSON line per
workload with the workload's answer, computed in a separate call.
"""
import hashlib
import json
import os
import platform
import shlex
import sys
import sysconfig
import time
import types

MIN_S, WARMUP, VALUES = 0.4, 3, 8
root, names = sys.argv[1], sys.argv[2:]


class Runner:
    captured = None

    def __init__(self, add_cmdline_args=None):
        self.metadata, self.options = {}, {}
        self.argparser = self

    def add_argument(self, name, default=None, **_):
        self.options[name.lstrip("-")] = default

    def parse_args(self):
        return types.SimpleNamespace(**self.options)

    def bench_time_func(self, name, func, *args, inner_loops=1):
        Runner.captured = lambda loops: func(loops, *args)

    def bench_func(self, name, func, *args, inner_loops=1):
        def run(loops):
            t0 = time.perf_counter()
            for _ in range(loops):
                func(*args)
            return time.perf_counter() - t0

        Runner.captured = run


sys.modules["pyperf"] = types.SimpleNamespace(
    Runner=Runner, perf_counter=time.perf_counter
)


def load(name, main):
    folder = os.path.join(root, "bm_" + name)
    path = os.path.join(folder, "run_benchmark.py")
    if folder not in sys.path:
        sys.path.append(folder)  # regex_compile imports its neighbours later
    with open(path) as f:
        code = compile(f.read(), path, "exec")
    module = types.ModuleType("__main__" if main else name)
    # json_loads scales its random input by sys.maxsize: give a 32-bit Python
    # the 64-bit one's input, or it parses shorter numbers.
    maxsize, sys.maxsize = sys.maxsize, 2**63 - 1
    try:
        exec(code, module.__dict__)
    finally:
        sys.maxsize = maxsize
    return module


def matmul(dtype, n):
    import numpy as np

    a = np.arange(n * n, dtype=dtype).reshape(n, n) % 97
    b = (a.T * 3 + 1) % 89

    def run(loops):
        t0 = time.perf_counter()
        for _ in range(loops):
            a @ b
        return time.perf_counter() - t0

    return run, lambda: str(int((a @ b).sum()))


def answer(name):
    """The workload's result, from its own functions in a fresh module."""
    m = load(name, main=False)
    if name == "nbody":
        m.bench_nbody(1, m.DEFAULT_REFERENCE, m.DEFAULT_ITERATIONS)
        return f"{m.report_energy():.12f}"
    if name == "richards":
        return str(m.Richards().run(1))
    if name == "json_loads":
        docs = [json.dumps(d) for d in (m.DICT, m.TUPLE, m.DICT_GROUP)]
        again = "".join(json.dumps(json.loads(d)) for d in docs)
        assert again == "".join(docs)
        return hashlib.sha256(again.encode()).hexdigest()[:16]
    if name == "regex_compile":
        import re

        found = [re.compile(r, f) for r, f in m.capture_regexes()]
        return f"{len(found)} {sum(p.groups for p in found)}"
    if name == "fannkuch":
        return str(m.fannkuch(m.DEFAULT_ARG))
    if name == "spectral_norm":
        u = [1] * m.DEFAULT_N
        for _ in range(10):
            v = m.eval_AtA_times_u(u)
            u = m.eval_AtA_times_u(v)
        vbv = sum(a * b for a, b in zip(u, v))
        return f"{(vbv / sum(b * b for b in v)) ** 0.5:.12f}"
    if name == "float":
        return repr(m.benchmark(m.POINTS))
    raise SystemExit(f"no answer defined for {name}")


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


MATMUL = {"matmul_float64": ("float64", 256), "matmul_int64": ("int64", 128)}
OPTIMISATIONS = ("--enable-optimizations", "--with-lto", "--enable-bolt",
                 "--with-tail-call-interp", "--enable-experimental-jit")
flags = shlex.split(sysconfig.get_config_var("CONFIG_ARGS") or "")
has_file = os.path.isfile(sys.executable or "")  # not in Pyodide
info = {"python": sys.version.split(" [")[0],
        "python3_sha256": sha256(sys.executable) if has_file else None,
        "platform": platform.platform(),
        "built_with": [f for f in flags if f.startswith(OPTIMISATIONS)]}
if set(names) & set(MATMUL):
    import numpy
    info["numpy"] = numpy.__version__
print(json.dumps({"info": info}), flush=True)

for name in names:
    began = time.perf_counter()
    if name in MATMUL:
        run, check = matmul(*MATMUL[name])
        result = check()
    else:
        result = answer(name)
        Runner.captured = None
        load(name, main=True)
        run = Runner.captured
    loops = 1
    while (took := run(loops)) < MIN_S:
        loops = max(loops * 2, int(loops * MIN_S / max(took, 1e-4) * 1.1))
    values = [run(loops) / loops for _ in range(WARMUP + VALUES)]
    print(json.dumps({
        "workload": name, "loops": loops, "answer": result,
        "warmup": values[:WARMUP], "values": values[WARMUP:],
        "elapsed": time.perf_counter() - began,
    }), flush=True)
