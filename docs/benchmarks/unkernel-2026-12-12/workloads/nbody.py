# n-body (after the Computer Language Benchmarks Game program), pure Python.
import sys, time
def main(n):
    PI = 3.14159265358979323; SM = 4 * PI * PI; DPY = 365.24
    B = [
        [[0.0, 0.0, 0.0], [0.0, 0.0, 0.0], SM],
        [[4.84143144246472090e+00, -1.16032004402742839e+00, -1.03622044471123109e-01],
         [1.66007664274403694e-03 * DPY, 7.69901118419740425e-03 * DPY, -6.90460016972063023e-05 * DPY], 9.54791938424326609e-04 * SM],
        [[8.34336671824457987e+00, 4.12479856412430479e+00, -4.03523417114321381e-01],
         [-2.76742510726862411e-03 * DPY, 4.99852801234917238e-03 * DPY, 2.30417297573763929e-05 * DPY], 2.85885980666130812e-04 * SM],
        [[1.28943695621391310e+01, -1.51111514016986312e+01, -2.23307578892655734e-01],
         [2.96460137564761618e-03 * DPY, 2.37847173959480950e-03 * DPY, -2.96589568540237556e-05 * DPY], 4.36624404335156298e-05 * SM],
        [[1.53796971148509165e+01, -2.59193146099879641e+01, 1.79258772950371181e-01],
         [2.68067772490389322e-03 * DPY, 1.62824170038242295e-03 * DPY, -9.51592254519715870e-05 * DPY], 5.15138902046611451e-05 * SM]]
    px = py = pz = 0.0
    for (r, v, m) in B:
        px -= v[0] * m; py -= v[1] * m; pz -= v[2] * m
    B[0][1][:] = [px / SM, py / SM, pz / SM]
    pairs = [(B[i], B[j]) for i in range(len(B)) for j in range(i + 1, len(B))]
    def energy():
        e = 0.0
        for (r1, v1, m1), (r2, v2, m2) in pairs:
            dx = r1[0] - r2[0]; dy = r1[1] - r2[1]; dz = r1[2] - r2[2]
            e -= (m1 * m2) / ((dx * dx + dy * dy + dz * dz) ** 0.5)
        for (r, v, m) in B:
            e += m * (v[0] * v[0] + v[1] * v[1] + v[2] * v[2]) / 2.0
        return e
    e0 = energy(); dt = 0.01
    for _ in range(n):
        for ([x1, y1, z1], v1, m1, [x2, y2, z2], v2, m2) in [(a[0], a[1], a[2], b[0], b[1], b[2]) for a, b in pairs]:
            dx = x1 - x2; dy = y1 - y2; dz = z1 - z2
            mag = dt * ((dx * dx + dy * dy + dz * dz) ** -1.5)
            b1m = m1 * mag; b2m = m2 * mag
            v1[0] -= dx * b2m; v1[1] -= dy * b2m; v1[2] -= dz * b2m
            v2[0] += dx * b1m; v2[1] += dy * b1m; v2[2] += dz * b1m
        for (r, [vx, vy, vz], m) in B:
            r[0] += dt * vx; r[1] += dt * vy; r[2] += dt * vz
    return e0, energy()
t = time.perf_counter()
e0, e1 = main(int(sys.argv[1]) if len(sys.argv) > 1 else 200000)
print("nbody %.9f %.9f %.3fs" % (e0, e1, time.perf_counter() - t), flush=True)
