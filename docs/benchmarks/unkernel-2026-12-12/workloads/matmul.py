# import numpy, then a float64 matrix multiply.
import time
t = time.perf_counter()
import numpy as np
ti = time.perf_counter() - t
n = 256
a = np.arange(n * n, dtype=np.float64).reshape(n, n) % 7.0
b = np.arange(n * n, dtype=np.float64).reshape(n, n).T % 5.0
t = time.perf_counter()
for _ in range(10):
    c = a @ b
tm = time.perf_counter() - t
print("matmul %s %.1f import=%.3fs mm=%.3fs" % (np.__version__, c.sum(), ti, tm), flush=True)
