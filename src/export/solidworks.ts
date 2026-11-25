import { lit, quantitiesOf, planRecipe, type Quantity, type Step } from './featurescript.ts';
import type { Recipe } from './recipe.ts';

/**
 * A SolidWorks macro for some parts (docs/PLAN.md, Phase 15). It shares the plan of Phase 14 (`planRecipe`: boxes, cylinders, cones, spheres,
 * prisms, Booleans and moves) and prints it as VBA calls to a small runtime written below, which makes each solid with the features an engineer
 * would use (a sketch and an extrude, a revolve), and combines and moves bodies with SolidWorks' own Combine and Move/Copy Body.
 *
 * Nothing here runs SolidWorks, so the runtime is written from the API's documentation and is meant to be run once on the owner's machine with
 * `scripts`-free probes first (see the plan). Every call is checked, the first failure is named with its step, and the macro ends by comparing
 * the volume and the overall size of each part with Partscript's.
 *
 * The part keeps OpenSCAD's axes: x, y and z of the design are the x, y and z of the Front plane's sketch and its normal. Nothing is turned, so
 * every number in the macro is a number of the design, in metres.
 */

export interface SolidWorksPartInput {
  /** The names of the parts that share this solid. The first names the macro's step. */
  names: string[];
  recipe: Recipe;
  /** Partscript's own volume of the part, mm³: the macro checks the part it builds against it. */
  volume?: number;
  /** Partscript's own bounding box of the part, mm. */
  bounds?: { min: [number, number, number]; max: [number, number, number] };
}

export interface SolidWorksResult {
  /** The macro, with CRLF line ends, ready to import into SolidWorks' macro editor. */
  text: string;
  refused: { names: string[]; reason: string }[];
  /** One entry for each part that is built, with the number of calls it makes. */
  parts: { names: string[]; title: string; calls: number }[];
}

/** Metres, as the API wants, printed to a nanometre. */
export function metres(mm: number) {
  const text = Number((mm / 1000).toFixed(9)).toString();
  return text === '-0' ? '0' : text;
}

function radians(value: number) {
  const text = Number(value.toFixed(9)).toString();
  return text === '-0' ? '0' : text;
}

/** The turns about X, then Y, then Z (all about the fixed axes of the design) that make the rotation in a move's matrix: R = Rz(c) Ry(b) Rx(a). */
export function fixedAxisAngles(m: number[]): { x: number; y: number; z: number } {
  const [r00, , , , r10, r11, r12, , r20, r21, r22] = m;
  const clamp = (value: number) => Math.max(-1, Math.min(1, value));
  const b = Math.asin(clamp(-r20));
  let a: number;
  let c: number;
  if (Math.abs(Math.cos(b)) > 1e-5) {
    a = Math.atan2(r21, r22);
    c = Math.atan2(r10, r00);
  } else {
    // Looking straight along an axis: only the sum of the two turns matters, so all of it goes into the turn about X.
    c = 0;
    a = Math.atan2(-r12, r11);
  }
  // OpenSCAD writes six digits, so an angle within a thousandth of a degree of a round one is that angle, and noise is not a turn.
  const snap = (angle: number) => {
    const degrees = (angle * 180) / Math.PI;
    const rounded = Math.round(degrees * 1000) / 1000;
    const value = Math.abs(degrees - rounded) < 1.5e-4 ? rounded : degrees;
    return Math.abs(value) < 1e-4 ? 0 : (value * Math.PI) / 180;
  };
  return { x: snap(a), y: snap(b), z: snap(c) };
}

