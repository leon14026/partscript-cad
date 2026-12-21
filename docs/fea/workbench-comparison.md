# Comparing the solver with ANSYS Workbench

A recipe for running the Phase 17 studies in Workbench Mechanical, Static Structural (`docs/PLAN.md`, Phase 17, step 4). It is optional and offline: the site never needs ANSYS. The recipe has not been run yet. The reference numbers here come from CalculiX with ten-node tetrahedra (`scripts/fea_reference.py`), so ANSYS would be a second independent opinion.

## Settings for every study

- Units: mm, kg, N, s (Mechanical then shows MPa and mJ, and 1 mJ is 1 N·mm).
- Material: new, Isotropic Elasticity only, E = 2,000 MPa, Poisson's ratio 0.3. This is a round number for checking, not a filament.
- Analysis settings: Large Deflection **off**. The browser solver is linear.
- Mesh: quadratic elements (Element Order: Quadratic). Solve at 5, 2.5 and 1.25 mm and use the finest once the result changes by less than 0.5%.
- Geometry: draw it as below, or export it from Partscript as STEP. One corner is at the origin, x is the length and z is up.

| Study | Geometry, mm | Held | Load on the face x = length |
|---|---|---|---|
| Bar | Box 100 × 10 × 10 | Displacement X = 0 on the face x = 0. At the corner (0, 0, 0) also Y = 0 and Z = 0. At the corner (0, 10, 0) also Z = 0. Leave everything else free. | Force, X = +100 N |
| Beam | Box 200 × 10 × 10 | Fixed Support on the face x = 0 | Force, Z = −1 N |
| Plate, pulled | Box 100 × 40 × 10 with a Ø12 hole through z at (50, 20) | Fixed Support on the face x = 0 | Force, X = +100 N |
| Plate, bent | The same | Fixed Support on the face x = 0 | Force, Z = −10 N |

Apply the load as a **Force** on the face, by components. It is a total force, spread over the face. Do not use Pressure for the z loads.

## What to read

1. **Force Reaction** on the support. It must be equal and opposite to the load. For the bar, add up the three displacement supports.
2. **Movement of the loaded face:** Directional Deformation (X or Z, as the load) scoped to the face x = length, and read its **Average**.
3. **Strain energy:** Strain Energy scoped to the body, and read its **Total**.
4. **Movement at points:** a Deformation Probe located by coordinate system, for the plate at (25, 20, 10), (75, 20, 10) and (100, 0, 10).

Do not compare the largest stress. At the fixed edge it grows without end as the mesh gets finer, so it says nothing about either program. Compare stress only away from the clamp and the load, such as the 1 MPa along the middle of the bar.

## Expected numbers

| Study | Loaded face, average | Strain energy, N·mm | Reaction |
|---|---|---|---|
| Bar | 0.0500 mm in X (FL/EA) | 2.50 | −100 N in X |
| Beam | −1.5975 mm in Z (PL³/3EI is 1.600) | 0.799 | +1 N in Z |
| Plate, pulled | 0.01359 mm in X | 0.680 | −100 N in X |
| Plate, bent | −0.5162 mm in Z | 2.581 | +10 N in Z |

The browser solver at the points of the plate, on 0.625 mm bricks (16 through the thickness):

| Study | (25, 20, 10) | (75, 20, 10) | (100, 0, 10) |
|---|---|---|---|
| Plate, pulled, X | 0.002858 mm | 0.010618 mm | 0.013579 mm |
| Plate, bent, Z | −0.04345 mm | −0.3227 mm | −0.5141 mm |

A difference of up to about 0.5% from these is expected, because the browser's bricks are slightly too stiff in bending (F57 in the plan). A larger one usually comes from Large Deflection left on, linear elements, or a support that differs from the table.

Write down the ANSYS version, the element count and the numbers above, and add them to the Phase 17 facts.
