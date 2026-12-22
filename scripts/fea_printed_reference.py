"""Reference answers for a printed beam from an independent program: 20-node bricks with exact borders between shell and core, by CalculiX.

Usage:  python3 scripts/fea_printed_reference.py

Needs numpy and the `ccx` command (Debian and Ubuntu: apt install calculix-ccx). Offline only. The beam is 150 x 20 x 8 mm, fixed at x = 0 and
loaded evenly over the other end, with the walls and skins of `enderV3KE` in src/fea/layers.ts. Prints the movement of the loaded end along the
force. The figures are the references in test/printed.test.ts.
"""
import collections
import pathlib
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor

import numpy as np

LENGTH, WIDTH, HEIGHT = 150.0, 20.0, 8.0
WALL, SKIN = 0.7842, 0.8
E, NU = 2000.0, 0.3
# The corners of a brick, then its midsides, in the order of C3D20R and in half bricks.
NODES = [(0, 0, 0), (2, 0, 0), (2, 2, 0), (0, 2, 0), (0, 0, 2), (2, 0, 2), (2, 2, 2), (0, 2, 2),
         (1, 0, 0), (2, 1, 0), (1, 2, 0), (0, 1, 0), (1, 0, 2), (2, 1, 2), (1, 2, 2), (0, 1, 2), (0, 0, 1), (2, 0, 1), (2, 2, 1), (0, 2, 1)]
# Even traction on an eight-node face.
FACE = [(0, 0, -1 / 12), (2, 0, -1 / 12), (0, 2, -1 / 12), (2, 2, -1 / 12), (1, 0, 1 / 3), (0, 1, 1 / 3), (2, 1, 1 / 3), (1, 2, 1 / 3)]


def axis(size, shell, inside, fine):
    return np.concatenate([np.linspace(0, shell, fine + 1)[:-1], np.linspace(shell, size - shell, inside * fine + 1)[:-1], np.linspace(size - shell, size, fine + 1)])


def solve(name, force, standing, core, fine):
    # Standing on its end, the skins are at the ends and there is a wall all round.
    ends, flats = (SKIN, WALL) if standing else (WALL, SKIN)
    grid = [axis(LENGTH, ends, 30, fine), axis(WIDTH, WALL, 8, fine), axis(HEIGHT, flats, 4, fine)]
    half = [np.sort(np.concatenate([a, (a[1:] + a[:-1]) / 2])) for a in grid]
    ids, xyz = {}, []

    def node(*at):
        if at not in ids:
            xyz.append([half[k][at[k]] for k in range(3)])
            ids[at] = len(xyz)
        return ids[at]

    shell, inside = [], []
    counts = [len(a) - 1 for a in grid]
    for number, (i, j, k) in enumerate(np.ndindex(*counts), 1):
        x, y, z = ((grid[a][at] + grid[a][at + 1]) / 2 for a, at in enumerate((i, j, k)))
        solid = x < ends or x > LENGTH - ends or y < WALL or y > WIDTH - WALL or z < flats or z > HEIGHT - flats
        (shell if solid else inside).append((number, [node(2 * i + a, 2 * j + b, 2 * k + c) for a, b, c in NODES]))
    weight = collections.defaultdict(float)
    for j, k in np.ndindex(*counts[1:]):
        area = (grid[1][j + 1] - grid[1][j]) * (grid[2][k + 1] - grid[2][k]) / (WIDTH * HEIGHT)
        for a, b, share in FACE:
            weight[node(2 * counts[0], 2 * j + a, 2 * k + b)] += share * area
    lines = ['*NODE,NSET=ALL'] + [f'{n},{x:.10g},{y:.10g},{z:.10g}' for n, (x, y, z) in enumerate(xyz, 1)]
    for label, bricks, young in (('SHELL', shell, E), ('CORE', inside, E * core)):
        lines.append(f'*ELEMENT,TYPE=C3D20R,ELSET={label}')
        for number, nodes in bricks:
            lines += [f'{number},' + ','.join(map(str, nodes[:10])) + ',', ','.join(map(str, nodes[10:]))]
        lines += [f'*MATERIAL,NAME=M{label}', '*ELASTIC', f'{young},{NU}', f'*SOLID SECTION,ELSET={label},MATERIAL=M{label}']
    lines += ['*NSET,NSET=FIX'] + [str(n) for n, p in enumerate(xyz, 1) if p[0] < 1e-9]
    lines += ['*BOUNDARY', 'FIX,1,3', '*STEP', '*STATIC', '*CLOAD']
    lines += [f'{n},{k + 1},{share * f:.12g}' for n, share in weight.items() for k, f in enumerate(force) if f]
    lines += ['*NODE PRINT,NSET=ALL', 'U', '*END STEP']
    with tempfile.TemporaryDirectory() as folder:
        (pathlib.Path(folder) / 'job.inp').write_text('\n'.join(lines) + '\n')
        subprocess.run(['ccx', 'job'], cwd=folder, check=True, stdout=subprocess.DEVNULL)
        text = (pathlib.Path(folder) / 'job.dat').read_text().splitlines()
    moved = np.zeros((len(xyz), 3))
    for line in text:
        words = line.split()
        if len(words) == 4 and words[0].isdigit():
            moved[int(words[0]) - 1] = [float(v) for v in words[1:]]
    mean = sum(share * moved[n - 1] for n, share in weight.items())
    return f'{name:14} core {core:<6} {3 * len(xyz):7} dof  moves {np.dot(mean, force) / np.linalg.norm(force):.6g} mm'


CASES = [('flat, down', (0, 0, -1), False), ('flat, sideways', (0, 1, 0), False), ('standing, down', (0, 0, -1), True), ('flat, pulled', (100, 0, 0), False)]
with ThreadPoolExecutor(4) as pool:
    for line in pool.map(lambda job: solve(*job), [(*case, core, 1) for core in (0.0225, 0.06) for case in CASES]):
        print(line, flush=True)