/** The leaf an id names: `s3` for a query written as `qCreatedBy(id + "s3" + "ex", EntityType.BODY)`. */
function leafOf(query: string) {
  return /qCreatedBy\(id \+ "(s\d+)"/.exec(query)![1];
}

/** `s2,s3,s4,s9` as `"s2-s4,s9"`: the runtime reads a range, so a pattern of two hundred holes is one short line. */
function leafList(queries: string[]) {
  const numbers = [...new Set(queries.map((query) => Number(leafOf(query).slice(1))))].sort((a, b) => a - b);
  const pieces: string[] = [];
  for (let i = 0; i < numbers.length;) {
    let j = i;
    while (j + 1 < numbers.length && numbers[j + 1] === numbers[j] + 1) j++;
    pieces.push(j - i >= 2 ? `s${numbers[i]}-s${numbers[j]}` : numbers.slice(i, j + 1).map((n) => `s${n}`).join(','));
    i = j + 1;
  }
  return `"${pieces.join(',')}"`;
}

const m = (q: Quantity) => metres(q.value);

/** The calls of one step. A prism is several calls, one for each corner, so no line is long. */
function stepLines(step: Step): string[] {
  switch (step.op) {
    case 'box':
      return [`PsBox "${leafOf(step.query)}", ${step.corner.map(m).join(', ')}, ${step.far.map(m).join(', ')}`];
    case 'cylinder':
      return [`PsCylinder "${leafOf(step.query)}", ${m(step.x)}, ${m(step.y)}, ${m(step.z)}, ${m(step.r)}, ${m(step.h)}`];
    case 'cone':
      return [`PsCone "${leafOf(step.query)}", ${m(step.r1)}, ${m(step.r2)}, ${m(step.h)}`];
    case 'sphere':
      return [`PsSphere "${leafOf(step.query)}", ${m(step.r)}`];
    case 'prism':
      return [
        `PsPolygon "${leafOf(step.query)}", ${m(step.z)}, ${m(step.h)}`,
        ...step.ring.map(([x, y]) => `PsCorner ${m(x)}, ${m(y)}`),
        'PsPolygonEnd',
      ];
    case 'union':
      return [`PsCombine PS_ADD, ${leafList(step.of.slice(0, 1))}, ${leafList(step.of.slice(1))}`];
    case 'intersection':
      return [`PsCombine PS_COMMON, ${leafList(step.of.slice(0, 1))}, ${leafList(step.of.slice(1))}`];
    case 'difference':
      return [`PsCombine PS_CUT, ${leafList(step.base)}, ${leafList(step.cuts)}`];
    case 'move': {
      const turns = fixedAxisAngles(step.matrix);
      return [`PsMove ${leafList(step.of)}, ${radians(turns.x)}, ${radians(turns.y)}, ${radians(turns.z)}, ${step.shift.map(m).join(', ')}`];
    }
  }
}

/** The leaves a step names, apart from the one it makes. */
function touched(step: Step): string[] {
  switch (step.op) {
    case 'union': case 'intersection': return step.of;
    case 'difference': return [...step.base, ...step.cuts];
    case 'move': return step.of;
    default: return [];
  }
}

/** A box, cylinder or prism moved by `shift` (mm). */
function shifted(step: Step, shift: number[]): Step {
  const [dx, dy, dz] = shift;
  const by = (q: Quantity, d: number) => lit(q.value + d);
  switch (step.op) {
    case 'box': return { ...step, corner: [by(step.corner[0], dx), by(step.corner[1], dy), by(step.corner[2], dz)], far: [by(step.far[0], dx), by(step.far[1], dy), by(step.far[2], dz)] };
    case 'cylinder': return { ...step, x: by(step.x, dx), y: by(step.y, dy), z: by(step.z, dz) };
    case 'prism': return { ...step, ring: step.ring.map(([x, y]) => [by(x, dx), by(y, dy)]), z: by(step.z, dz) };
    default: return step;
  }
}

/**
 * A plain translation of a box, cylinder or prism that nothing has touched yet is written into the solid's own position (a sketch at that place
 * and an extrude from that height), so a hole at (5, 5) is one extrude and not an extrude and a Move/Copy Body. A turn, or a body already combined, is not folded.
 */
export function foldTranslations(steps: Step[]): Step[] {
  const out: Step[] = [];
  const made = new Map<string, number>();
  for (const step of steps) {
    if (step.op === 'move' && step.of.length === 1 && made.has(leafOf(step.of[0]))) {
      const turns = fixedAxisAngles(step.matrix);
      if (!turns.x && !turns.y && !turns.z) {
        const index = made.get(leafOf(step.of[0]))!;
        out[index] = shifted(out[index], step.shift.map((q) => q.value));
        continue;
      }
    }
    for (const query of touched(step)) made.delete(leafOf(query));
    if (step.op === 'box' || step.op === 'cylinder' || step.op === 'prism') made.set(leafOf(step.query), out.length);
    out.push(step);
  }
  return out;
}

/** A name that VBA accepts: letters, digits and underscores. */
function identifier(name: string) {
  const clean = name.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return `Part_${clean || 'part'}`;
}

/** Text for a VBA string: printable ASCII only (the macro file is read as ANSI) and doubled quotes. */
function vbaText(text: string) {
  return text.replace(/[^\x20-\x7e]/g, '?').replace(/"/g, '""');
}

const lengthMm = (value: number) => Number(value.toFixed(6)).toString();

export function solidWorksMacro(parts: SolidWorksPartInput[]): SolidWorksResult {
  const refused: SolidWorksResult['refused'] = [];
  const built: SolidWorksResult['parts'] = [];
  const blocks: string[] = [];
  const used = new Set<string>();
  for (const part of parts) {
    const plan = planRecipe(part.recipe, quantitiesOf(part.recipe));
    if ('reason' in plan) {
      refused.push({ names: part.names, reason: plan.reason });
      continue;
    }
    let sub = identifier(part.names[0]);
    for (let n = 2; used.has(sub); n++) sub = `${identifier(part.names[0])}_${n}`;
    used.add(sub);
    const title = part.names.length > 1 ? `${part.names[0]} (and ${part.names.length - 1} more)` : part.names[0];
    const calls = foldTranslations(plan.steps).flatMap(stepLines);
    const box = part.bounds ? [...part.bounds.min, ...part.bounds.max].map((value) => metres(value)).join(', ') : '0, 0, 0, 0, 0, 0';
    blocks.push([
      `Private Sub ${sub}()`,
      '    On Error GoTo Oops',
      `    PsStart "${vbaText(title)}", ${part.volume === undefined ? 0 : lengthMm(part.volume)}, ${box}`,
      ...calls.map((line) => `    ${line}`),
      '    PsFinish',
      '    Exit Sub',
      'Oops:',
      '    PsFail "VBA error " & Err.Number & ": " & Err.Description',
      '    PsFinish',
      'End Sub',
    ].join('\n'));
    built.push({ names: part.names, title, calls: calls.length });
  }
  const notes = refused.map((item) => `' Not exported: ${vbaText(item.names.join(', '))}, because it uses ${vbaText(item.reason)}.`);
  const main = [
    'Sub main()',
    '    Set swApp = Application.SldWorks',
    '    report = "SolidWorks " & swApp.RevisionNumber & vbCrLf',
    ...used.size ? [...used].map((sub) => `    ${sub}`) : [],
    '    Debug.Print report',
    '    If Len(report) > 1000 Then report = Left(report, 1000) & vbCrLf & "... (the whole report is in the Immediate window: View > Immediate Window)"',
    '    MsgBox report, vbInformation, "Partscript"',
    'End Sub',
  ].join('\n');
  const text = [
    'Attribute VB_Name = "Partscript"',
    'Option Explicit',
    '',
    "' Made by Partscript. In SolidWorks: Tools > Macro > New, give it any name, then in the editor choose File > Import File and pick this file.",
    "' Run the procedure `main` of the module Partscript (put the cursor in it and press F5). Each part is built in a new document.",
    ...notes,
    '',
    runtime,
    '',
    blocks.join('\n\n'),
    '',
    main,
    '',
  ].join('\n').replace(/\r?\n/g, '\r\n');
  return { text, refused, parts: built };
}

/**
 * The runtime. Every call to SolidWorks is checked. A body is found again by its name after each feature, because a pointer to a body goes stale
 * when the model rebuilds. `leafBody` maps the plan's leaf names (s1, s2, ...) to the name of the body each is part of now.
 */
const runtime = String.raw`Const PS_ADD As Long = 0
Const PS_CUT As Long = 1
Const PS_COMMON As Long = 2
' Which way SolidWorks turns a body for a positive angle: 1 for the right-hand rule. The checks at the end show if this is wrong.
Const PS_TURN As Double = 1

Dim swApp As Object
Dim part As Object
Dim leafBody As Object
Dim report As String
Dim problems As String
Dim stepNo As Long
Dim failed As Boolean
Dim partTitle As String
Dim wantVolume As Double
Dim wantBox(0 To 5) As Double
Dim cornerX() As Double
Dim cornerY() As Double
Dim cornerCount As Long
Dim polyLeaf As String
Dim polyZ As Double
Dim polyHeight As Double
Dim polyBefore As String

Public Sub PsFail(ByVal what As String)
    If Not failed Then problems = problems & "  step " & stepNo & ": " & what & vbCrLf
    failed = True
End Sub

Private Function SolidNames() As String
    Dim bodies As Variant, i As Long, text As String
    text = "|"
    bodies = part.GetBodies2(swSolidBody, False)
    If IsArray(bodies) Then
        For i = LBound(bodies) To UBound(bodies)
            text = text & bodies(i).Name & "|"
        Next i
    End If
    SolidNames = text
End Function

Private Function NewName(ByVal before As String, ByVal after As String) As String
    Dim items() As String, i As Long
    items = Split(after, "|")
    For i = 1 To UBound(items) - 1
        If InStr(before, "|" & items(i) & "|") = 0 Then
            NewName = items(i)
            Exit Function
        End If
    Next i
End Function

Private Function ExpandLeaves(ByVal list As String) As Variant
    Dim out() As String, tokens() As String, i As Long, n As Long, k As Long, low As Long, high As Long, dash As Long
    ReDim out(0 To 0)
    n = 0
    If list <> "" Then
        tokens = Split(list, ",")
        For i = 0 To UBound(tokens)
            dash = InStr(tokens(i), "-")
            If dash > 0 Then
                low = CLng(Mid(tokens(i), 2, dash - 2))
                high = CLng(Mid(tokens(i), dash + 2))
            Else
                low = CLng(Mid(tokens(i), 2))
                high = low
            End If
            For k = low To high
                ReDim Preserve out(0 To n)
                out(n) = "s" & k
                n = n + 1
            Next k
        Next i
    End If
    If n = 0 Then
        ExpandLeaves = Array()
    Else
        ExpandLeaves = out
    End If
End Function

Private Function BodyOf(ByVal leaf As String) As String
    If leafBody.Exists(leaf) Then
        BodyOf = leafBody(leaf)
    Else
        PsFail "there is no body for " & leaf
    End If
End Function

Private Function SelectFront() As Boolean
    Dim ok As Boolean, f As Object
    part.ClearSelection2 True
    ok = part.Extension.SelectByID2("Front Plane", "PLANE", 0, 0, 0, False, 0, Nothing, 0)
    If Not ok Then
        ' Another language, or a template with other names: the first reference plane of a part template is the Front plane.
        Set f = part.FirstFeature
        Do While Not f Is Nothing
            If f.GetTypeName2 = "RefPlane" Then
                ok = f.Select2(False, 0)
                Exit Do
            End If
            Set f = f.GetNextFeature
        Loop
    End If
    SelectFront = ok
End Function

Private Function OpenSketch() As Boolean
    If failed Then Exit Function
    If Not SelectFront() Then
        PsFail "the Front plane could not be selected"
        Exit Function
    End If
    part.SketchManager.InsertSketch True
    OpenSketch = True
End Function

Private Sub SelectLastSketch()
    Dim f As Object
    part.SketchManager.InsertSketch True
    part.ClearSelection2 True
    Set f = part.FeatureByPositionReverse(0)
    If f Is Nothing Then
        PsFail "the sketch could not be found again"
    Else
        f.Select2 False, 0
    End If
End Sub

Private Sub Claim(ByVal leaf As String, ByVal before As String)
    Dim bodyName As String
    bodyName = NewName(before, SolidNames())
    If bodyName = "" Then
        PsFail "no new body appeared for " & leaf
    Else
        leafBody(leaf) = bodyName
    End If
End Sub

Private Sub Extrude(ByVal leaf As String, ByVal z0 As Double, ByVal depth As Double, ByVal before As String)
    Dim f As Object, start As Long, offset As Double, flip As Boolean
    SelectLastSketch
    If failed Then Exit Sub
    start = swStartSketchPlane
    offset = z0
    If z0 <> 0 Then
        start = swStartOffset
        If z0 < 0 Then
            flip = True
            offset = -z0
        End If
    End If
    Set f = part.FeatureManager.FeatureExtrusion3(True, False, False, swEndCondBlind, 0, depth, 0, False, False, False, False, 0, 0, False, False, False, False, False, True, True, start, offset, flip)
    If f Is Nothing Then
        PsFail "FeatureExtrusion3 gave no feature for " & leaf
        Exit Sub
    End If
    Claim leaf, before
End Sub

Public Sub PsBox(ByVal leaf As String, ByVal x0 As Double, ByVal y0 As Double, ByVal z0 As Double, ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double)
    Dim before As String
    If failed Then Exit Sub
    stepNo = stepNo + 1
    before = SolidNames()
    If Not OpenSketch() Then Exit Sub
    part.SketchManager.CreateCornerRectangle x0, y0, 0, x1, y1, 0
    Extrude leaf, z0, z1 - z0, before
End Sub

Public Sub PsCylinder(ByVal leaf As String, ByVal x As Double, ByVal y As Double, ByVal z0 As Double, ByVal r As Double, ByVal h As Double)
    Dim before As String
    If failed Then Exit Sub
    stepNo = stepNo + 1
    before = SolidNames()
    If Not OpenSketch() Then Exit Sub
    part.SketchManager.CreateCircleByRadius x, y, 0, r
    Extrude leaf, z0, h, before
End Sub

Public Sub PsPolygon(ByVal leaf As String, ByVal z0 As Double, ByVal h As Double)
    If failed Then Exit Sub
    stepNo = stepNo + 1
    polyLeaf = leaf
    polyZ = z0
    polyHeight = h
    polyBefore = SolidNames()
    cornerCount = 0
    ReDim cornerX(0 To 0)
    ReDim cornerY(0 To 0)
End Sub

Public Sub PsCorner(ByVal x As Double, ByVal y As Double)
    If failed Then Exit Sub
    ReDim Preserve cornerX(0 To cornerCount)
    ReDim Preserve cornerY(0 To cornerCount)
    cornerX(cornerCount) = x
    cornerY(cornerCount) = y
    cornerCount = cornerCount + 1
End Sub

Public Sub PsPolygonEnd()
    Dim i As Long, j As Long
    If failed Then Exit Sub
    If Not OpenSketch() Then Exit Sub
    For i = 0 To cornerCount - 1
        j = (i + 1) Mod cornerCount
        part.SketchManager.CreateLine cornerX(i), cornerY(i), 0, cornerX(j), cornerY(j), 0
    Next i
    Extrude polyLeaf, polyZ, polyHeight, polyBefore
End Sub

' A solid of revolution about the sketch's Y axis, from the profile (0, 0), (r1, 0), (r2, h), (0, h). A radius of 0 leaves its corner out.
Private Sub Revolve(ByVal leaf As String, ByVal before As String, ByVal sphere As Boolean, ByVal r1 As Double, ByVal r2 As Double, ByVal h As Double)
    Dim f As Object, px(0 To 3) As Double, py(0 To 3) As Double, n As Long, i As Long, j As Long, top As Double
    If Not OpenSketch() Then Exit Sub
    If sphere Then
        top = r1
        part.SketchManager.CreateArc 0, 0, 0, 0, r1, 0, 0, -r1, 0, -1
        part.SketchManager.CreateLine 0, -r1, 0, 0, r1, 0
    Else
        top = h
        n = 0
        px(n) = 0: py(n) = 0: n = n + 1
        If r1 > 0 Then px(n) = r1: py(n) = 0: n = n + 1
        If r2 > 0 Then px(n) = r2: py(n) = h: n = n + 1
        px(n) = 0: py(n) = h: n = n + 1
        For i = 0 To n - 1
            j = (i + 1) Mod n
            part.SketchManager.CreateLine px(i), py(i), 0, px(j), py(j), 0
        Next i
    End If
    If sphere Then
        part.SketchManager.CreateCenterLine 0, -top, 0, 0, top, 0
    Else
        part.SketchManager.CreateCenterLine 0, 0, 0, 0, top, 0
    End If
    SelectLastSketch
    If failed Then Exit Sub
    Set f = part.FeatureManager.FeatureRevolve2(True, True, False, False, False, False, swEndCondBlind, 0, 6.28318530717959, 0, False, False, 0.01, 0.01, 0, 0, 0, False, True, True)
    If f Is Nothing Then
        PsFail "FeatureRevolve2 gave no feature for " & leaf
        Exit Sub
    End If
    Claim leaf, before
End Sub

Public Sub PsSphere(ByVal leaf As String, ByVal r As Double)
    Dim before As String
    If failed Then Exit Sub
    stepNo = stepNo + 1
    before = SolidNames()
    Revolve leaf, before, True, r, 0, 0
End Sub

' A cone about the Z axis from z = 0 to h. It is revolved about Y, in the Front plane, then turned a quarter turn about X so that Y becomes Z.
Public Sub PsCone(ByVal leaf As String, ByVal r1 As Double, ByVal r2 As Double, ByVal h As Double)
    Dim before As String
    If failed Then Exit Sub
    stepNo = stepNo + 1
    before = SolidNames()
    Revolve leaf, before, False, r1, r2, h
    If failed Then Exit Sub
    MoveBodies Array(leaf), 0, 0, 0, PS_TURN * 1.5707963267949, 0, 0
End Sub

Private Sub MoveBodies(ByVal leaves As Variant, ByVal tx As Double, ByVal ty As Double, ByVal tz As Double, ByVal rx As Double, ByVal ry As Double, ByVal rz As Double)
    Dim i As Long, ok As Boolean, f As Object, seen As String, bodyName As String, before As String, fresh As String
    part.ClearSelection2 True
    For i = LBound(leaves) To UBound(leaves)
        bodyName = BodyOf(CStr(leaves(i)))
        If failed Then Exit Sub
        If InStr(seen, "|" & bodyName & "|") = 0 Then
            seen = seen & "|" & bodyName & "|"
            ok = part.Extension.SelectByID2(bodyName, "SOLIDBODY", 0, 0, 0, True, 0, Nothing, 0)
            If Not ok Then
                PsFail "the body " & bodyName & " could not be selected"
                Exit Sub
            End If
        End If
    Next i
    before = SolidNames()
    Set f = part.FeatureManager.InsertMoveCopyBody2(tx, ty, tz, 0, 0, 0, rx, ry, rz, False, 1)
    If f Is Nothing Then
        PsFail "InsertMoveCopyBody2 gave no feature"
        Exit Sub
    End If
    fresh = NewName(before, SolidNames())
    If fresh <> "" Then
        For i = LBound(leaves) To UBound(leaves)
            leafBody(CStr(leaves(i))) = fresh
        Next i
    End If
End Sub

' A move: a turn about X, then Y, then Z (about the origin), then a shift. Each is a feature of its own, so the order is the one written.
Public Sub PsMove(ByVal list As String, ByVal ax As Double, ByVal ay As Double, ByVal az As Double, ByVal tx As Double, ByVal ty As Double, ByVal tz As Double)
    Dim group As Variant
    If failed Then Exit Sub
    stepNo = stepNo + 1
    group = ExpandLeaves(list)
    If ax <> 0 Then MoveBodies group, 0, 0, 0, PS_TURN * ax, 0, 0
    If ay <> 0 Then MoveBodies group, 0, 0, 0, 0, PS_TURN * ay, 0
    If az <> 0 Then MoveBodies group, 0, 0, 0, 0, 0, PS_TURN * az
    If tx <> 0 Or ty <> 0 Or tz <> 0 Then MoveBodies group, tx, ty, tz, 0, 0, 0
End Sub

Private Function BodyByName(ByVal bodyName As String) As Object
    Dim bodies As Variant, i As Long
    bodies = part.GetBodies2(swSolidBody, False)
    If IsArray(bodies) Then
        For i = LBound(bodies) To UBound(bodies)
            If bodies(i).Name = bodyName Then
                Set BodyByName = bodies(i)
                Exit Function
            End If
        Next i
    End If
End Function

' Add, cut or intersect. The first group is the main body and keeps its name; every other body of the groups is used up.
Public Sub PsCombine(ByVal op As Long, ByVal mainList As String, ByVal toolList As String)
    Dim mainLeaves As Variant, toolLeaves As Variant, mainName As String, bodyName As String, seen As String, before As String, fresh As String
    Dim tools() As Object, count As Long, i As Long, ok As Boolean, f As Object, operation As Long
    If failed Then Exit Sub
    stepNo = stepNo + 1
    mainLeaves = ExpandLeaves(mainList)
    toolLeaves = ExpandLeaves(toolList)
    mainName = BodyOf(CStr(mainLeaves(LBound(mainLeaves))))
    If failed Then Exit Sub
    seen = "|" & mainName & "|"
    For i = LBound(toolLeaves) To UBound(toolLeaves)
        bodyName = BodyOf(CStr(toolLeaves(i)))
        If failed Then Exit Sub
        If InStr(seen, "|" & bodyName & "|") = 0 Then
            seen = seen & bodyName & "|"
            ReDim Preserve tools(0 To count)
            Set tools(count) = BodyByName(bodyName)
            count = count + 1
        End If
    Next i
    If count = 0 Then Exit Sub
    Select Case op
        Case PS_ADD: operation = SWBODYADD
        Case PS_CUT: operation = SWBODYCUT
        Case Else: operation = SWBODYINTERSECT
    End Select
    before = SolidNames()
    ' The way the macro recorder writes it: the main body with mark 2, the others with mark 1.
    part.ClearSelection2 True
    ok = part.Extension.SelectByID2(mainName, "SOLIDBODY", 0, 0, 0, False, 2, Nothing, 0)
    For i = 0 To count - 1
        ok = ok And part.Extension.SelectByID2(tools(i).Name, "SOLIDBODY", 0, 0, 0, True, 1, Nothing, 0)
    Next i
    If ok Then Set f = part.FeatureManager.InsertCombineFeature(operation, Nothing, Nothing)
    If f Is Nothing Then
        ' The same with the bodies handed over as objects.
        part.ClearSelection2 True
        Set f = part.FeatureManager.InsertCombineFeature(operation, BodyByName(mainName), tools)
    End If
    If f Is Nothing Then
        PsFail "InsertCombineFeature gave no feature"
        Exit Sub
    End If
    fresh = NewName(before, SolidNames())
    If fresh = "" Then fresh = mainName
    For i = LBound(mainLeaves) To UBound(mainLeaves)
        leafBody(CStr(mainLeaves(i))) = fresh
    Next i
    For i = LBound(toolLeaves) To UBound(toolLeaves)
        leafBody(CStr(toolLeaves(i))) = fresh
    Next i
End Sub

Public Sub PsStart(ByVal title As String, ByVal volume As Double, ByVal x0 As Double, ByVal y0 As Double, ByVal z0 As Double, ByVal x1 As Double, ByVal y1 As Double, ByVal z1 As Double)
    partTitle = title
    wantVolume = volume
    wantBox(0) = x0: wantBox(1) = y0: wantBox(2) = z0: wantBox(3) = x1: wantBox(4) = y1: wantBox(5) = z1
    stepNo = 0
    failed = False
    problems = ""
    Set leafBody = CreateObject("Scripting.Dictionary")
    Set part = swApp.NewDocument(swApp.GetUserPreferenceStringValue(swDefaultTemplatePart), 0, 0, 0)
    If part Is Nothing Then PsFail "no part document could be made: choose a part template under Tools > Options > Default Templates"
End Sub

Public Sub PsFinish()
    Dim bodies As Variant, count As Long, volume As Double, box As Variant, i As Long, line As String, props As Object
    If Not failed Then
        bodies = part.GetBodies2(swSolidBody, False)
        If IsArray(bodies) Then count = UBound(bodies) - LBound(bodies) + 1
        If count <> 1 Then PsFail count & " solid bodies are left; there should be 1"
    End If
    If Not failed Then
        Set props = part.Extension.CreateMassProperty
        volume = props.Volume * 1000000000#
        line = "volume " & Format(volume, "0.000") & " mm3"
        If wantVolume > 0 Then
            line = line & " (Partscript " & Format(wantVolume, "0.000") & ")"
            If Abs(volume - wantVolume) > 0.0001 * wantVolume Then PsFail "the volume is " & Format(volume, "0.000") & " mm3 and Partscript's is " & Format(wantVolume, "0.000")
        End If
        box = part.GetPartBox(True)
        If IsArray(box) And (wantBox(3) > wantBox(0) Or wantBox(4) > wantBox(1) Or wantBox(5) > wantBox(2)) Then
            For i = 0 To 5
                ' Partscript's box comes from the preview mesh, which lies a little inside round surfaces.
                If Abs(box(i) - wantBox(i)) > 0.0002 + 0.002 * Abs(wantBox(i)) Then
                    PsFail "the part is not where Partscript puts it: its box edge " & i & " is " & Format(box(i) * 1000, "0.000") & " mm and Partscript's is " & Format(wantBox(i) * 1000, "0.000") & " (edges are x, y, z min then x, y, z max)"
                    Exit For
                End If
            Next i
        End If
    End If
    If failed Then
        report = report & partTitle & ": NOT RIGHT" & vbCrLf & problems
    Else
        report = report & partTitle & ": " & line & vbCrLf
        On Error Resume Next
        part.ShowNamedView2 "*Isometric", 7
        part.ViewZoomtofit2
        On Error GoTo 0
    End If
End Sub`;
