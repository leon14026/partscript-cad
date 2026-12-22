"""Open the built site in a headless browser and exercise every example.

Usage:  npm run build && python3 scripts/smoke.py [--software] [--chrome /path/to/chrome]

--software hides WebGL so the CPU-drawn preview is used.
Needs Python Playwright (pip install playwright) and a Chrome or Chromium binary.
Writes screenshots to .test-output/ and exits 1 on a failed build or a console error.
It also opens the page as a phone (390 x 844 with touch) and checks the narrow layout.
"""
import argparse
import contextlib
import functools
import http.server
import math
import pathlib
import re
import shutil
import struct
import sys
import threading
import zipfile

from playwright.sync_api import sync_playwright

root = pathlib.Path(__file__).resolve().parent.parent
shots = root / '.test-output'
shots.mkdir(exist_ok=True)

parser = argparse.ArgumentParser()
parser.add_argument('--software', action='store_true')
parser.add_argument('--chrome', default=shutil.which('google-chrome') or shutil.which('chromium') or shutil.which('chromium-browser'))
args = parser.parse_args()
# The files a run makes for itself. Each renderer has its own folder, so the two can run at the same time.
scratch = shots / ('smoke-software' if args.software else 'smoke')
scratch.mkdir(exist_ok=True)
if not (root / 'dist' / 'index.html').exists():
    sys.exit('dist/ is missing. Run npm run build first.')

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a, **k):
        pass


handler = functools.partial(Quiet, directory=str(root / 'dist'))
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f'http://127.0.0.1:{server.server_address[1]}/index.html'

