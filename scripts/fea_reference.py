"""Reference answers for the Phase 17 fixtures from an independent program: conforming ten-node tetrahedra (Gmsh) solved by CalculiX.

Usage:  python3 scripts/fea_reference.py [bar|beam|plate-pull|plate-bend ...]

Needs `pip install gmsh numpy` and the `ccx` command (Debian and Ubuntu: apt install calculix-ccx). Offline only: neither is part of the site.
Works in a temporary folder. Prints, for each mesh, the movement of the loaded face averaged over its area, the strain energy and the total
reaction. The converged figures are the references in src/fea/fixtures.ts.
"""
import collections
import pathlib
import subprocess
import sys
import tempfile

import gmsh
import numpy as np

# The material of benchmarkMaterial in src/fea/fixtures.ts.
E, NU = 2000.0, 0.3
CASES = {
    # name: (box, hole (x, y, radius) or None, force on the end x = length, mesh sizes)
    'bar': ((100, 10, 10), None, (100, 0, 0), (5, 3)),
    'beam': ((200, 10, 10), None, (0, 0, -1), (5, 3, 2, 1.5)),
    'plate-pull': ((100, 40, 10), (50, 20, 6), (100, 0, 0), (6, 4, 2.5, 1.8)),
    'plate-bend': ((100, 40, 10), (50, 20, 6), (0, 0, -10), (6, 4, 2.5, 1.8)),
}


def mesh(box, hole, size):
    gmsh.initialize()
    gmsh.option.setNumber('General.Terminal', 0)
    occ = gmsh.model.occ
    body = occ.addBox(0, 0, 0, *box)
    if hole:
        x, y, r = hole
        occ.cut([(3, body)], [(3, occ.addCylinder(x, y, 0, 0, 0, box[2], r))])
    occ.synchronize()
    gmsh.option.setNumber('Mesh.MeshSizeMax', size)
    gmsh.option.setNumber('Mesh.MeshSizeFromCurvature', 24)
    gmsh.option.setNumber('Mesh.ElementOrder', 2)
    gmsh.model.mesh.generate(3)
    tags, xyz, _ = gmsh.model.mesh.getNodes()
    xyz = xyz.reshape(-1, 3)
    order = {int(t): i for i, t in enumerate(tags)}
    tets, ends = [], []
    for kind, _, nodes in zip(*gmsh.model.mesh.getElements(3)):
        if kind == 11:
            tets = np.array([order[int(t)] for t in nodes]).reshape(-1, 10)
    for _, tag in gmsh.model.getEntities(2):
        lo_hi = gmsh.model.getBoundingBox(2, tag)
        if abs(lo_hi[0] - box[0]) < 1e-3 and abs(lo_hi[3] - box[0]) < 1e-3:
            for kind, _, nodes in zip(*gmsh.model.mesh.getElements(2, tag)):
                if kind == 9:
                    ends.append(np.array([order[int(t)] for t in nodes]).reshape(-1, 6))
    gmsh.finalize()
    return xyz, tets, np.concatenate(ends)


def solve(case, size):
    box, hole, force, _ = CASES[case]
    xyz, tets, end = mesh(box, hole, size)
    # Even traction on six-node triangles: nothing at the corners, a third of the area at each midside. The same weights average the movement.
    weight = collections.defaultdict(float)
    for tri in end:
        a, b, c = xyz[tri[:3]]
        area = np.linalg.norm(np.cross(b - a, c - a)) / 2
        for n in tri[3:]:
            weight[n] += area / 3
    total = sum(weight.values())
    fixed = np.where(np.abs(xyz[:, 0]) < 1e-9)[0]
    lines = ['*NODE, NSET=ALL'] + [f'{i + 1},{x:.12g},{y:.12g},{z:.12g}' for i, (x, y, z) in enumerate(xyz)]
    lines.append('*ELEMENT, TYPE=C3D10, ELSET=BODY')
    # Gmsh and CalculiX number the last two midsides the other way round.
    lines += [f'{i + 1},' + ','.join(str(n + 1) for n in t[[0, 1, 2, 3, 4, 5, 6, 7, 9, 8]]) for i, t in enumerate(tets)]
    lines += ['*NSET, NSET=FIX'] + [str(n + 1) for n in fixed]
    lines += ['*MATERIAL, NAME=M', '*ELASTIC', f'{E},{NU}', '*SOLID SECTION, ELSET=BODY, MATERIAL=M', '*BOUNDARY']
    if case == 'bar':
        corner = {(0, 0): 0, (10, 0): 0}
        for y, z in corner:
            corner[(y, z)] = int(np.argmin(np.linalg.norm(xyz - [0, y, z], axis=1))) + 1
        lines += ['FIX,1,1', f'{corner[(0, 0)]},2,3', f'{corner[(10, 0)]},3,3']
    else:
        lines.append('FIX,1,3')
    lines += ['*STEP', '*STATIC', '*CLOAD']
    lines += [f'{n + 1},{k + 1},{f * w / total:.15g}' for n, w in weight.items() for k, f in enumerate(force) if f]
    lines += ['*NODE PRINT, NSET=ALL', 'U', '*NODE PRINT, NSET=FIX, TOTALS=ONLY', 'RF', '*END STEP']
    with tempfile.TemporaryDirectory() as folder:
        (pathlib.Path(folder) / 'job.inp').write_text('\n'.join(lines) + '\n')
        subprocess.run(['ccx', 'job'], cwd=folder, check=True, stdout=subprocess.DEVNULL)
        text = (pathlib.Path(folder) / 'job.dat').read_text().splitlines()
    u = np.zeros_like(xyz)
    reaction = None
    section = ''
    for line in text:
        if 'displacements' in line or 'force' in line:
            section = line
            continue
        words = line.split()
        if 'displacements' in section and len(words) == 4:
            u[int(words[0]) - 1] = [float(w) for w in words[1:]]
        elif 'force' in section and len(words) == 3:
            reaction = [float(w) for w in words]
    mean = sum(w * u[n] for n, w in weight.items()) / total
    print(f'{case:11} {size:4} mm  {len(tets):7} tets {3 * len(xyz):8} dof  end moves {mean[0]:.6g}, {mean[1]:.3g}, {mean[2]:.6g} mm'
          f'  energy {np.dot(mean, force) / 2:.6g} N mm  reaction {reaction}', flush=True)


for name in sys.argv[1:] or CASES:
    for h in CASES[name][3]:
        solve(name, h)