problems = []
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=args.chrome, args=['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'])
    context = browser.new_context(viewport={'width': 1366, 'height': 768})
    if args.software:
        context.add_init_script("const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };")
    page = context.new_page()
    # Requests made by the geometry worker show up on the context, not the page.
    library_fetches = []
    context.on('response', lambda r: library_fetches.append((r.status, r.url)) if 'BOSL2.zip' in r.url else None)
    page.on('console', lambda m: problems.append(f'console: {m.text[:300]}') if m.type == 'error' else None)
    page.on('pageerror', lambda e: problems.append(f'page error: {str(e)[:300]}'))
    page.goto(url)
    page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)

    # The page has two file inputs: Open (a project, or files to open) and the one behind the file button beside the + (add, never replace).
    OPEN_INPUT = 'input[aria-label^="Choose SCAD files"]'
    ADD_INPUT = 'input[aria-label^="Choose SCAD, STEP or STL files to add"]'

    @contextlib.contextmanager
    def answering(text=None):
        # Answer the dialogs the page opens while the block runs, then stop. (A once-handler stays registered when no dialog
        # appears, and answers a later one for the wrong check.) Yields the messages seen.
        seen = []

        def handler(dialog):
            seen.append(dialog.message)
            dialog.accept(text) if text is not None else dialog.accept()

        page.on('dialog', handler)
        try:
            yield seen
        finally:
            page.remove_listener('dialog', handler)

    def canvas_picture():
        page.wait_for_timeout(300)   # a frame is drawn on the next animation frame
        return page.locator('.canvas-host canvas').screenshot()

    def still_picture():
        # On a busy machine a build can be reported before its last frame is drawn, so wait until two pictures in a row are the same.
        before = canvas_picture()
        for _ in range(10):
            after = canvas_picture()
            if after == before:
                break
            before = after
        return before

    def check_hiding(name):
        # Parts menu: a hidden part leaves the picture, stays hidden through a rebuild, and Show all brings it back.
        whole = still_picture()
        page.click('summary[aria-label="Show or hide parts"]')
        boxes = page.locator('.parts-popover input[type=checkbox]')
        if boxes.count() < 2 or not all(box.is_checked() for box in boxes.all()):
            problems.append(f'{name}: the Parts menu should list every part, all shown')
            return
        boxes.nth(1).uncheck()
        page.keyboard.press('Escape')
        if page.locator('.parts-hidden').count() != 1 or '1 hidden' not in page.locator('.parts-hidden').inner_text():
            problems.append(f'{name}: the Parts menu did not say that one part is hidden')
        if canvas_picture() == whole:
            problems.append(f'{name}: hiding a part did not change the picture')
        page.click('.cm-content')
        page.keyboard.press('Control+Enter')
        page.wait_for_timeout(200)
        page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
        if page.locator('.parts-hidden').count() != 1:
            problems.append(f'{name}: a rebuild should keep the part hidden')
        page.click('summary[aria-label="Show or hide parts"]')
        page.click('.parts-popover header button')
        # The way a person does it, after the button has gone off.
        page.wait_for_timeout(100)
        page.keyboard.press('Escape')
        if page.locator('.parts-menu[open]').count():
            problems.append(f'{name}: Escape should close the Parts menu after Show all')
        after = still_picture()
        if page.locator('.parts-hidden').count() != 0 or after != whole:
            (shots / 'smoke-hiding-before.png').write_bytes(whole)
            (shots / 'smoke-hiding-after.png').write_bytes(after)
            problems.append(f'{name}: Show all did not bring back the original picture')

    def card_values():
        # The Measure card as {label: value text}. A label that two items share keeps the last one.
        values = {}
        for row in page.locator('.measure-card .reading').all():
            values[row.locator('dt').inner_text()] = row.locator('dd span').inner_text()
        return values

    def measure_button():
        return page.locator('.preview-tools button', has_text='Measure')

    def check_measure_plate(name):
        # Top view, so the plate's pixels follow from the camera's fit: the model's centre is the canvas centre.
        page.click('button[title="Top view"]')
        measure_button().click()
        page.wait_for_timeout(300)
        box = page.locator('.canvas-host canvas').bounding_box()
        width, height = box['width'], box['height']
        radius = math.hypot(80, 40, 6) / 2
        k = height / (2 * radius * 1.19 / min(width / height, 1))
        def at(x, y):
            return box['x'] + width / 2 + (x - 40) * k, box['y'] + height / 2 - (y - 20) * k
        plain = canvas_picture()
        # The rim of the hole at (8, 8) is a circle of diameter 5. (Not at (10.5, 8): the circle starts there, and that is a corner.)
        page.mouse.move(*at(8, 10.5))
        page.wait_for_timeout(400)
        hovered = canvas_picture()
        page.mouse.click(*at(8, 10.5))
        page.wait_for_timeout(1200)
        values = card_values()
        if values.get('Diameter') != '5':
            problems.append(f'{name}: a hole rim should read diameter 5, the card says {values}')
        if canvas_picture() == hovered or hovered == plain:
            problems.append(f'{name}: hovering and picking should change the picture')
        # A second rim, 64 mm along x: the centres are 64 apart.
        page.mouse.click(*at(72, 10.5))
        page.wait_for_timeout(1200)
        values = card_values()
        if values.get('Centre-to-centre distance') != '64':
            problems.append(f'{name}: two hole rims should read 64 centre to centre, the card says {values}')
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}measure-edges.png"))
        # Esc clears the picks, a click on the top face reads its area, and a second Esc leaves the tool.
        page.keyboard.press('Escape')
        page.wait_for_timeout(300)
        if page.locator('.measure-card .reading').count():
            problems.append(f'{name}: Esc should clear the picks')
        page.mouse.click(*at(40, 20))
        page.wait_for_timeout(1200)
        values = card_values()
        if values.get('Area') != '3121.46':
            problems.append(f'{name}: the top face should read 3121.46 mm², the card says {values}')
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}measure-face.png"))
        page.keyboard.press('Escape')
        page.keyboard.press('Escape')
        page.wait_for_timeout(300)
        if measure_button().get_attribute('aria-pressed') != 'false' or page.locator('.measure-card').count():
            problems.append(f'{name}: a second Esc should leave the Measure tool')
        page.click('button[title="Isometric view"]')

    def check_measure_assembly(name):
        # A pick in the middle of the picture, then the joints may not be played while it is shown.
        measure_button().click()
        page.wait_for_timeout(300)
        box = page.locator('.canvas-host canvas').bounding_box()
        # The middle of the picture can be empty space between parts, so try a grid of points until one picks a part.
        for fy in (0.5, 0.6, 0.4, 0.7, 0.3):
            for fx in (0.5, 0.4, 0.6, 0.3, 0.7):
                page.mouse.click(box['x'] + box['width'] * fx, box['y'] + box['height'] * fy)
                page.wait_for_timeout(250)
                if page.locator('.measure-card .measure-item').count():
                    break
            else:
                continue
            break
        page.wait_for_timeout(900)
        if not page.locator('.measure-card .measure-item').count():
            problems.append(f'{name}: a click at the middle of the picture should pick something: {page.inner_text(".measure-card")!r}')
        elif page.locator('.joint-play:not([disabled])').count():
            problems.append(f'{name}: joints should not play while a measurement is shown')
        page.keyboard.press('Escape')
        page.keyboard.press('Escape')
        page.wait_for_timeout(300)
        # Esc must also leave the tool while a joint slider has the keyboard focus (it used to be ignored there).
        if page.locator('input[type=range]').count():
            measure_button().click()
            page.wait_for_timeout(300)
            page.locator('input[type=range]').first.focus()
            page.keyboard.press('Escape')
            page.wait_for_timeout(300)
            if measure_button().get_attribute('aria-pressed') != 'false':
                problems.append(f'{name}: Esc should leave the Measure tool while a joint slider has focus')

    def block_stl(a=10, b=20, c=30):
        # A closed box as a binary STL, written here so that nothing but the script is needed.
        faces = [
            [(0, 0, 0), (0, 0, c), (0, b, c), (0, b, 0)], [(a, 0, 0), (a, b, 0), (a, b, c), (a, 0, c)],
            [(0, 0, 0), (a, 0, 0), (a, 0, c), (0, 0, c)], [(0, b, 0), (0, b, c), (a, b, c), (a, b, 0)],
            [(0, 0, 0), (0, b, 0), (a, b, 0), (a, 0, 0)], [(0, 0, c), (a, 0, c), (a, b, c), (0, b, c)],
        ]
        data = b'smoke block'.ljust(80, b'\0') + struct.pack('<I', 12)
        for q in faces:
            for tri in ((q[0], q[1], q[2]), (q[0], q[2], q[3])):
                data += struct.pack('<3f', 0, 0, 0) + b''.join(struct.pack('<3f', *v) for v in tri) + b'\0\0'
        return data

    def wait_built():
        page.wait_for_timeout(200)
        page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
        return page.inner_text('.output-message').replace('\n', ' ')

    def check_play_together(name):
        # Two joints play at once. Moving one by hand stops that joint and leaves the other playing.
        plays = page.locator('.joint-play:not([disabled])')
        values = page.locator('.joint-value input')
        if plays.count() < 2:
            problems.append(f'{name}: expected at least two joints with a play button, saw {plays.count()}')
            return
        before = [values.nth(i).input_value() for i in range(2)]
        plays.nth(0).click()
        plays.nth(1).click()
        page.wait_for_timeout(600)
        during = [values.nth(i).input_value() for i in range(2)]
        pressed = page.locator('.joint-play[aria-pressed=true]').count()
        if pressed != 2 or during[0] == before[0] or during[1] == before[1]:
            problems.append(f'{name}: two joints should play at once and both should move: {before} -> {during}, {pressed} playing')
        values.nth(0).fill('7')
        page.wait_for_timeout(200)
        typed = values.nth(0).input_value()
        page.wait_for_timeout(300)
        if plays.nth(0).get_attribute('aria-pressed') != 'false' or plays.nth(1).get_attribute('aria-pressed') != 'true' or values.nth(0).input_value() != typed:
            problems.append(f'{name}: typing a value should stop that joint only and hold the value: {typed} -> {values.nth(0).input_value()}')
        plays.nth(1).click()
        page.wait_for_timeout(100)
        if page.locator('.joint-play[aria-pressed=true]').count():
            problems.append(f'{name}: a second tap on Play should stop the joint')

    def check_import(example_index):
        # Export the swivel arm as STEP, open that file and an STL back into the project as imported files, use them as parts,
        # reload the page, and save the project as a zip.
        name = 'import'
        page.click('summary[aria-label="Examples"]')
        with answering():
            page.locator('.examples-popover button').nth(example_index).click()
        wait_built()
        with page.expect_download() as download:
            page.click('.button-step')
        step_path = scratch / 'arm_export.step'
        download.value.save_as(str(step_path))
        stl_path = scratch / 'block.stl'
        stl_path.write_bytes(block_stl())
        page.set_input_files(OPEN_INPUT, [str(step_path), str(stl_path)])
        page.wait_for_selector('.asset-panel', timeout=10000)
        tabs = page.locator('.file-tab-name').all_inner_texts()
        if 'arm_export.step' not in tabs or 'block.stl' not in tabs:
            problems.append(f'{name}: the imported files should be tabs: {tabs}')
        page.click('.asset-actions button:has-text("Show on its own")')
        notice = wait_built()
        if page.locator('.output-message.error').count() or 'Built one solid' not in notice:
            problems.append(f'{name}: showing the STEP on its own: {notice}')
        facts = page.inner_text('.asset-facts').replace('\n', ' ')
        if 'Bodies 4' not in facts and 'BODIES 4' not in facts.upper():
            problems.append(f'{name}: the panel should say the STEP holds 4 bodies: {facts}')
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}import-step.png"))
        # Measure a part of the imported STEP.
        measure_button().click()
        page.wait_for_timeout(300)
        box = page.locator('.canvas-host canvas').bounding_box()
        for fy in (0.5, 0.6, 0.4, 0.7, 0.3):
            for fx in (0.5, 0.4, 0.6, 0.3, 0.7):
                page.mouse.click(box['x'] + box['width'] * fx, box['y'] + box['height'] * fy)
                page.wait_for_timeout(250)
                if page.locator('.measure-card .measure-item').count():
                    break
            else:
                continue
            break
        page.wait_for_timeout(900)
        if not page.locator('.measure-card .measure-item').count():
            problems.append(f'{name}: a click on the imported STEP should pick something')
        page.keyboard.press('Escape')
        page.keyboard.press('Escape')

        # An exported assembly lists its parts in the tab. One of them can be shown alone, and its part line is one click away.
        rows = page.locator('.asset-parts li')
        if rows.count() != 4:
            problems.append(f'{name}: the tab of an exported assembly should list its 4 parts: {rows.count()}')
        else:
            first = rows.nth(0).locator('.asset-part-text strong').inner_text()
            rows.nth(1).locator('button').first.click()
            notice = wait_built()
            panel = page.inner_text('.asset-panel').replace('\n', ' ')
            if page.locator('.output-message.error').count() or 'used parts of this file' not in panel:
                problems.append(f'{name}: showing one component alone: {notice} / {panel[:200]}')
            if page.locator('.asset-parts li').count() != 4:
                problems.append(f'{name}: the list should stay after showing one component alone')
            rows.nth(0).locator('button').nth(1).click()
            page.wait_for_timeout(300)
            if first == rows.nth(1).locator('.asset-part-text strong').inner_text():
                problems.append(f'{name}: the first two rows of the list have the same name: {first}')
            page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}import-components.png"))
            print(f'import: component alone: {notice}')
            page.click('.asset-actions button:has-text("Show on its own")')
            wait_built()

        # Both files as parts of the assembly, joined by a hinge. The second run reuses both solids.
        page.locator('.file-tab-name', has_text='swivel_arm.scad').click()
        page.click('.cm-content')
        page.keyboard.press('Control+A')
        page.keyboard.type('part("motor", "arm_export.step"); part("block", "block.stl"); joint("j", type = "hinge", parent = "motor", child = "block", at = [0, 0, 0], axis = [0, 0, 1], limits = [0, 90]);', delay=3)
        page.keyboard.press('Control+Enter')
        notice = wait_built()
        if 'Built 2 parts and 1 joint' not in notice or 'block.stl uses an imported STL mesh' not in notice or page.locator('.output-message.error').count():
            problems.append(f'{name}: imported parts in an assembly: {notice}')
        page.keyboard.press('Control+Enter')
        notice = wait_built()
        if '0 solids rebuilt' not in notice:
            problems.append(f'{name}: the second run should reuse both imported solids: {notice}')
        page.wait_for_timeout(300)
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}import-assembly.png"))
        print(f'import: {notice}')

        # Autosave keeps the imported files across a reload.
        page.wait_for_selector('.autosave-status:has-text("Draft saved")', timeout=10000)
        page.reload()
        notice = wait_built()
        tabs = page.locator('.file-tab-name').all_inner_texts()
        if 'arm_export.step' not in tabs or 'block.stl' not in tabs or 'Built 2 parts' not in notice:
            problems.append(f'{name}: after a reload the imported files should still be in the project and build: {tabs} {notice}')

        # Save project: a zip that holds the files byte for byte.
        with page.expect_download() as download:
            page.click('button[aria-label="Save project"]')
        zip_path = scratch / 'project.zip'
        download.value.save_as(str(zip_path))
        with zipfile.ZipFile(zip_path) as archive:
            inside = archive.namelist()
            same = archive.read('block.stl') == stl_path.read_bytes() and archive.read('arm_export.step') == step_path.read_bytes()
        if 'partscript.json' not in inside or not same:
            problems.append(f'{name}: the project zip should hold the imported files unchanged: {inside}')

    def check_round_notes():
        # A cylinder with $fn is a polygon in STEP. 16 sides or more is an error that names the line, fewer is a log line.
        name = 'round notes'
        def build(source):
            page.click('.cm-content')
            page.keyboard.press('Control+A')
            page.keyboard.type(source, delay=3)
            page.keyboard.press('Control+Enter')
            return wait_built()
        notice = build('$fn = 48; difference() { cube([30, 30, 5]); translate([10, 10, -1]) cylinder(h = 7, d = 4); }')
        if not page.locator('.output-message.error').count() or '48-sided polygon in STEP' not in notice or 'set on line 1' not in notice or 'Delete $fn' not in notice:
            problems.append(f'{name}: a 48-sided hole should be an error that names line 1 and says to delete $fn: {notice!r}')
        if 'Built one solid' not in notice:
            problems.append(f'{name}: the part should still build: {notice!r}')
        notice = build('cylinder(h = 5, d = 12, $fn = 6);')
        logged = page.locator('.echo-message').all_inner_texts()
        if page.locator('.output-message.error').count() or not any('6-sided polygon in STEP' in line for line in logged):
            problems.append(f'{name}: a hexagon should be logged, not an error: {notice!r} {logged}')
        notice = build('cylinder(h = 5, d = 12);')
        if page.locator('.output-message.error').count() or page.locator('.echo-message').count():
            problems.append(f'{name}: a true cylinder should say nothing about $fn: {notice!r}')
        print(f'{name}: ok')

    def check_drawing():
        # The Drawing dialog: a part with a counterbored hole gets a sheet with its callouts and a section, the three downloads are what
        # they should be, an assembly gets its own sheet and a zip, and the title block fields come back after a reload.
        name = 'drawing'
        suffix = 'software-' if args.software else ''

        def build(source):
            page.click('.cm-content')
            page.keyboard.press('Control+A')
            page.keyboard.type(source, delay=3)
            page.keyboard.press('Control+Enter')
            return wait_built()

        def sheet_text():
            page.wait_for_selector('dialog.drawing-dialog[open] img.sheet-image', timeout=60000)
            page.wait_for_timeout(300)
            return page.evaluate("() => fetch(document.querySelector('img.sheet-image').src).then((r) => r.text())")

        def download(label, file):
            with page.expect_download() as taken:
                page.click(f'dialog.drawing-dialog button:has-text("{label}")')
            path = scratch / file
            taken.value.save_as(str(path))
            return taken.value.suggested_filename, path.read_bytes()

        notice = build('part("stepped") { difference() { cube([40, 30, 20]); translate([20, 15, -1]) cylinder(d = 6, h = 22); translate([20, 15, 12]) cylinder(d = 11, h = 9); } }')
        if 'Built' not in notice or page.locator('.output-message.error').count():
            problems.append(f'{name}: the part should build: {notice!r}')
            return
        page.click('.app-actions > button.button-drawing')
        svg = sheet_text()
        for wanted in ['Ø6 THRU', 'CBORE Ø11 DEEP 8', 'SECTION A-A', 'stepped', 'THIRD ANGLE', 'TOLERANCES NOT SPECIFIED']:
            if wanted not in svg:
                problems.append(f'{name}: the sheet should say {wanted!r}')
        page.screenshot(path=str(shots / f'smoke-{suffix}drawing.png'))
        file_name, pdf = download('PDF', 'drawing.pdf')
        if file_name != 'stepped.pdf' or not pdf.startswith(b'%PDF-1.4') or b'%%EOF' not in pdf[-16:]:
            problems.append(f'{name}: the PDF should be stepped.pdf and a PDF 1.4 file: {file_name} {pdf[:12]!r}')
        file_name, dxf = download('DXF', 'drawing.dxf')
        text = dxf.decode('latin-1')
        if file_name != 'stepped.dxf' or 'CIRCLE' not in text or '%%c6 THRU' not in text or 'HIDDEN' not in text:
            problems.append(f'{name}: the DXF should have the hole as a CIRCLE and %%c6 THRU: {file_name}')
        file_name, shown = download('SVG', 'drawing.svg')
        if file_name != 'stepped.svg' or shown.decode('utf-8') != svg:
            problems.append(f'{name}: the SVG downloaded should be the sheet shown: {file_name}')
        # A4 is a different sheet: 297 by 210.
        page.select_option('dialog.drawing-dialog .drawing-form select >> nth=0', 'a4')
        page.wait_for_timeout(400)
        if 'viewBox="0 0 297 210"' not in sheet_text():
            problems.append(f'{name}: choosing A4 should give a sheet 297 by 210 mm')
        page.fill('dialog.drawing-dialog .drawing-form label:has-text("Drawn by") input', 'L. SMOKE')
        page.wait_for_selector('.autosave-status:has-text("Draft saved")', timeout=10000)
        page.keyboard.press('Escape')

        # Two parts: an assembly sheet first, then each part, and a zip with a file for each sheet.
        notice = build('part("a") cube([20, 10, 10]); part("b") translate([30, 0, 0]) cube([20, 10, 10]); part("c") translate([60, 0, 0]) cube([10, 10, 10]);')
        page.click('.app-actions > button.button-drawing')
        sheet_text()
        options = page.locator('dialog.drawing-dialog .drawing-part select option').all_inner_texts()
        if len(options) != 4 or not options[0].startswith('Assembly') or options[1:] != ['a', 'b', 'c']:
            problems.append(f'{name}: three parts should give an assembly sheet and three part sheets: {options}')
        file_name, zipped = download('SVG', 'drawings.zip')
        with zipfile.ZipFile(scratch / 'drawings.zip') as archive:
            inside = sorted(archive.namelist())
        if not file_name.endswith('-drawings.zip') or len(inside) != 4 or not all(item.endswith('.svg') for item in inside):
            problems.append(f'{name}: SVG of four sheets should be a zip of four .svg files: {file_name} {inside}')
        page.keyboard.press('Escape')

        # The settings are part of the draft, so a reload keeps them.
        page.wait_for_selector('.autosave-status:has-text("Draft saved")', timeout=10000)
        page.reload()
        wait_built()
        page.click('.app-actions > button.button-drawing')
        sheet_text()
        kept = page.input_value('dialog.drawing-dialog .drawing-form label:has-text("Drawn by") input')
        size = page.input_value('dialog.drawing-dialog .drawing-form select >> nth=0')
        if kept != 'L. SMOKE' or size != 'a4':
            problems.append(f'{name}: after a reload the sheet and Drawn by should be kept: {size!r} {kept!r}')
        page.keyboard.press('Escape')
        print(f'{name}: ok')

    def check_drawing_gdt():
        # Geometric tolerances in the Drawing dialog: datums and a frame are added with the buttons, a frame stays off the sheet until it has
        # a tolerance, the Shown button hides and brings back everything, the standard changes the note, and a reload keeps it all.
        name = 'drawing tolerances'

        def sheet():
            page.wait_for_selector('dialog.drawing-dialog[open] img.sheet-image', timeout=60000)
            page.wait_for_timeout(500)
            return page.evaluate("() => fetch(document.querySelector('img.sheet-image').src).then((r) => r.text())")

        page.click('.cm-content')
        page.keyboard.press('Control+A')
        page.keyboard.type('part("plate") { difference() { cube([80, 50, 6]); for (x = [10, 70], y = [10, 40]) translate([x, y, -1]) cylinder(d = 6, h = 8); translate([40, 25, -1]) cylinder(d = 20, h = 8); } }', delay=3)
        page.keyboard.press('Control+Enter')
        wait_built()
        page.click('.app-actions > button.button-drawing')
        svg = sheet()
        panel = 'dialog.drawing-dialog .drawing-gdt'
        if page.locator(panel).count() != 1 or page.locator(f'{panel} button.gdt-toggle').get_attribute('aria-pressed') != 'true':
            problems.append(f'{name}: a part sheet should have the tolerances panel with its Shown button pressed')
            page.keyboard.press('Escape')
            return
        if 'TOLERANCES NOT SPECIFIED' not in svg or 'GEOMETRIC' in svg:
            problems.append(f'{name}: with no marks the sheet should have the plain note')
        for _ in range(3):
            page.click(f'{panel} .gdt-add:has-text("Datum")')
        letters = page.locator(f'{panel} .gdt-letter select').evaluate_all('(items) => items.map((item) => item.value)')
        if letters != ['A', 'B', 'C']:
            problems.append(f'{name}: three datums should be A, B and C: {letters}')
        # A frame with no tolerance is not drawn, and the sheet says why.
        page.click(f'{panel} .gdt-add:has-text("Frame")')
        sheet()
        notes = page.locator('dialog.drawing-dialog .drawing-notes').inner_text() if page.locator('dialog.drawing-dialog .drawing-notes').count() else ''
        if 'must be more than zero' not in notes:
            problems.append(f'{name}: a frame with no tolerance should be listed as not drawn: {notes!r}')
        page.fill(f'{panel} .gdt-frame input[placeholder="mm"]', '0.25')
        page.select_option(f'{panel} .gdt-frame label:has-text("Modifier") select', 'M')
        svg = sheet()
        for wanted in ['Ø0.25', 'ASME Y14.5-2018', '>M<']:
            if wanted not in svg:
                problems.append(f'{name}: the sheet should have {wanted!r} after the frame got 0.25 and M')
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}drawing-gdt.png"))
        # Hide, and show again.
        page.click(f'{panel} button.gdt-toggle')
        svg = sheet()
        if page.locator(f'{panel} button.gdt-toggle').get_attribute('aria-pressed') != 'false' or 'Ø0.25' in svg or 'TOLERANCES NOT SPECIFIED' not in svg:
            problems.append(f'{name}: Hidden should give the plain sheet')
        page.click(f'{panel} button.gdt-toggle')
        if 'Ø0.25' not in sheet():
            problems.append(f'{name}: Shown should bring the frame back')
        page.select_option(f'{panel} label:has-text("Standard") select', 'iso')
        if 'ISO 1101' not in sheet():
            problems.append(f'{name}: choosing ISO 1101 should change the note')
        # A datum can hang on the size callout of one hole, which makes the axis of the hole the datum. A size with four holes is not offered.
        third = page.locator(f'{panel} .gdt-datum').nth(2).locator('select').nth(1)
        offered = third.locator('option').evaluate_all('(items) => items.map((item) => item.value)')
        if 'hole:20' not in offered or any(value.startswith('hole:6') for value in offered):
            problems.append(f'{name}: only the Ø20 hole, which is one hole, should be offered as a datum: {offered}')
        third.select_option('hole:20')
        svg = sheet()
        if not re.search(r'Ø20 THRU</text>[\s\S]{0,800}?>C</text>', svg):
            problems.append(f'{name}: datum C should hang on the Ø20 callout')
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}drawing-gdt-axis.png"))
        # Everything is in the draft.
        page.wait_for_selector('.autosave-status:has-text("Draft saved")', timeout=10000)
        page.keyboard.press('Escape')
        page.reload()
        wait_built()
        page.click('.app-actions > button.button-drawing')
        svg = sheet()
        kept = page.locator(f'{panel} .gdt-letter select').evaluate_all('(items) => items.map((item) => item.value)')
        if page.locator(f'{panel} .gdt-datum').nth(2).locator('select').nth(1).input_value() != 'hole:20':
            problems.append(f'{name}: after a reload datum C should still be on the hole')
        if kept != ['A', 'B', 'C'] or 'Ø0.25' not in svg or 'ISO 1101' not in svg:
            problems.append(f'{name}: after a reload the datums, the frame and the standard should be kept: {kept}')
        # Taking every mark away gives the plain note back.
        while page.locator(f'{panel} .gdt-remove').count():
            page.locator(f'{panel} .gdt-remove').first.click()
        svg = sheet()
        if 'GEOMETRIC' in svg or 'TOLERANCES NOT SPECIFIED' not in svg:
            problems.append(f'{name}: with every mark removed the sheet should have the plain note again')
        page.keyboard.press('Escape')
        print(f'{name}: ok')

    def check_drawing_phone():
        # On a phone the dialog is one column that fits the screen, with the sheet first and targets a thumb can hit.
        name = 'drawing (phone)'
        phone = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True, is_mobile=True)
        if args.software:
            phone.add_init_script("const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };")
        tap = phone.new_page()
        tap.on('console', lambda m: problems.append(f'console ({name}): {m.text[:300]}') if m.type == 'error' else None)
        tap.on('pageerror', lambda e: problems.append(f'page error ({name}): {str(e)[:300]}'))
        tap.goto(url)
        tap.wait_for_selector('.output-message.success, .output-message.error', state='attached', timeout=120000)
        tap.wait_for_timeout(500)
        tap.locator('button[aria-label="Files and manual"]').tap()
        tap.locator('.file-actions button[aria-label="Drawing"]').tap()
        tap.wait_for_selector('dialog.drawing-dialog[open] img.sheet-image', timeout=60000)
        tap.wait_for_timeout(400)
        found = tap.evaluate("""() => {
          const dialog = document.querySelector('dialog.drawing-dialog'), box = dialog.getBoundingClientRect();
          const sheet = document.querySelector('.drawing-sheet').getBoundingClientRect(), form = document.querySelector('.drawing-form').getBoundingClientRect();
          const small = [...dialog.querySelectorAll('button, select, input')].filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.height < 43.5 || r.width < 43.5) && el.type !== 'checkbox'; }).map((el) => el.outerHTML.slice(0, 80));
          return { wide: dialog.scrollWidth > dialog.clientWidth + 1, inside: box.left >= 0 && box.right <= window.innerWidth + 1, sheetFirst: sheet.top < form.top, small };
        }""")
        if found['wide'] or not found['inside'] or not found['sheetFirst'] or found['small']:
            problems.append(f'{name}: the dialog should fit a phone, show the sheet first and have 44 px targets: {found}')
        # The tolerance controls too: on a part sheet, with a datum and a frame added, every target is still 44 px.
        if tap.locator('.drawing-part select').count():
            tap.locator('.drawing-part select').select_option(index=1)
        tap.locator('.gdt-add:has-text("Datum")').tap()
        tap.locator('.gdt-add:has-text("Frame")').tap()
        tap.wait_for_timeout(400)
        small = tap.evaluate("""() => [...document.querySelectorAll('dialog.drawing-dialog .drawing-gdt button, dialog.drawing-dialog .drawing-gdt select, dialog.drawing-dialog .drawing-gdt input')]
          .filter((el) => { const r = el.getBoundingClientRect(); return r.width && (r.height < 43.5 || r.width < 43.5) && el.type !== 'checkbox'; }).map((el) => el.outerHTML.slice(0, 80))""")
        if tap.locator('.drawing-gdt .gdt-frame').count() != 1 or small:
            problems.append(f'{name}: the tolerance controls should be there and have 44 px targets: {small}')
        tap.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}drawing-phone.png"))
        phone.close()
        print(f'{name}: ok')

    def check_manual():
        # The header and the Help dialog both link to the manual page, which has its fifteen sections and a way back.
        name = 'manual'
        link = page.locator('a[aria-label="Manual"]')
        if link.count() != 1 or link.get_attribute('href') != 'manual.html' or link.get_attribute('target') != '_blank':
            problems.append(f'{name}: the header should have one Manual link to manual.html that opens a new tab')
            return
        page.click('.help-button')
        page.wait_for_selector('dialog.help-dialog[open]')
        if page.locator('dialog.help-dialog a[href="manual.html"]').count() != 1:
            problems.append(f'{name}: the Help dialog should link to the manual')
        page.keyboard.press('Escape')
        manual = context.new_page()
        manual.on('console', lambda m: problems.append(f'console (manual): {m.text[:300]}') if m.type == 'error' else None)
        manual.on('pageerror', lambda e: problems.append(f'page error (manual): {str(e)[:300]}'))
        manual.goto(url.replace('index.html', 'manual.html'))
        headings = manual.locator('main h2').all_inner_texts()
        if len(headings) != 15 or not headings[0].startswith('1. Getting started') or not headings[-1].startswith('15. Cheat sheet'):
            problems.append(f'{name}: the manual page should have fifteen numbered sections: {headings}')
        if manual.locator('nav.toc a').count() != 15 or manual.locator('a[href="./"]').count() != 1:
            problems.append(f'{name}: the manual page should have a contents list of fifteen links and a link back to the editor')
        if manual.locator('pre').count() < 40:
            problems.append(f'{name}: the manual page should show its code examples, found {manual.locator("pre").count()}')
        manual.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}manual.png"))
        manual.close()
        print(f'{name}: ok')

    def check_bad_files():
        # Open says what is wrong with a file it cannot use. A web page is not a CAD file, and a web page renamed .step is not a STEP.
        name = 'bad files'
        tabs_before = page.locator('.file-tab-name').all_inner_texts()
        page_path = scratch / 'notes.html'
        page_path.write_text('<!DOCTYPE html><html><body>Not CAD.</body></html>')
        page.set_input_files(OPEN_INPUT, [str(page_path)])
        page.wait_for_selector('.output-message.error', timeout=10000)
        message = page.inner_text('.output-message.error').replace('\n', ' ')
        if 'notes.html is not a file this page opens' not in message or '.scad' not in message:
            problems.append(f'{name}: an .html file should be refused with a message that names it and what to open: {message!r}')
        if page.locator('.file-tab-name').all_inner_texts() != tabs_before:
            problems.append(f'{name}: a refused file should not become a tab')
        junk_path = scratch / 'junk.step'
        junk_path.write_text('<!DOCTYPE html><html><body>Not a STEP file.</body></html>')
        page.set_input_files(OPEN_INPUT, [str(junk_path)])
        page.wait_for_selector('.asset-panel', timeout=10000)
        if not page.locator('.asset-problem').count():
            page.get_by_role('button', name='Show on its own').click()
        page.wait_for_selector('.asset-problem', timeout=20000)
        panel = page.inner_text('.asset-panel')
        if 'is not a STEP file' not in panel:
            problems.append(f'{name}: the panel should say junk.step is not a STEP file: {panel!r}')
        if 'exact geometry' in panel or page.locator('.asset-actions').count():
            problems.append(f'{name}: a file that could not be read should not claim a format or offer Show and Copy: {panel!r}')
        print(f'{name}: ok')

    def check_new_project():
        # New starts a blank one-file project, and the + beside the tabs adds to it.
        name = 'new project'
        page.click('.cm-content')
        page.keyboard.type(' ', delay=3)   # an unsaved change, so New asks before it replaces the project
        with answering() as asked:
            page.click('button[aria-label="New project"]')
        notice = wait_built()
        if not asked:
            problems.append(f'{name}: New should ask before replacing a project with unsaved changes')
        tabs = page.locator('.file-tab-name').all_inner_texts()
        if tabs != ['part.scad'] or page.locator('.output-message.error').count() or 'Built one solid' not in notice:
            problems.append(f'{name}: expected one tab, part.scad, that builds: {tabs} {notice}')
        # Add a .scad file from the computer to a project that has one file. Open would have replaced it. Nothing is replaced here,
        # a name that is taken gets a number, and a saved project is refused.
        bracket = scratch / 'bracket.scad'
        bracket.write_text('cube(7);')
        page.set_input_files(ADD_INPUT, [str(bracket)])
        page.wait_for_timeout(400)
        tabs = page.locator('.file-tab-name').all_inner_texts()
        if tabs != ['part.scad', 'bracket.scad']:
            problems.append(f'{name}: adding bracket.scad to a one-file project should keep part.scad: {tabs}')
        bracket.write_text('cube(8);')
        page.set_input_files(ADD_INPUT, [str(bracket)])
        page.wait_for_timeout(400)
        tabs = page.locator('.file-tab-name').all_inner_texts()
        said = page.inner_text('.output-message').replace('\n', ' ')
        if tabs != ['part.scad', 'bracket.scad', 'bracket_2.scad'] or 'bracket.scad was already in the project, so the new one is bracket_2.scad' not in said:
            problems.append(f'{name}: a second bracket.scad should be added as bracket_2.scad and the page should say so: {tabs} {said!r}')
        page.locator('.file-tab-name', has_text='bracket.scad').first.click()
        if 'cube(7)' not in page.inner_text('.cm-content'):
            problems.append(f'{name}: the first bracket.scad should still hold cube(7)')
        page.locator('.file-tab-name', has_text='bracket_2.scad').click()
        if 'cube(8)' not in page.inner_text('.cm-content'):
            problems.append(f'{name}: bracket_2.scad should hold the new cube(8)')
        saved = scratch / 'saved.partscript.zip'
        saved.write_bytes(b'PK\x03\x04')
        page.set_input_files(ADD_INPUT, [str(saved)])
        page.wait_for_selector('.output-message.error', timeout=10000)
        said = page.inner_text('.output-message.error').replace('\n', ' ')
        if 'is a saved project' not in said or page.locator('.file-tab-name').count() != 3:
            problems.append(f'{name}: a project zip should be refused by the add button, and nothing should change: {said!r} {page.locator(".file-tab-name").count()} tabs')
        for extra in ('bracket_2.scad', 'bracket.scad'):
            page.locator('.file-tab-name', has_text=extra).first.click()
            with answering():
                page.click(f'button[aria-label="Delete {extra}"]')
        page.locator('.file-tab-name', has_text='part.scad').click()
        with answering('arm.scad'):
            page.click('button[aria-label="Add a file"]')
        page.wait_for_timeout(300)
        tabs = page.locator('.file-tab-name').all_inner_texts()
        if tabs != ['part.scad', 'arm.scad']:
            problems.append(f'{name}: the + should add a tab to the new project: {tabs}')
        print(f'new project: {notice}')

    def check_phone():
        # The page as a phone sees it: one pane at a time, nothing wider than the screen, targets a thumb can hit, and a joint
        # slider that a finger can drag. A second context, so the desktop page above is left as it is.
        name = 'phone'
        phone = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, has_touch=True, is_mobile=True)
        if args.software:
            phone.add_init_script("const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); };")
        tap = phone.new_page()
        tap.on('console', lambda m: problems.append(f'console ({name}): {m.text[:300]}') if m.type == 'error' else None)
        tap.on('pageerror', lambda e: problems.append(f'page error ({name}): {str(e)[:300]}'))
        tap.goto(url)
        # In the Preview view the build message sits in the hidden source pane, so wait for it to exist, not to be visible.
        tap.wait_for_selector('.output-message.success, .output-message.error', state='attached', timeout=120000)
        tap.wait_for_timeout(500)
        suffix = 'software-' if args.software else ''

        def layout(state):
            # What is wider than the screen, and which buttons, inputs and links are smaller than 44 px. A closed <details>
            # keeps its content out of reach, so its boxes are not targets.
            found = tap.evaluate("""() => {
              const vw = document.documentElement.clientWidth, over = [], small = [];
              const label = (el) => (el.getAttribute('aria-label') || el.title || el.textContent || el.getAttribute('class') || el.tagName).toString().trim().slice(0, 24);
              // Something wider than the screen is fine inside a box that scrolls sideways and itself fits on the screen, like the tab strip.
              const clipped = (el) => { for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) { if (getComputedStyle(up).overflowX !== 'visible' && up.getBoundingClientRect().right <= vw + 0.5) return true; } return false; };
              for (const el of document.querySelectorAll('body *')) {
                const r = el.getBoundingClientRect(), style = getComputedStyle(el);
                if (!r.width || style.visibility === 'hidden' || el.closest('.cm-editor, .visually-hidden')) continue;
                if (r.right > vw + 0.5 && style.position !== 'fixed' && !clipped(el)) over.push(label(el));
                if (!el.matches('button, summary, a, input:not([type=file]), select')) continue;
                if (el.closest('details:not([open])') && !el.matches('summary')) continue;
                const target = el.matches('input[type=checkbox]') ? (el.closest('label') || el) : el;
                if (target.closest('p, li') && target.matches('a')) continue;   // a link inside a sentence is not a button
                const box = target.getBoundingClientRect();
                if (box.width < 43.5 || box.height < 43.5) small.push(`${label(target)} ${Math.round(box.width)}x${Math.round(box.height)}`);
              }
              return { wide: document.documentElement.scrollWidth > vw, over: [...new Set(over)].slice(0, 6), small: [...new Set(small)].slice(0, 8) };
            }""")
            if found['wide'] or found['over']:
                problems.append(f'{name} ({state}): the page is wider than a 390 px screen: {found["over"]}')
            if found['small']:
                problems.append(f'{name} ({state}): targets under 44 px: {found["small"]}')

        def plus_reachable(state):
            # The two buttons that add a file (the + and the file button) have to be somewhere a finger can land: nothing may
            # cover them or scroll them away.
            reachable = tap.evaluate("() => [...document.querySelectorAll('.file-add')].map((button) => { const box = button.getBoundingClientRect(); const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2); return !!(hit && hit.closest('.file-add') === button); })")
            if len(reachable) != 2 or not all(reachable):
                problems.append(f'{name} ({state}): the buttons that add a file cannot both be tapped: {reachable}')

        # Preview first, with the Code pane out of the way.
        if tap.locator('.workspace').get_attribute('data-view') != 'preview' or tap.locator('.source-pane').is_visible() or not tap.locator('.preview-pane').is_visible():
            problems.append(f'{name}: a phone should open on the preview with the code pane hidden')
        layout('preview')

        # The Joints sheet opens, and its slider moves a joint and the picture when a finger drags it.
        if tap.locator('.joints.open').count():
            problems.append(f'{name}: the Joints panel should start closed on a phone')
        tap.locator('.joints-toggle').tap()
        tap.wait_for_selector('.joints.open')
        layout('joints open')
        room = tap.evaluate("() => { const host = document.querySelector('.canvas-host').getBoundingClientRect(), sheet = document.querySelector('.joints').getBoundingClientRect(); return { below: host.bottom - sheet.top, height: host.height }; }")
        if room['below'] > 0.5 or room['height'] < 200:
            problems.append(f'{name}: the open Joints sheet should leave the model its own 200 px or more above it, not cover it: {room}')
        slider = tap.locator('.joints input[type=range]:not([disabled])').first
        before_value, before_picture = tap.locator('.joint-value input').first.input_value(), tap.locator('.canvas-host canvas').screenshot()
        box = slider.bounding_box()
        client = phone.new_cdp_session(tap)
        def finger(kind, x):
            client.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [] if kind == 'touchEnd' else [{'x': x, 'y': box['y'] + box['height'] / 2, 'id': 0}]})
        low, high = float(slider.get_attribute('min')), float(slider.get_attribute('max'))
        thumb = box['x'] + 12 + (box['width'] - 24) * (float(slider.input_value()) - low) / (high - low)
        goal = box['x'] + box['width'] * (0.85 if thumb < box['x'] + box['width'] / 2 else 0.15)
        finger('touchStart', thumb)
        for step in range(1, 9):
            finger('touchMove', thumb + (goal - thumb) * step / 8)
            tap.wait_for_timeout(30)
        finger('touchEnd', goal)
        tap.wait_for_timeout(500)
        after_value, after_picture = tap.locator('.joint-value input').first.input_value(), tap.locator('.canvas-host canvas').screenshot()
        if before_value == after_value or before_picture == after_picture:
            problems.append(f'{name}: dragging the first joint slider with a finger should change its value and the picture: {before_value} -> {after_value}')
        # Play moves the same joint by itself, and a second tap stops it.
        resting = tap.locator('.joint-value input').first.input_value()
        tap.locator('.joint-play:not([disabled])').first.tap()
        tap.wait_for_timeout(900)
        playing = tap.locator('.joint-value input').first.input_value()
        tap.locator('.joint-play:not([disabled])').first.tap()
        if resting == playing:
            problems.append(f'{name}: tapping Play should move the first joint: {resting} -> {playing}')
        tap.screenshot(path=str(shots / f'smoke-{suffix}phone-joints.png'))
        tap.locator('.joints-toggle').tap()

        # The menu behind the three dots holds the file actions, and it closes after one is chosen.
        tap.locator('.more-button').tap()
        if not tap.locator('.file-actions.open').count() or tap.locator('.file-actions button').count() < 4:
            problems.append(f'{name}: the three-dots menu should open with the file actions')
        layout('more menu')
        tap.keyboard.press('Escape')
        if tap.locator('.file-actions.open').count():
            problems.append(f'{name}: Esc should close the three-dots menu')

        # Code and Preview switch panes.
        tap.locator('.view-switch button', has_text='Code').tap()
        tap.wait_for_timeout(300)
        if tap.locator('.workspace').get_attribute('data-view') != 'code' or tap.locator('.preview-pane').is_visible() or not tap.locator('.cm-content').is_visible():
            problems.append(f'{name}: the Code button should show the code and hide the preview')
        layout('code')
        plus_reachable('six tabs in the swivel arm project')
        tap.screenshot(path=str(shots / f'smoke-{suffix}phone-code.png'))
        tap.locator('summary[aria-label="Examples"]').tap()
        layout('examples open')
        tap.locator('.examples-popover button').nth(names.index('Mounting plate')).tap()
        tap.wait_for_timeout(200)
        tap.wait_for_selector('.output-message.success, .output-message.error', state='attached', timeout=120000)
        if tap.locator('.workspace').get_attribute('data-view') != 'preview':
            problems.append(f'{name}: choosing an example should switch to the preview')

        # Measure by tapping: a hole's rim reads its diameter, and a pinch does not add a pick.
        tap.locator('button[title="Top view"]').tap()
        tap.locator('.preview-tools button', has_text='Measure').tap()
        tap.wait_for_timeout(300)
        layout('measure on')
        canvas = tap.locator('.canvas-host canvas').bounding_box()
        k = canvas['height'] / (2 * (math.hypot(80, 40, 6) / 2) * 1.19 / min(canvas['width'] / canvas['height'], 1))
        tap.touchscreen.tap(canvas['x'] + canvas['width'] / 2 + (8 - 40) * k, canvas['y'] + canvas['height'] / 2 - (10.5 - 20) * k)
        tap.wait_for_timeout(1200)
        values = {row.locator('dt').inner_text(): row.locator('dd span').inner_text() for row in tap.locator('.measure-card .reading').all()}
        if values.get('Diameter') != '5':
            problems.append(f'{name}: a tap on the rim of a hole in the plate should read Diameter 5: {values}')
        picks = tap.locator('.measure-item').count()
        cx, cy = canvas['x'] + canvas['width'] / 2, canvas['y'] + canvas['height'] / 2 + 120
        client.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': cx - 30, 'y': cy, 'id': 0}, {'x': cx + 30, 'y': cy, 'id': 1}]})
        for step in range(1, 7):
            client.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': [{'x': cx - 30 - step * 10, 'y': cy, 'id': 0}, {'x': cx + 30 + step * 10, 'y': cy, 'id': 1}]})
            tap.wait_for_timeout(30)
        client.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
        tap.wait_for_timeout(500)
        if tap.locator('.measure-item').count() != picks:
            problems.append(f'{name}: a two-finger pinch should zoom, not pick: {picks} -> {tap.locator(".measure-item").count()}')
        tap.screenshot(path=str(shots / f'smoke-{suffix}phone-measure.png'))
        tap.locator('.preview-tools button', has_text='Measure').tap()

        # A download from GrabCAD: an upper-case .STEP with a name in another script. iOS greys out a file whose type is not in the
        # accept list, so a touch screen must have no list, and a mouse still has one. Then the page must take the file.
        if tap.evaluate("() => document.querySelector('input[type=file]').hasAttribute('accept')"):
            problems.append(f'{name}: the file picker must show every file on a touch screen, or iOS greys out a .STEP')
        if not page.evaluate("() => document.querySelector('input[type=file]').hasAttribute('accept')"):
            problems.append(f'{name}: the file picker should still filter by type with a mouse')
        with tap.expect_download() as download:
            tap.locator('button[aria-label="Export STEP"]').tap()
        tap.set_input_files(OPEN_INPUT, files=[{'name': '\u0645\u0648\u0679\u0631 Kingroo-.STEP', 'mimeType': '', 'buffer': pathlib.Path(download.value.path()).read_bytes()}])
        tap.wait_for_selector('.asset-panel', state='attached', timeout=10000)
        imported = [tab for tab in tap.locator('.file-tab-name').all_text_contents() if 'Kingroo' in tab]
        if len(imported) != 1 or not imported[0].endswith('.step'):
            problems.append(f'{name}: an upper-case .STEP with a non-Latin name should open as a .step tab: {imported}')

        # With a long imported name in the strip the + is still there, and it adds a file that opens with its name showing.
        tap.locator('.view-switch button', has_text='Code').tap()
        tap.wait_for_timeout(300)
        plus_reachable('a long imported file name')
        tap.once('dialog', lambda dialog: dialog.accept('assembly.scad'))
        tap.locator('button[aria-label="Add a file"]').tap()
        tap.wait_for_timeout(400)
        shown = tap.evaluate("() => { const strip = document.querySelector('.file-tabs').getBoundingClientRect(), tab = document.querySelector('.file-tab.selected .file-tab-name'), box = tab.getBoundingClientRect(); return { name: tab.textContent, inside: box.left >= strip.left - 1 && box.left < strip.right - 60 }; }")
        if shown['name'] != 'assembly.scad' or not shown['inside']:
            problems.append(f'{name}: a file added with the + should open as the selected tab, in view: {shown}')

        # The narrowest phones still fit.
        tap.set_viewport_size({'width': 360, 'height': 740})
        tap.wait_for_timeout(300)
        found = tap.evaluate("() => document.documentElement.scrollWidth > document.documentElement.clientWidth")
        if found:
            problems.append(f'{name}: the page is wider than a 360 px screen')
        phone.close()
        print(f'{name}: ok')

    page.click('summary[aria-label="Examples"]')
    names = [item.inner_text() for item in page.locator('.examples-popover button strong').all()]
    page.keyboard.press('Escape')
    for index, name in enumerate(names):
        page.click('summary[aria-label="Examples"]')
        with answering():
            page.locator('.examples-popover button').nth(index).click()
        page.wait_for_timeout(200)   # the build starts at once; a small part can finish within this time
        page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
        notice = page.inner_text('.output-message').replace('\n', ' ')
        if page.locator('.output-message.error').count():
            problems.append(f'{name}: {notice}')
        followers = page.locator('.joint-loop', has_text='follows')
        if name == 'Gears and a cam':
            # The opening pose has the crank at 30 degrees: the wheel at -60 and the plunger 3 mm up.
            rows = followers.all_inner_texts()
            if len(rows) != 2 or 'follows crank' not in rows[0] or '60°' not in rows[0] or 'follows wheel' not in rows[1] or '3 mm' not in rows[1]:
                problems.append(f'{name}: expected the wheel to follow the crank at -60° and the plunger to follow the wheel at 3 mm, saw {rows}')
        if name == 'Crank-rocker linkage':
            check_hiding(name)
        if name == 'Mounting plate':
            check_measure_plate(name)
        joints = page.locator('.joint-play:not([disabled])')
        if joints.count():
            before = page.locator('.joint-value input').first.input_value()
            followers_before = followers.all_inner_texts()
            joints.first.click()
            page.wait_for_timeout(900)
            after = page.locator('.joint-value input').first.input_value()
            followers_after = followers.all_inner_texts()
            joints.first.click()
            if before == after:
                problems.append(f'{name}: the first joint did not move when played')
            if followers_before and followers_before == followers_after:
                problems.append(f'{name}: the joints that follow did not change when the first joint was played: {followers_after}')
        if name == 'Swivel arm assembly':
            check_play_together(name)
            check_measure_assembly(name)
        page.wait_for_timeout(300)
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}{index + 1}.png"))
        print(f'{name}: {notice}')

    def check_collisions():
        # Collisions: a slider block is moved into a fixed one. The part turns red, the card names the pair with its exact volume,
        # Reset clears it, Check motion lists where it starts, Stop at collision holds the block, and allow_overlap silences the pair.
        try:
            from PIL import Image
        except ImportError:
            print('collisions: skipped, Pillow is not installed')
            return
        import io

        def count(test):
            image = Image.open(io.BytesIO(canvas_picture())).convert('RGB')
            pixels = image.get_flattened_data() if hasattr(image, 'get_flattened_data') else image.getdata()
            return sum(1 for r, g, b in pixels if test(r, g, b))

        red = lambda: count(lambda r, g, b: r > 170 and r > g + 70 and r > b + 70)
        yellow = lambda: count(lambda r, g, b: r > 225 and g > 200 and b < 130)

        def run(code):
            page.click('.cm-content')
            page.keyboard.press('Control+A')
            page.keyboard.type(code, delay=5)
            page.keyboard.press('Control+Enter')
            page.wait_for_timeout(200)
            page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)

        name = 'collisions'
        body = 'part("fixed") translate([25, 0, 0]) cube(10); part("block") cube(10); joint("slide", type = "slider", parent = "fixed", child = "block", axis = [1, 0, 0], limits = [0, 30]);'
        run(body)
        page.wait_for_timeout(500)
        if page.locator('.collision-card').count() or red() > 50:
            problems.append(f'{name}: nothing collides at the start, so there should be no card and no red')
        page.locator('.joint-value input').first.fill('20')
        try:
            page.wait_for_selector('.collision-card .collision-row', timeout=10000)
            page.wait_for_function("() => document.querySelector('.collision-card')?.innerText.includes('500 mm³')", timeout=15000)
        except Exception:
            problems.append(f'{name}: the card should name the pair with 500 mm³ at 20 mm: {page.inner_text(".collision-card") if page.locator(".collision-card").count() else "no card"!r}')
        else:
            if 'fixed and block' not in page.inner_text('.collision-card'):
                problems.append(f'{name}: the card should name fixed and block: {page.inner_text(".collision-card")!r}')
            if red() < 200:
                problems.append(f'{name}: the colliding parts should be tinted red')
            if yellow() < 10:
                problems.append(f'{name}: the lines where the surfaces cross should be drawn')
        page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}collision.png"))

        # The Collisions button turns the whole check off: no red, no card, no Check motion, no Stop at collision. It stays off
        # after a reload, and turning it on again brings the card back.
        toggle = 'button[aria-label="Collision detection"]'
        page.click(toggle)
        page.wait_for_timeout(600)
        if page.get_attribute(toggle, 'aria-pressed') != 'false' or page.locator('.collision-card').count() or red() > 50 or page.locator('.joint-check').count() or page.locator('.joint-stop').count():
            problems.append(f'{name}: with Collisions off there should be no card, no red, no Check motion and no Stop at collision')
        page.reload()
        page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
        page.wait_for_selector(toggle, timeout=20000)
        if page.get_attribute(toggle, 'aria-pressed') != 'false':
            problems.append(f'{name}: Collisions should still be off after a reload')
        page.locator('.joint-value input').first.fill('20')
        page.wait_for_timeout(1200)
        if page.locator('.collision-card').count() or red() > 50:
            problems.append(f'{name}: a block moved into another with Collisions off should show no card and no red')
        page.click(toggle)
        try:
            page.wait_for_function("() => document.querySelector('.collision-card')?.innerText.includes('500 mm³')", timeout=15000)
        except Exception:
            problems.append(f'{name}: turning Collisions on should bring the card back with 500 mm³: {page.inner_text(".collision-card") if page.locator(".collision-card").count() else "no card"!r}')
        if page.get_attribute(toggle, 'aria-pressed') != 'true' or red() < 200 or not page.locator('.joint-check').count() or not page.locator('.joint-stop').count():
            problems.append(f'{name}: with Collisions on again the red, Check motion and Stop at collision should be back')
        page.click('.joints-reset')
        page.wait_for_timeout(500)
        if page.locator('.collision-card').count() or red() > 50:
            problems.append(f'{name}: Reset should clear the card and the red')

        # Check motion: one stretch, from 15 mm to the end of the travel, and a click on it moves the block there.
        page.locator('.joint-check').first.click()
        try:
            page.wait_for_selector('.collision-finding', timeout=90000)
        except Exception:
            problems.append(f'{name}: Check motion should list the overlap: {page.inner_text(".collision-card") if page.locator(".collision-card").count() else "no card"!r}')
        else:
            text = page.inner_text('.collision-finding')
            if 'fixed and block overlap from 15 mm to the end of the travel of slide' not in text.replace('\n', ' ') or 'mm³ in the worst of 5 poses checked' not in text:
                problems.append(f'{name}: the finding should say where the overlap starts and its volume: {text!r}')
            page.locator('.collision-finding').first.click()
            page.wait_for_timeout(600)
            at = float(page.locator('.joint-value input').first.input_value())
            if not 14.9 < at < 15.1 or not page.locator('.collision-card .collision-row').count():
                problems.append(f'{name}: a click on the finding should put the block at its first contact: {at}')
        page.click('.joints-reset')
        page.wait_for_timeout(300)

        # Stop at collision holds a typed value and a played joint at the last clear pose.
        page.locator('.joint-stop input').check()
        page.locator('.joint-value input').first.fill('25')
        page.wait_for_timeout(500)
        # The number box keeps what was typed until it loses focus, so the slider shows where the block is.
        at = float(page.locator('.joint input[type=range]').first.input_value())
        if not 14.9 < at < 15.1 or 'stopped' not in (page.inner_text('.collision-stop') if page.locator('.collision-stop').count() else ''):
            problems.append(f'{name}: with Stop at collision a typed 25 should stop the block at 15 and say so: {at}')
        page.click('.joints-reset')
        page.wait_for_timeout(300)
        page.locator('.joint-play:not([disabled])').first.click()
        page.wait_for_timeout(2600)
        at = float(page.locator('.joint input[type=range]').first.input_value())
        if not 14.9 < at < 15.1 or page.locator('.joint-play[aria-pressed=true]').count():
            problems.append(f'{name}: with Stop at collision a played slider should stop at 15 and stop playing: {at}')
        page.locator('.joint-stop input').uncheck()
        page.click('.joints-reset')

        # allow_overlap names the pair, so it is no longer a collision.
        run(body + ' allow_overlap("fixed", "block");')
        page.wait_for_timeout(500)
        if '1 allowed' not in page.inner_text('.pane-title'):
            problems.append(f'{name}: the toolbar should say that one pair is allowed: {page.inner_text(".pane-title")!r}')
        page.locator('.joint-value input').first.fill('20')
        page.wait_for_timeout(1200)
        if page.locator('.collision-card .collision-row').count() or red() > 50:
            problems.append(f'{name}: an allowed pair should not be tinted or listed')
        print(f'{name}: checked')

    # A part the exact builder cannot make is meshed by OpenSCAD and reported as faceted.
    page.click('.cm-content')
    page.keyboard.press('Control+A')
    page.keyboard.type('hull() { cube(10); translate([0, 0, 14]) sphere(5, $fn = 12); }', delay=5)
    page.keyboard.press('Control+Enter')
    page.wait_for_timeout(200)
    page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
    notice = page.inner_text('.output-message').replace('\n', ' ')
    if 'faceted' not in notice or page.locator('.output-message.error').count():
        problems.append(f'faceted hull: {notice}')
    page.wait_for_timeout(300)
    page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}faceted.png"))
    print(f'faceted hull: {notice}')

    # Parts written in place, joined by a hinge, with no part files at all.
    page.click('.cm-content')
    page.keyboard.press('Control+A')
    page.keyboard.type('part("base") cube([30, 30, 4]); part("arm") cube([4, 4, 30]); joint("swing", type = "hinge", parent = "base", child = "arm", at = [15, 15, 4], axis = [0, 1, 0], limits = [0, 90]);', delay=5)
    page.keyboard.press('Control+Enter')
    page.wait_for_timeout(200)
    page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
    notice = page.inner_text('.output-message').replace('\n', ' ')
    if 'Built 2 parts and 1 joint' not in notice or not page.locator('.joint-play:not([disabled])').count():
        problems.append(f'inline parts: {notice}')
    page.wait_for_timeout(300)
    page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}inline.png"))
    print(f'inline parts: {notice}')

    check_collisions()

    # BOSL2 is fetched only when a project includes it. Nothing above should have asked for it.
    if library_fetches:
        problems.append(f'BOSL2 was fetched before any project included it: {library_fetches}')
    page.click('.cm-content')
    page.keyboard.press('Control+A')
    page.keyboard.type('include <BOSL2/std.scad> include <BOSL2/gears.scad> spur_gear(mod = 2, teeth = 20, thickness = 8);', delay=5)
    page.keyboard.press('Control+Enter')
    page.wait_for_timeout(200)
    page.wait_for_selector('.output-message.success, .output-message.error', timeout=120000)
    notice = page.inner_text('.output-message').replace('\n', ' ')
    # A gear is a prism of its tooth outline, so it builds exact and the notice does not mention a faceted part.
    if 'Built one solid' not in notice or 'faceted' in notice or page.locator('.output-message.error').count():
        problems.append(f'BOSL2 gear: {notice}')
    if [status for status, _ in library_fetches] != [200]:
        problems.append(f'BOSL2 should be fetched once with status 200: {library_fetches}')
    page.wait_for_timeout(300)
    page.screenshot(path=str(shots / f"smoke-{'software-' if args.software else ''}bosl2.png"))
    print(f'BOSL2 gear: {notice} (fetches: {len(library_fetches)})')
    check_import(names.index('Swivel arm assembly'))
    check_new_project()
    check_round_notes()
    check_drawing()
    check_drawing_gdt()
    check_drawing_phone()
    check_manual()
    check_bad_files()
    check_phone()

    def check_fea():
        # The solver benchmark (docs/PLAN.md, Phase 17) is not on the page unless the address asks for it.
        name = 'solver benchmark'
        if page.locator('.fea-bench').count():
            problems.append(f'{name}: it should not show without ?fea')
        tab = context.new_page()
        tab.on('console', lambda m: problems.append(f'{name}: console: {m.text[:300]}') if m.type == 'error' else None)
        tab.on('pageerror', lambda e: problems.append(f'{name}: page error: {str(e)[:300]}'))
        tab.goto(url + '?fea')
        tab.wait_for_selector('.output-message.success', timeout=120000)
        bench = tab.locator('.fea-bench')
        status = bench.locator('[role=status]')
        solve = bench.get_by_role('button', name='Solve', exact=True)

        def run(study, cell):
            bench.locator('select').select_option(study)
            bench.locator('input').fill(str(cell))
            solve.click()

        def finished(study, moved, within):
            solve.wait_for(timeout=60000)
            cells = bench.locator('tbody td')
            value = float(cells.nth(5).inner_text()) if cells.count() else None
            if value is None or abs(value - moved) > within * abs(moved):
                problems.append(f'{name}: {study} moved {value}, expected {moved}: {status.inner_text()}')

        run('bar', 2.5)
        finished('bar', 0.05, 1e-4)
        # Cancel in the middle of a large solve. The page answers at once, and the next build is not held up.
        run('plate-bend', 0.5)
        tab.wait_for_function("/Solving, step [1-9]/.test(document.querySelector('.fea-bench [role=status]').textContent)", timeout=60000)
        waited = tab.evaluate("""async () => {
            const started = performance.now();
            [...document.querySelectorAll('.fea-bench button')].find((b) => b.textContent.includes('Cancel')).click();
            while (!document.querySelector('.fea-bench [role=status]').textContent.includes('cancelled')) await new Promise((done) => setTimeout(done, 1));
            return performance.now() - started;
        }""")
        if waited > 500 or bench.locator('tbody tr').count():
            problems.append(f'{name}: cancel took {waited:.0f} ms and left {bench.locator("tbody tr").count()} rows')
        # A study that fails leaves the part as it was, and the part can be built while another one runs.
        run('plate-bend', 0.1)
        solve.wait_for(timeout=20000)
        if 'would need about' not in status.inner_text():
            problems.append(f'{name}: a grid over the memory limit should be refused: {status.inner_text()}')
        run('plate-bend', 0.5)
        tab.wait_for_function("/Solving/.test(document.querySelector('.fea-bench [role=status]').textContent)", timeout=60000)
        tab.keyboard.press('Control+Enter')
        tab.wait_for_selector('.output-message.working', timeout=5000)
        tab.wait_for_selector('.output-message.success', timeout=20000)
        if not bench.get_by_role('button', name='Cancel analysis').count():
            problems.append(f'{name}: the build should finish while the study is still running')
        else:
            bench.get_by_role('button', name='Cancel analysis').click()
        # The part on screen, read from the geometry worker.
        tab.click('summary[aria-label="Examples"]')
        tab.once('dialog', lambda dialog: dialog.accept())
        tab.locator('.examples-popover button', has_text='Mounting plate').click()
        tab.wait_for_selector('.file-tab:has-text("mounting_plate.scad")', timeout=5000)
        tab.wait_for_selector('.output-message.success', timeout=60000)
        run('part', 2)
        solve.wait_for(timeout=60000)
        tab.screenshot(path=shots / 'solver-benchmark.png')
        if not bench.locator('tbody tr').count():
            problems.append(f'{name}: the part on screen was not solved: {status.inner_text()}')
        if tab.locator('.button-step:not([disabled])').count() == 0:
            problems.append(f'{name}: STEP export should still be offered after an analysis')
        tab.close()
        print(f'{name}: checked, cancelled in {waited:.0f} ms')

    def check_analyse():
        # Analyse (docs/PLAN.md, Phase 18): the 100 x 10 x 10 mm bar of Phase 17, set up with the mouse.
        name = 'analyse'
        tab = context.new_page()
        tab.on('console', lambda m: problems.append(f'{name}: console: {m.text[:300]}') if m.type == 'error' else None)
        tab.on('pageerror', lambda e: problems.append(f'{name}: page error: {str(e)[:300]}'))
        tab.on('dialog', lambda dialog: dialog.accept())
        tab.goto(url)
        tab.wait_for_selector('.output-message.success', timeout=120000)
        card = tab.locator('.analyse-card')
        solve = card.get_by_role('button', name='Solve', exact=True)

        def write(source):
            tab.click('.cm-content')
            tab.keyboard.press('Control+a')
            tab.keyboard.insert_text(source)
            tab.keyboard.press('Control+Enter')
            tab.wait_for_selector('.preview-footer:has-text("X100")', timeout=30000)
            tab.wait_for_function("!document.querySelector('.stale-preview') && !!document.querySelector('.output-message.success')", timeout=30000)

        def picture():
            tab.wait_for_timeout(250)
            return tab.locator('.canvas-host canvas').screenshot()

        def at(x, y, z, look):
            box = tab.locator('.canvas-host canvas').bounding_box()
            width, height = box['width'], box['height']
            scale = height / (math.hypot(100, 10, 10) * 1.19 / min(width / height, 1))
            size = math.hypot(*look)
            fx, fy, fz = (-v / size for v in look)
            flat = math.hypot(fx, fy)
            right = (fy / flat, -fx / flat, 0)
            up = (right[1] * fz, -right[0] * fz, right[0] * fy - right[1] * fx)
            from_middle = (x - 50, y - 5, z - 5)
            return (box['x'] + width / 2 + scale * sum(a * b for a, b in zip(from_middle, right)),
                    box['y'] + height / 2 - scale * sum(a * b for a, b in zip(from_middle, up)))

        tab.click('.button:has-text("New")')
        write('cube([100, 10, 10]);')
        tab.click('button[aria-label="Analyse"]')
        tab.click('button[title="Isometric view"]')
        tab.wait_for_timeout(300)
        front, back = (1, -1.45, 1.22), (-1, 1.45, 1.22)
        card.locator('.analyse-pick', has_text='Loaded').click()
        tab.mouse.click(*at(100, 5, 5, front))
        # Half a turn, to see the other three sides.
        box = tab.locator('.canvas-host canvas').bounding_box()
        x, y = box['x'] + 80, box['y'] + box['height'] - 60
        box_height = box['height']
        tab.mouse.move(x, y)
        tab.mouse.down()
        tab.mouse.move(x + box['height'] / 4, y, steps=4)
        tab.mouse.move(x + box['height'] / 2, y, steps=4)
        tab.mouse.up()
        card.locator('.analyse-pick', has_text='Fixed').click()
        for point in ((0, 5, 5), (50, 10, 5), (50, 5, 10)):
            tab.mouse.click(*at(*point, back))
            tab.wait_for_timeout(100)
        found = [line.split()[0] for line in card.locator('.analyse-face > span').all_inner_texts()]
        if found != ['−X', '+Y', '+Z', '+X']:
            problems.append(f'{name}: the four clicks picked {found}')
        for i in range(card.locator('.analyse-face select').count()):
            card.locator('.analyse-face select').nth(i).select_option('slides')
        for axis, value in (('X', '100'), ('Z', '0')):
            card.locator('.analyse-force').get_by_label(axis, exact=True).fill(value)
        tab.mouse.move(5, 5)
        before = picture()

        def solved():
            solve.click()
            card.locator('.analyse-results').wait_for(timeout=60000)
            if 'Moves up to' not in card.locator('header').inner_text():
                problems.append(f'{name}: the answer should be at the top of the card')
            return card.locator('tbody tr', has_text='Loaded').locator('td').first.inner_text()

        if (moved := solved()) != '0.05':
            problems.append(f'{name}: 100 N should lengthen the bar by 0.05 mm, the card says {moved}')
        held = card.locator('tbody tr', has_text='Held −X').locator('td').first.inner_text()
        if held != '-100':
            problems.append(f'{name}: the reaction should be -100 N, the card says {held}')
        tab.mouse.click(*at(50, 5, 10, back))
        tab.wait_for_timeout(200)
        if card.locator('tbody tr', has_text='Point').count() != 1:
            problems.append(f'{name}: a click on the plot should read a point')
        if picture() == before:
            problems.append(f'{name}: the plot should change the picture')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}analyse.png")
        # The stress in bands: 100 N on 100 mm² is 1 MPa everywhere.
        moving = picture()
        card.get_by_label('Colours show').select_option('equivalent')
        words = card.locator('.analyse-results').inner_text()
        if 'Highest 1 MPa' not in words or 'The stress there is 1 MPa' not in words or picture() == moving:
            problems.append(f'{name}: the stress of the bar should be drawn and read 1 MPa: {words!r}')
        card.get_by_label('Colours show').select_option('movement')
        # In a short window the numbers are one press away.
        tab.set_viewport_size({'width': 1366, 'height': 560})
        card.evaluate('(card) => card.scrollTo(0, 0)')
        card.locator('.analyse-summary').click()
        tab.wait_for_timeout(200)
        box, row = card.bounding_box(), card.locator('tbody tr', has_text='Loaded').bounding_box()
        if not box['y'] + 60 < row['y'] < box['y'] + box['height'] - row['height']:
            problems.append(f'{name}: the Loaded row should be in sight after a press on the answer: {box} {row}')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}analyse-short.png")
        tab.set_viewport_size({'width': 1366, 'height': 768})
        # The plot off: the same picture as before it, faces can be picked again, and the CAD side is as it was.
        card.get_by_label('Show on the part').uncheck()
        tab.mouse.move(5, 5)
        if picture() != before:
            problems.append(f'{name}: with the plot off the picture should be the one from before')
        tab.mouse.click(*at(50, 5, 10, back))
        tab.wait_for_timeout(100)
        if card.locator('.analyse-face').count() != 3 or card.locator('.analyse-results').count():
            problems.append(f'{name}: a second click on a face should take it out, and the result with it')
        tab.mouse.click(*at(50, 5, 10, back))
        card.locator('.analyse-face select').nth(2).select_option('slides')
        with tab.expect_download() as saved:
            tab.click('.button-step')
        if not pathlib.Path(saved.value.path()).read_bytes().startswith(b'ISO-10303-21;'):
            problems.append(f'{name}: STEP export after an analysis')
        tab.click('.button-drawing')
        tab.locator('dialog[open] svg').first.wait_for(timeout=30000)
        tab.keyboard.press('Escape')
        # The study is in the draft.
        tab.wait_for_timeout(600)
        tab.reload()
        tab.wait_for_selector('.output-message.success', timeout=120000)
        tab.click('button[aria-label="Analyse"]')
        if card.locator('.analyse-face').count() != 4 or card.locator('.analyse-force').get_by_label('X', exact=True).input_value() != '100':
            problems.append(f'{name}: the study should come back after a reload: {card.inner_text()!r}')
        elif (moved := solved()) != '0.05':
            problems.append(f'{name}: the reopened study gives {moved}')
        # The layers (Phase 19): 100 x 10 x 10 at 0.2 mm is 50 layers, and 500 when it stands on its +X side.
        faces = card.locator('.analyse-face').count()
        card.locator('.analyse-print summary').click()
        show = card.get_by_role('button', name='Show layers')
        layers = card.locator('.analyse-layers')
        plain = picture()
        show.click()
        layers.wait_for(timeout=60000)
        if 'Layer 26 of 50' not in layers.inner_text():
            problems.append(f'{name}: the bar should have 50 layers: {layers.inner_text()!r}')
        middle = picture()
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}layers.png")
        card.get_by_label('Layer shown').fill('2')
        if middle == plain or picture() == middle:
            problems.append(f'{name}: the layers should be drawn, each its own')
        card.locator('.analyse-pick', has_text='Side on the bed').click()
        tab.click('button[title="Isometric view"]')
        tab.wait_for_timeout(300)
        tab.mouse.click(*at(100, 5, 5, front))
        show.click()
        layers.wait_for(timeout=60000)
        if 'of 500' not in layers.inner_text() or card.locator('.analyse-face').count() != faces:
            problems.append(f'{name}: on its end the bar should have 500 layers and keep its faces: {layers.inner_text()!r}')
        # As printed, standing on its end: 2 walls all round and soft infill. By hand 100 x 100 / (2000 A) with A = 100 - 0.9406 x 8.432² = 33.1 mm²: 0.151 mm.
        card.locator('.analyse-print summary').click()
        card.get_by_label('Take the part as').select_option('printed')
        if card.locator('.analyse-results').count():
            problems.append(f'{name}: the answer of the solid part should go when it is taken as printed')
        moved = solved()
        if not 0.14 < float(moved) < 0.165:
            problems.append(f'{name}: the printed bar should lengthen by about 0.15 mm, the card says {moved}')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}printed.png")
        # Its stress (Phase 21): 100 N on those 33.1 mm² is 3.0 MPa between the layers. With a limit of 30 that is reached at about 1000 N, and it is never called safe.
        card.locator('.analyse-damage summary').click()
        damage = card.locator('.analyse-damage')
        row = damage.locator('tbody tr', has_text='Pull between layers').locator('td')
        if not 2.9 < float(row.nth(0).inner_text()) < 4 or row.nth(1).inner_text() != 'unknown':
            problems.append(f'{name}: the stress between the layers should be about 3 MPa with no limit: {damage.inner_text()!r}')
        damage.get_by_label('Limit, pull between layers').fill('30')
        if not 750 < float(row.nth(1).inner_text().split()[0]) < 1040 or 'cannot say that the part is safe' not in damage.inner_text():
            problems.append(f'{name}: a limit of 30 MPa should give about 1000 N: {damage.inner_text()!r}')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}damage.png")
        # Other print settings side by side (Phase 22), and taking one of them.
        compare = card.locator('.analyse-compare')
        compare.locator('summary').click()
        compare.get_by_label('May move at most').fill('0.2')
        compare.get_by_role('button', name='Compare', exact=True).click()
        tab.wait_for_function("document.querySelectorAll('.analyse-compare tbody tr').length === 6 && !/Cancel analysis/.test(document.querySelector('.analyse-card').textContent)", timeout=180000)
        table = compare.locator('table').inner_text()
        if table.count('meets it') + table.count('cannot tell') + table.count('moves too far') != 6 or not re.search(r'1\s*Infill 25%[^Z]*2\s*One more wall', table):
            problems.append(f'{name}: six prints should be compared: {table!r}')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}compare.png")
        compare.get_by_role('button', name='Use One more wall').click()
        if '3 walls' not in card.locator('.analyse-print summary').inner_text() or card.locator('.analyse-results').count():
            problems.append(f'{name}: Use should take the extra wall and drop the old answer')
        # Stopping half way leaves the study as it was.
        card.locator('summary', has_text='Material').click()
        card.get_by_label('Brick size').fill('0.7')
        compare.get_by_role('button', name='Compare', exact=True).click()
        card.get_by_role('button', name='Cancel analysis').click()
        card.get_by_role('button', name='Solve', exact=True).wait_for(timeout=30000)
        if '3 walls' not in card.locator('.analyse-print summary').inner_text() or card.locator('.analyse-face').count() != faces or compare.locator('tbody tr').count() == 6:
            problems.append(f'{name}: a comparison that is stopped should leave the study alone')
        card.get_by_label('Brick size').fill('')
        card.locator('summary', has_text='Material').click()
        card.get_by_label('Take the part as').select_option('solid')
        # A build during a solve: the late answer is not shown, and the faces that changed are named.
        card.locator('summary', has_text='Material').click()
        card.get_by_label('Brick size').fill('0.25')
        solve.click()
        tab.wait_for_function("/Filling|Setting|Solving/.test(document.querySelector('.analyse-card [role=status]').textContent)", timeout=30000)
        write('cube([100, 10, 12]);')
        tab.wait_for_timeout(1500)
        words = card.inner_text()
        if card.locator('.analyse-results').count() or 'changed with the part' not in words or 'so there is no result' not in words:
            problems.append(f'{name}: a build during a solve should end it: {words!r}')
        # A round face can be fixed, and is offered no sliding.
        write('translate([0, 5, 5]) rotate([0, 90, 0]) cylinder(d = 10, h = 100);')
        card.get_by_role('button', name='Clear').click()
        card.locator('.analyse-pick', has_text='Fixed').click()
        tab.click('button[title="Isometric view"]')
        tab.wait_for_timeout(300)
        tab.mouse.click(*at(50, 1.2, 8.2, front))
        tab.wait_for_timeout(200)
        faces = card.locator('.analyse-face')
        if faces.count() != 1 or 'round X' not in faces.inner_text() or faces.locator('option').count() != 1:
            problems.append(f'{name}: the side of a rod should be picked as a round face: {card.inner_text()!r}')
        # A moment: 1 N·m twists the rod by 1000 x 100 / (769.2 x 981.7) = 0.1324 rad, 7.59°.
        card.get_by_role('button', name='Clear').click()
        card.locator('.analyse-pick', has_text='Loaded').click()
        tab.mouse.click(*at(100, 5, 5, front))
        tab.mouse.move(x, y)
        tab.mouse.down()
        tab.mouse.move(x + box_height / 4, y, steps=4)
        tab.mouse.move(x + box_height / 2, y, steps=4)
        tab.mouse.up()
        card.locator('.analyse-pick', has_text='Fixed').click()
        tab.mouse.click(*at(0, 5, 5, back))
        card.get_by_label('Brick size').fill('')
        card.locator('summary', has_text='Material').click()
        for axis in ('X', 'Y', 'Z'):
            card.locator('.analyse-force').get_by_label(axis, exact=True).fill('0')
        flat = picture()
        card.locator('.analyse-moment').get_by_label('X', exact=True).fill('1')
        if picture() == flat:
            problems.append(f'{name}: a moment should be drawn as an arrow')
        solved()
        turned = float(card.locator('.analyse-turn tbody td').first.inner_text())
        if not 7.4 < turned < 7.75:
            problems.append(f'{name}: 1 N·m should turn the rod by 7.6°, the card says {turned}')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}twist.png")
        # As printed it turns more, with a range, and the limits are given as moments.
        card.get_by_label('Take the part as').select_option('printed')
        solved()
        words = card.locator('.analyse-results').inner_text()
        if float(card.locator('.analyse-turn tbody td').first.inner_text()) < 1.1 * turned or 'in a real print between' not in words:
            problems.append(f'{name}: a printed rod should turn more, with a range: {words!r}')
        card.locator('.analyse-damage').evaluate('(more) => { more.open = true; }')
        damage.get_by_label('Limit, slide between layers').fill('30')
        if 'N·m' not in damage.locator('table').inner_text():
            problems.append(f'{name}: with a moment alone the limit is reached at a moment: {damage.inner_text()!r}')
        tab.screenshot(path=shots / f"smoke-{'software-' if args.software else ''}twist-printed.png")
        tab.close()
        print(f'{name}: checked')

    check_analyse()
    check_fea()
    browser.close()

server.shutdown()
for problem in problems:
    print('PROBLEM', problem)
sys.exit(1 if problems else 0)
