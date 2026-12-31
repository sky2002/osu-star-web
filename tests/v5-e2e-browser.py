r"""Windows, Python Playwright: python -B tests/v5-e2e-browser.py

Real installed browsers, clean temporary profiles and loopback HTTP/1.0 at
both the local root and a GitHub Pages project path. Chrome saves screenshots
under tests/out/v5-ui-preview/web. Set V5_UNRANKED_SCREENSHOT_ONLY=1 to keep
existing pack images, or V5_REFERENCE_ROOT to override the sibling osu-diff
checkout containing the Golden20 reference fixtures.
"""
import asyncio
import base64
import csv
import gzip
import hashlib
import io
import json
import math
import os
import re
import socket
import statistics
import struct
import subprocess
import tempfile
import threading
import time
import zipfile
from contextlib import contextmanager, suppress
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import Error, sync_playwright


DOCS = Path(__file__).resolve().parents[1] / "docs"
PREVIEW = Path(os.environ.get("V5_PREVIEW_DIR", Path(__file__).resolve().parent / "out/v5-ui-preview"))
MODEL = DOCS / "js/v5/model"
DATA = Path(os.environ.get("V5_REFERENCE_ROOT", DOCS.parents[1] / "osu-diff")) / "data"
GOLDEN = DATA / "cache/ssm-cpu-simd-r1/golden20"
MOUNTS = ("", "/osu-star-web")
BROWSERS = {
    "Chrome": Path(os.environ["ProgramFiles"]) / "Google/Chrome/Application/chrome.exe",
    "Edge": Path(os.environ["ProgramFiles(x86)"]) / "Microsoft/Edge/Application/msedge.exe",
}
GRID = [.5, .75, 1, 1.25, 1.5, 1.75, 2]
LEGACY = re.compile(r"^/(?:model/|vendor/ort/|js/(?:v5/legacy|engine|new-star|reader)\.js)|\.onnx$")
S17 = "/js/v5/model/weights_s17_g1_4ax_pub_fp32.bin"
S29 = S17.replace("s17", "s29")
CATALOG = ("/js/v5/model/catalog/manifest.json", "/js/v5/model/catalog/lookup.bin.gz",
           "/js/v5/model/catalog-metadata.json.gz")
now = time.perf_counter


def elapsed(start):
    return round((now() - start) * 1000, 1)


class Static(SimpleHTTPRequestHandler):
    """Count actual response writes, including module workers and cache misses."""
    extensions_map = {**SimpleHTTPRequestHandler.extensions_map, ".wasm": "application/wasm",
                      ".mjs": "text/javascript", ".js": "text/javascript"}

    def log_message(self, *args):
        pass

    def send_head(self):
        # Expose exactly one mount. An absolute /js/... request on the Pages
        # deployment must fail rather than accidentally hit a second root.
        if not urlsplit(self.path).path.startswith(self.server.mount + "/"):
            self.send_error(404, "Outside project path")
            return None
        self.path = self.path[len(self.server.mount):]
        return super().send_head()

    def send_response(self, code, message=None):
        self.record = {"path": urlsplit(self.path).path, "status": int(code),
                       "headers": 0, "body": 0, "file": 0}
        self.server.log.append(self.record)
        super().send_response(code, message)

    def flush_headers(self):
        if hasattr(self, "_headers_buffer"):
            self.record["headers"] += sum(map(len, self._headers_buffer))
        super().flush_headers()

    def copyfile(self, source, output):
        self.record["file"] = os.fstat(source.fileno()).st_size
        while block := source.read(65536):
            self.record["body"] += output.write(block)


class LocalServer(ThreadingHTTPServer):
    # HTTP/1.0 uses a new socket per asset. A burst of module imports can
    # exceed TCPServer's five pending accepts on Windows.
    request_queue_size = 64


@contextmanager
def site(mount):
    server = LocalServer(("127.0.0.1", 0), partial(Static, directory=str(DOCS)))
    server.log = []
    server.mount = mount
    server.base = "http://%s:%s" % server.server_address + mount
    thread = threading.Thread(target=server.serve_forever, args=(.05,), daemon=True)
    thread.start()
    print("Serving", server.base, flush=True)
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
        with socket.socket() as sock:
            sock.settimeout(3)
            result = sock.connect_ex(server.server_address)
            assert result == 10061, ("expected WSAECONNREFUSED", result, server.base)
        print("CLOSED", server.base, flush=True)


@contextmanager
def installed(playwright, exe):
    # Use Playwright's pipe transport on hosts where the standalone CDP
    # process fails at startup. Keep the same installed browser and headless UI.
    if os.environ.get("V5_PLAYWRIGHT_LAUNCH") == "1":
        with playwright.chromium.launch(executable_path=exe, headless=True, args=["--disable-gpu"]) as browser:
            browser.new_page()
            yield browser
        return
    # Explicit creation flags apply to both the Playwright driver and the browser.
    # A fresh profile prevents connecting to a user's active browsing session.
    with tempfile.TemporaryDirectory(prefix="v5-e2e-") as folder:
        args = [str(exe), "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
                "--disable-background-networking", "--disable-component-update", "--disable-sync",
                "--disable-extensions", "--disable-background-mode", "--remote-debugging-port=0",
                "--user-data-dir=" + folder, "about:blank"]
        proc = subprocess.Popen(args, creationflags=subprocess.CREATE_NO_WINDOW,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        browser = None
        try:
            active = Path(folder) / "DevToolsActivePort"
            start = now()
            while not active.exists() or not active.stat().st_size:
                if proc.poll() is not None or now() - start > 20:
                    raise RuntimeError(f"Startup failed for {exe} (exit {proc.poll()})")
                time.sleep(.04)
            port = int(active.read_text().splitlines()[0])
            browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
            yield browser
        finally:
            if browser:
                with suppress(Error):
                    browser.new_browser_cdp_session().send("Browser.close")
                with suppress(Error):
                    browser.close()
            try:
                proc.wait(timeout=6)
            except subprocess.TimeoutExpired:
                proc.terminate()
                proc.wait(timeout=6)


def paths(rows):
    return [r["path"] for r in rows]


def traffic(rows, ms):
    assert rows and all(r["status"] == 200 and r["body"] == r["file"] > 0 for r in rows), rows
    return dict(ms=ms, requests=len(rows), transfer=sum(r["headers"] + r["body"] for r in rows),
                files=sum(r["file"] for r in rows))


def no_models(rows, cold=False):
    for path in paths(rows):
        assert not LEGACY.search(path) and path != S29 and not path.endswith("/demo-assets.js"), path
        if cold:
            assert path != S17 and "ssm_v5" not in path and not path.endswith(".wasm"), path


def wait(page, predicate, arg=None, timeout=15000):
    # Playwright's wait_for_function can use eval, which the actual page CSP blocks.
    start = now()
    while not page.evaluate(predicate, arg):
        if elapsed(start) >= timeout:
            raise AssertionError((predicate, arg))
        page.wait_for_timeout(16)


def wait_for_view(page):
    if "/tizhi/" in page.url:
        wait(page, "document.querySelector('#owner')?.textContent && document.querySelector('#summary')?.textContent")
    else:
        wait(page, """() => document.querySelector('#hard').textContent &&
            document.querySelector('#dan').textContent && document.querySelector('#title').textContent &&
            document.querySelector('#curve svg[aria-valuenow]') && !document.querySelector('main[aria-busy]')""")


def load(page, url):
    start = now()
    response = page.goto(url)
    assert response.ok and page.url == url and page.evaluate("crossOriginIsolated") is False
    for h in ("cross-origin-opener-policy", "cross-origin-embedder-policy"):
        assert h not in response.headers
    wait_for_view(page)
    ms = elapsed(start)
    # The ready time excludes this guard against late worker/network requests.
    page.wait_for_timeout(300)
    return ms


def check_preload(page, log, start, *, cold=True):
    # The first paint must not wait for the worker. Count its traffic only
    # after the last verified response is available in Cache Storage.
    wait(page, """async paths => {
        const cache = await caches.open('osu-star-v5-assets');
        const urls = (await cache.keys()).map(r => new URL(r.url).pathname);
        return paths.every(path => urls.some(url => url.endsWith(path)));
    }""", CATALOG)
    assert page.is_hidden("#catalog-warning")
    rows = log[start:]
    no_models(rows, cold=True)
    requests = paths(rows)
    assets = [p for p in requests if "/model/catalog" in p]
    assert sorted(assets) == (sorted(CATALOG) if cold else []), requests
    assert not any(p.endswith(("worker-total.js", "worker-pool.js")) or "/pp/" in p
                   or "pp-index" in p or "pp-math" in p for p in requests), requests


@contextmanager
def broken_catalog(page, path):
    # Serve truncated HTTP 200 responses until reconnection. This exercises
    # integrity failures without suppressing unrelated browser/HTTP errors.
    attempts = []
    pattern = "**" + path + "*"

    def truncate(route):
        attempts.append(now())
        route.fulfill(body="short")

    page.context.route(pattern, truncate)
    try:
        yield attempts
    finally:
        page.context.unroute(pattern, truncate)


def check_catalog_warning(page, attempts):
    page.locator("#catalog-warning").wait_for()
    assert "谱面目录没下载成功" in page.inner_text("#catalog-warning")
    assert page.is_visible("#catalog-retry")
    assert len(attempts) == 3, attempts
    assert attempts[1] - attempts[0] >= .4 and attempts[2] - attempts[1] >= .9, attempts


def mobile(page):
    page.set_viewport_size({"width": 390, "height": 844})
    page.evaluate("() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok())))")
    sizes = page.evaluate("""() => [innerWidth, innerHeight, document.documentElement.clientWidth, document.documentElement.scrollWidth,
        document.body.scrollWidth, ...[...document.querySelectorAll('dialog[open]')].map(d =>
        document.documentElement.clientWidth + Math.max(0, d.scrollWidth - d.clientWidth))]""")
    assert sizes[:2] == [390, 844] and max(sizes[3:]) <= sizes[2], (page.url, sizes)
    page.set_viewport_size({"width": 1360, "height": 960})
    return sizes[2]


def readout(page):
    # Read full precision via the user-facing diagnostic dialog, not rounded UI text.
    if not page.locator("details.advanced").evaluate("el => el.open"):
        page.locator("details.advanced summary").click()
    page.click("#feedback")
    value = json.loads(page.inner_text("#payload"))
    page.click("#diagnostics [data-close]")
    assert page.inner_text("#star") == f"{value['star_pub']:.2f}"
    assert float(page.inner_text("#raw-dan")) == value["z_dan_pub"]
    if value["mode"] == "single":
        assert float(page.inner_text("#raw-star")) == value["star_pub"]
    return value


def ready(page, rate, source):
    wait(page, """([speed, src]) => {
        const el = id => document.getElementById(id);
        return el('source').textContent === src && el('rate').valueAsNumber === speed &&
          Number(el('rate-num').value) === speed && !document.querySelector('main[aria-busy]') &&
          Number.isFinite(Number(el('star').textContent)) && el('dan').textContent &&
          !/暂无|不可用/.test(el('dan').textContent) &&
          +el('curve').querySelector('svg').getAttribute('aria-valuenow') === speed &&
          (src !== '本地谱面' || (el('hard').textContent && el('segments').querySelector('path[d]')));
    }""", arg=[rate, source])


def drag_files(page, cdp, files):
    # Chromium dispatches trusted dragenter/dragover/drop events from real OS files.
    page.evaluate("window.scrollTo(0,0)")
    data = dict(items=[], files=list(map(str, files)), dragOperationsMask=1)
    for event in ("dragEnter", "dragOver", "drop"):
        if event == "drop":
            assert page.is_visible("#drop")
            start = now()
        cdp.send("Input.dispatchDragEvent", dict(type=event, data=data, x=220, y=165))
    return start


def drop(page, cdp, file):
    start = drag_files(page, cdp, [file])
    title = re.search(r"(?m)^Title:(.+)$", file.read_text(encoding="utf-8-sig")).group(1).strip()
    wait(page, "t => document.querySelector('#title').textContent === t", arg=title)
    ready(page, 1, "本地谱面")
    return elapsed(start)


def slide(page, target):
    slider = page.locator("#rate")
    slider.scroll_into_view_if_needed()
    box = slider.bounding_box()
    thumb = 17
    x = lambda speed: box["x"] + thumb / 2 + (box["width"] - thumb) * (speed - .25) / 3.75
    y = box["y"] + box["height"] / 2
    page.mouse.move(x(float(slider.input_value())), y)
    page.mouse.down()
    page.mouse.move(x(target), y, steps=5)
    page.mouse.up()
    # Fractional DIP rounding can land the native control one tick away.
    delta = round((target - float(slider.input_value())) * 100)
    assert abs(delta) <= 1, (target, slider.input_value())
    if delta:
        slider.press("ArrowRight" if delta > 0 else "ArrowLeft")
    start = now()
    ready(page, target, "本地谱面")
    return elapsed(start)


def verify_windows(page, rows):
    peak = rows[int(rows[0]["hardest"])]
    stamp = lambda ms: f"{int(ms)//60000}:{int(ms)//1000%60:02d}"
    hard = " ".join(page.inner_text("#hard").split())
    assert hard == (f"最难段落 {stamp(peak['start_ms'])} – {stamp(peak['end_ms'])} "
                    f"{float(peak['star_pub']):.2f} ★"), hard
    assert "10 秒" in page.inner_text("#slice-note")
    count = sum(r["sparse"] == "0" for r in rows)
    svg = page.locator("#segments svg")
    assert int(svg.get_attribute("aria-valuemax")) == count
    assert svg.locator("path[fill^='url']").get_attribute("d").count("M") == count
    assert svg.locator("path[stroke][d]").count() == 1
    page.click("#in")
    assert page.inner_text("#scale") == "2×"
    page.click("#out")


def legacy(page, log):
    assert not any(LEGACY.search(p) for p in paths(log))
    results = {}
    for model, target in [("v4", "v4.json"), ("v3", "v3.json"),
                          ("P1h", "encoder.onnx"), ("CNN36", "cnn36.onnx")]:
        page.select_option("#legacy", model)
        n = len(log)
        start = now()
        page.click("#compare")
        wait(page, "!document.getElementById('compare').disabled", timeout=60000)
        label = page.inner_text("#comparison")
        assert label.startswith(model + " · ") and "★" in label, label
        requests = paths(log[n:])
        assert "/model/" + target in requests, requests
        assert model != "v4" or not any("/ort/" in p or ".onnx" in p for p in requests)
        assert model == "CNN36" or "/model/cnn36.onnx" not in requests
        results[model] = elapsed(start)
    return results


def local_charts(page, log, metrics):
    cdp = page.context.new_cdp_session(page)
    assert page.is_hidden("#dan-info") and page.is_hidden("#raw-readings")
    page.click("#dan-help")
    assert all(key in page.inner_text("#dan-info") for key in ("star_pub", "z_dan_pub"))
    page.click("#dan-help")
    # Capture only this tab's copy request, leaving the system clipboard untouched.
    page.evaluate("""Object.defineProperty(navigator, 'clipboard', {value: {
        writeText: async text => { window.copiedReadings = text; }
    }})""")
    refs = json.loads((DATA / "v5-release-r1/manifest.json").read_bytes())["golden20_references"]
    with (DATA / "v5-wasm-detail-build-r1/eval/abi-g20-m.csv").open(encoding="utf8") as f:
        windows = list(csv.DictReader(f))
    assert not page.is_visible("#personal") and page.is_visible("#cold")
    for index, name in [(11, "11_ln_mid_star.osu"), (5, "05_jack_mid.osu")]:
        ref = refs[index]
        assert ref["file"] == "charts/" + name
        n = len(log)
        ms = drop(page, cdp, GOLDEN / ref["file"])
        # Let any concurrently started summary download finish before counting.
        wait(page, "!document.querySelector('#curve-note').textContent.includes('读取')")
        if index == 11:
            metrics["first_drop"] = traffic(log[n:], ms)
            assert paths(log).count(S17) == 1 and any(p.endswith(".wasm") for p in paths(log))
            no_models(log)
            print("Cold", metrics, paths(log[n:]), flush=True)
        original = readout(page)
        rows = [r for r in windows if r["id"] == f"G{index:02d}"]
        assert original["mode"] == "single" and original["detail_windows"] == len(rows) > 0
        assert abs(original["star_pub"] - ref["s17_star_pub"]) < 1e-5
        assert abs(original["z_dan_pub"] - ref["s17_z_dan_pub"]) < 1e-5
        verify_windows(page, rows)
        if page.inner_text("#stream") == "停止计算" and page.is_visible("#stream"):
            page.click("#stream")
        timings, values = [], []
        for speed in [.75, 1.25, 1.5]:
            timings.append(slide(page, speed))
            result = readout(page)
            assert result["rate"] == speed and result["detail_windows"] > 0
            values.append(result["star_pub"])
        assert 0 < values[0] < original["star_pub"] < values[1] < values[2], values
        page.click("button[data-rate='1']")
        ready(page, 1, "本地谱面")
        invariant = [page.inner_text(s) for s in ("#dan", "#hard")]
        n = len(log)
        if index == 11:
            no_models(log)
        start = now()
        page.check("#dual")
        wait(page, "document.querySelector('#model').textContent.includes('双底模')")
        dual_ms = elapsed(start)
        if index == 11:
            assert paths(log[n:]) == [S29], paths(log[n:])
            metrics["s29"] = traffic(log[n:], dual_ms)
        assert paths(log).count(S29) == 1
        dual = readout(page)
        assert dual["mode"] == "dual" and abs(dual["star_pub"] - ref["dual_star_pub"]) < 1e-5
        assert abs(dual["star_pub"] - (ref["s17_star_pub"] + ref["s29_star_pub"]) / 2) < 1e-5
        assert original["z_dan_pub"] == dual["z_dan_pub"]
        page.click("#copy-readings")
        copied = page.evaluate("window.copiedReadings")
        assert copied == page.inner_text("#raw-readings")
        context, star, dan = copied.splitlines()
        assert "s17" in context and "1.00×" in context
        assert star.startswith("V5 谱面星 (star_pub) = ") and float(star.split()[-1]) == original["star_pub"]
        assert dan.startswith("V5 段位模型分 (z_dan_pub) = ") and float(dan.split()[-1]) == original["z_dan_pub"]
        assert invariant == [page.inner_text(s) for s in ("#dan", "#hard")]
        page.uncheck("#dual")
        ready(page, 1, "本地谱面")
        assert page.inner_text("#star") == f"{original['star_pub']:.2f}"
        metrics[name] = dict(star=original["star_pub"], dual=dual["star_pub"], windows=len(rows),
                             drop_ms=ms, shift_ms=timings, shifted=values)
    metrics["mobile_local"] = mobile(page)
    metrics["legacy_ms"] = legacy(page, log)


def pack_archives():
    # Keep the Golden20 objects, timing and difficulty intact. Distinct metadata
    # gives each variant a unique MD5 and avoids pre-computed catalog hits.
    refs = json.loads((DATA / "v5-release-r1/manifest.json").read_bytes())["golden20_references"]
    names = ["Blue Hour", "Starfall", "Night Drive", "Moonlit Rail", "Polar Echo", "Daybreak"]
    levels = ["Light", "Hard", "LN Horizon", "Insane", "Another", "Overdrive 1.2x"]
    for name, songs in [("City Lights", range(4)), ("Polar Echo", [4]), ("Daybreak", [5])]:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
            for song in songs:
                for i, idx in enumerate([0, 13, 11, 5, 2, 6] if song < 4 else [10, 3, 1]):
                    text = (GOLDEN / refs[idx]["file"]).read_text(encoding="utf-8-sig")
                    creator = ["Rin", "Mica", "Kairo", "Aoi", "Aster", "Noa"][song]
                    meta = (f"[Metadata]\nTitle:{names[song]}\nArtist:Luma\nCreator:{creator}\n"
                            f"Version:{levels[i]}\nBeatmapSetID:{900000+song}\n\n")
                    z.writestr(f"{song}-{i}.osu", re.sub(r"(?ms)^\[Metadata\]\n.+?(?=^\[)", meta, text, count=1))
        yield name + ".osz", base64.b64encode(buf.getvalue()).decode()


def pack_preview(page, name):
    if os.environ.get("V5_UNRANKED_SCREENSHOT_ONLY") == "1":
        return
    folder = PREVIEW / "web"
    folder.mkdir(parents=True, exist_ok=True)
    page.mouse.move(2, 2)
    page.evaluate("document.activeElement.blur(); window.scrollTo(0,0)")
    page.evaluate("() => document.fonts.ready.then(() => new Promise(ok => requestAnimationFrame(() => ok())))")
    page.screenshot(path=folder / f"v5-pack-{name}.png", animations="disabled")


def pack_switcher(page, base, screenshots=False):
    page.emulate_media(color_scheme="dark")
    load(page, base + "/")
    assert page.is_hidden("#pack")
    page.set_viewport_size({"width": 1360, "height": 600})
    page.evaluate("window.scrollTo(0,document.body.scrollHeight)")
    # Exercise the File fallback of the drop handler without writing fixtures.
    page.evaluate("""files => {
        const dt = new DataTransfer();
        for (const [name, data] of files) {
            const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
            dt.items.add(new File([bytes], name, {type:"application/zip"}));
        }
        for (const event of ["dragover", "drop"])
            document.dispatchEvent(new DragEvent(event, {dataTransfer:dt, bubbles:true, cancelable:true}));
    }""", list(pack_archives()))
    rows = page.locator("#diff-tabs > button:visible")
    active = page.locator("#diff-tabs > button[aria-pressed=true]")
    batch = page.locator("#pack-batch")
    indices = lambda: rows.evaluate_all("buttons => buttons.map(b => +b.dataset.index)")
    done = lambda: page.locator("#diff-tabs > button[data-star]").count()
    page.locator("#pack-body").wait_for()
    ready(page, 1, "本地谱面")
    assert page.locator("#pack").evaluate("el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight")
    page.set_viewport_size({"width": 1360, "height": 960})
    assert page.inner_text("#pack-title") and indices() == list(range(30))
    assert re.search(r"1\s*/\s*30", page.inner_text("#pack-position"))
    assert done() == 1 and "停止" not in batch.inner_text()
    assert page.locator("#diff-tabs [data-pending]").count() == 0
    assert rows.last.locator(".pack-stars").inner_text() == "点此算星"
    assert page.locator("#pack-groups button").count() == 4
    page.locator("#pack-groups button").filter(has_text="Daybreak").click()
    assert indices() == [27, 28, 29]
    page.locator("#pack-groups button").first.click()
    page.fill("#pack-search", "ln")
    assert indices() == [2, 8, 14, 20, 26, 29]
    page.fill("#pack-search", "1.2")
    assert indices() == [5, 11, 17, 23]
    page.fill("#pack-search", "Mica")
    assert indices() == list(range(6, 12))
    before = page.input_value("#diff")
    page.press("#pack-search", "ArrowRight")
    assert page.input_value("#diff") == before
    page.fill("#pack-search", "no matching chart")
    assert not indices() and page.is_disabled("#pack-prev") and page.is_disabled("#pack-next")
    page.click("#pack-empty button")
    assert indices() == list(range(30)) and page.input_value("#diff") == before

    # The last queue item must get its detail windows before the batch catches
    # up. Stop and resume while preserving that foreground result.
    batch.click()
    assert "停止" in batch.inner_text()
    rows.last.click()
    ready(page, 1, "本地谱面")
    assert page.inner_text("#title") == "Daybreak" and active.get_attribute("data-star")
    at_priority = done()
    assert 1 < at_priority < 30, at_priority
    batch.click()
    assert "停止" not in batch.inner_text()
    stopped = done()
    assert at_priority <= stopped < 30
    page.click("#pack-next")
    assert active.get_attribute("data-index") == "0"
    page.click("#pack-prev")
    assert active.get_attribute("data-index") == "29"
    for key, idx in [("ArrowRight", 0), ("ArrowLeft", 29), ("]", 0), ("[", 29)]:
        page.keyboard.press(key)
        assert active.get_attribute("data-index") == str(idx)
    assert done() == stopped
    batch.click()
    wait(page, "document.querySelectorAll('#diff-tabs > button[data-star]').length === 30", timeout=60000)
    assert re.search(r"30\s*/\s*30", page.inner_text("#progress"))
    for option in ["asc", "desc"]:
        page.select_option("#pack-sort", option)
        stars = rows.evaluate_all("a => a.map(b => +b.dataset.star)")
        assert len(set(stars)) > 5 and stars == sorted(stars, reverse=option == "desc")
    page.select_option("#pack-sort", "original")
    assert indices() == list(range(30))

    rows.nth(3).click()
    ready(page, 1, "本地谱面")
    page.press("#rate", "ArrowRight")
    ready(page, 1.01, "本地谱面")
    assert active.get_attribute("data-index") == "3"
    page.click("button[data-rate='1.25']")
    ready(page, 1.25, "本地谱面")
    page.click("details.advanced summary")
    page.check("#dual")
    wait(page, "document.querySelector('#model').textContent.includes('双底模')")
    # The diagnostics panel is collapsed on return. innerText there is empty.
    snapshot = lambda: [page.text_content(key) for key in ("#star", "#hard", "#dual-result")]
    cached = snapshot()
    page.click("details.advanced summary")
    page.click("#pack-prev")
    ready(page, 1, "本地谱面")
    assert "LN Horizon" in page.inner_text("#difficulty")
    page.click("#pack-next")
    assert page.is_checked("#dual") and page.input_value("#rate") == "1.25"
    assert snapshot() == cached
    page.click("#pack-prev")
    ready(page, 1, "本地谱面")
    page.click("#manual")
    page.fill(".accuracy", "96.32")
    page.click("#save")
    page.locator("#manual-dialog").wait_for(state="hidden")
    page.locator("#personal").wait_for()
    page.select_option("#pack-sort", "acc")
    def pack_acc():
        accs = rows.locator(".pack-acc").all_text_contents()
        return [float(re.search(r"([\d.]+)%", s)[1]) for s in accs]

    values = pack_acc()
    assert len(values) == 30 and len(set(values)) > 1 and values == sorted(values, reverse=True)
    assert active.locator(".pack-acc").inner_text() == "ACC " + page.inner_text("#prediction")
    stars = active.get_attribute("data-star")
    page.click("#acc-lazer")
    converted = pack_acc()
    assert converted == sorted(converted, reverse=True) and converted != values
    assert active.get_attribute("data-star") == stars
    assert active.locator(".pack-acc").inner_text() == "ACC " + page.inner_text("#prediction")
    page.click("#acc-stable")
    assert pack_acc() == values and active.get_attribute("data-index") == "2"
    assert page.is_disabled("#acc-peak") and "当前即巅峰" in page.inner_text("#acc-basis-note")
    pp = page.context.new_page()
    pp.goto(base + "/pp/")
    pp.locator("#pp-basis").wait_for()
    assert pp.is_disabled("button[data-basis=peak]") and "当前即巅峰" in pp.inner_text("#pp-basis-note")
    journal = page.context.new_page()
    load(journal, base + "/tizhi/")
    journal.click("#cal-toggle")
    journal.click("#cal-slider")
    journal.fill("#cal-offset", "-0.6")
    journal.click("#cal-apply")
    page.locator("#acc-peak:enabled").wait_for()
    pp.locator("button[data-basis=peak]:enabled").wait_for()
    lower = pack_acc()
    assert lower != values and lower == sorted(lower, reverse=True)
    page.click("#acc-peak")
    assert pack_acc() == values and active.get_attribute("data-index") == "2"
    page.click("#acc-current")
    assert pack_acc() == lower
    journal.click("#cal-reset")
    page.locator("#acc-peak:disabled").wait_for()
    assert pack_acc() == values
    pp.locator("button[data-basis=peak]:disabled").wait_for()
    journal.close()
    pp.close()
    page.bring_to_front()
    page.select_option("#pack-sort", "original")
    assert active.get_attribute("data-index") == "2"
    page.click("#pack-toggle")
    assert page.is_hidden("#pack-body") and page.is_visible("#pack-next")
    page.click("#pack-next")
    page.click("#pack-prev")
    ready(page, 1, "本地谱面")
    page.click("#pack-toggle")
    # A background curve interrupted by switching resumes only its missing rates.
    wait(page, "document.getElementById('curve-note').textContent.includes('已计算 76 个倍速')", timeout=60000)
    if screenshots:
        pack_preview(page, "desktop-dark")
        page.click("#theme")
        wait(page, "document.documentElement.dataset.theme === 'light'")
        pack_preview(page, "desktop-light")
        page.click("#theme")
    page.set_viewport_size({"width": 390, "height": 844})
    page.evaluate("() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok())))")
    if page.is_hidden("#pack-body"):
        page.click("#pack-toggle")
    overflow = "() => Math.max(document.body.scrollWidth, document.documentElement.scrollWidth) - document.documentElement.clientWidth"
    assert page.evaluate(overflow) == 0
    if screenshots:
        pack_preview(page, "mobile-dark")
    rows.nth(4).click()
    ready(page, 1, "本地谱面")
    assert "Another" in page.inner_text("#difficulty")
    assert page.is_hidden("#pack-body") and page.evaluate(overflow) == 0
    wait(page, """() => {
        const card = document.querySelector('.cover').getBoundingClientRect();
        const bar = document.querySelector('#pack-toggle').getBoundingClientRect();
        return bar.top >= 0 && card.top >= bar.bottom-1 && card.bottom <= innerHeight;
    }""")
    page.click("#pack-toggle")
    assert page.is_visible("#pack-body") and page.evaluate(overflow) == 0

    # Also cover a trusted CDP drop of twenty independent OS files on mobile.
    cdp = page.context.new_cdp_session(page)
    drag_files(page, cdp, sorted((GOLDEN / "charts").glob("*.osu")))
    wait(page, "document.querySelector('#diff').options.length === 20")
    ready(page, 1, "本地谱面")
    assert page.is_visible("#pack-toggle") and page.is_hidden("#pack-body")
    page.click("#pack-toggle")
    assert rows.count() == 20 and page.evaluate(overflow) == 0

    # Re-import the very same MD5s via webkitdirectory. Reusing cached ratings
    # must not reuse the paths from the previous flat list of files.
    page.set_input_files("#folders", str(GOLDEN / "charts"))
    wait(page, "document.querySelector('#pack-title').textContent.includes('charts')")
    ready(page, 1, "本地谱面")
    assert page.locator("#diff option").count() == 20 and page.evaluate(overflow) == 0
    return dict(archives=3, charts=30, priority_at=at_priority, stopped_at=stopped,
                files=20, folder=20, mobile_overflow=0)


def catalog_records():
    # Decode the original W8 table independently of the JS reader.
    data = gzip.decompress((MODEL / "catalog/lookup.bin.gz").read_bytes())
    assert struct.unpack_from("<4sII", data) == (b"V5L1", 22668, 7)
    assert list(struct.unpack_from("<7d", data, 44)) == GRID
    return {r[0]: r for r in struct.iter_unpack("<I16sBB11f7H", data[100:])}


def choose(page, query, difficulty):
    start = now()
    page.fill("#search", query)
    item = page.locator("#results button").filter(has_text="[" + difficulty + "]").first
    item.wait_for()
    search_ms = elapsed(start)
    start = now()
    item.click()
    ready(page, 1, "离线目录")
    assert difficulty in page.inner_text("#difficulty")
    assert "7 档" in page.inner_text("#curve-note")
    anchors = page.locator("#curve [data-anchors] circle")
    assert anchors.evaluate_all("a => a.map(c => +c.dataset.rate)") == GRID
    assert page.locator("#curve path[stroke]").get_attribute("d").count("L") == 6
    assert page.locator("#segments svg").get_attribute("aria-valuenow") is None
    assert page.locator("#dual").is_disabled() and page.locator("#compare").is_disabled()
    assert page.locator(".dan #dan").is_visible() and "段位" not in page.inner_text(".public")
    assert "97 张段位参考谱" in page.inner_text(".dan")
    return [search_ms, elapsed(start)]


def searches(page, log, metrics):
    records = catalog_records()
    cases = [("Blue Zenith", "FOUR DIMENSIONS", 697605),
             ("Galaxy Collapse", "Cataclysmic Hypernova", 992512),
             ("1044345", "Delete Upon Download", 1044345),
             ("https://osu.ppy.sh/beatmapsets/63089#mania/193127", "4K HD", 193127)]
    timings = []
    for query, diff, bid in cases:
        before = len(log)
        timings.append(choose(page, query, diff))
        assert before == len(log), paths(log[before:])
        r = records[bid]
        initial = readout(page)
        assert initial["star_pub"] == r[4] and initial["z_dan_pub"] == r[8]
        assert initial["detail_windows"] == 0 and initial["mode"] == "single"
        assert "离线目录" in page.inner_text("#model")
        if bid == 1044345:
            assert initial["star_pub"] == 0 and "物件数为 0" in page.inner_text("#status")
    metrics["find_select_ms"] = timings
    n = len(log)
    public = page.inner_text("#star")
    for group in ["ln", "reformSingles", "reform"]:
        page.select_option("#dan-group", group)
        assert page.inner_text("#star") == public
        assert re.search("LN" if group == "ln" else "REFORM", page.inner_text("#dan"))
    page.locator("#curve svg").press("Home")
    for i, speed in enumerate(GRID):
        if i:
            page.locator("#curve svg").press("ArrowRight")
        ready(page, speed, "离线目录")
        value = readout(page)
        assert abs(value["star_pub"] - r[15 + i] / 1000) < .000501
        assert value["rate"] == speed and math.isfinite(value["z_dan_pub"])
    assert paths(log[n:]) == [f"/js/v5/model/catalog/by-md5/{r[1].hex()[0]}.bin.gz"], paths(log[n:])
    metrics["shared_shard"] = log[-1]["file"]
    page.click("button[data-rate='1']")
    ready(page, 1, "离线目录")


def check_profile(page, count):
    page.locator("#personal").wait_for()
    assert not page.is_visible("#cold")
    acc = float(page.inner_text("#prediction").rstrip("%"))
    assert 0 <= acc <= 100 and "96%" in page.inner_text("#gap")
    assert "样本少" in page.inner_text("#confidence") and f"{count} 局" in page.inner_text("#warnings")
    if acc < 88:
        assert "88%" in page.inner_text("#warnings") and "参考性" in page.inner_text("#warnings")
    assert page.locator("#impacts .impact span").all_text_contents() == ["长条", "常规多押叠", "四连振指", "技巧"]
    deltas = page.locator("#impacts b").all_text_contents()
    assert len(deltas) == 8 and all(d in ("+微量", "-微量") or math.isfinite(float(d.rstrip("★"))) for d in deltas)
    assert not re.search("键型百分比|独立分项星", page.inner_text("body"))
    return acc


def check_export(download, count):
    assert download.suggested_filename == "profile.json"
    raw = download.path().read_text(encoding="utf-8")
    payload = json.loads(raw)
    assert set(payload) == {"schema", "version", "paramsVersion", "player", "peakStarPub", "peakMonth"}
    assert math.isfinite(payload["peakStarPub"]) and payload["peakStarPub"] >= 0
    assert re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", payload["peakMonth"])
    assert (payload["schema"], payload["version"]) == ("osu-star-v5-profile", 1)
    assert payload["paramsVersion"] == json.loads((MODEL / "frozen_v5_plugin_params.json").read_bytes())["version"]
    params = payload["player"]
    assert set(params) == {"theta", "beta", "u", "cov6", "n", "nodes"}
    assert params["n"] == count and 1 <= params["nodes"] <= count
    assert len(params["u"]) == 4 and len(params["cov6"]) == 36
    assert all(math.isfinite(v) for v in [params["theta"], params["beta"], *params["u"], *params["cov6"]])
    assert not re.search(r'"[a-f0-9]{32,}"|md5|railgun|zenith|manual:|"acc"|"plays"|"name"|V5-Tester', raw, re.I)
    return payload


def scores_import(page, log, *, recover_at=None):
    # Independent cold path through the real scores.db parser, with a named
    # synthetic owner. Neither the input nor the exported profile is saved here.
    def field(s):
        return bytes((11, len(s))) + s.encode("ascii")

    md5 = catalog_records()[193127][1].hex()
    mods = [0, 64]  # NM and DT, same 422-object map
    if recover_at:
        # The 2-judgement play must never be included, even before the retry.
        mods.append(0)
    data = bytearray(struct.pack("<ii", 20250101, 1) + field(md5) + struct.pack("<i", len(mods)))
    for i, mod in enumerate(mods):
        data += struct.pack("<Bi", 3, 20201101) + field(md5) + field("V5-Tester") + field(f"{i+1:032x}")
        counts = (400, 10, 0, 0, 12, 0) if i < 2 else (2, 0, 0, 0, 0, 0)
        data += struct.pack("<6HiHBiBqiq", *counts, 912345, 100, 0, mod, 0,
                            638900000000000000 + i * 864000000000, -1, 0)
    n = len(log)
    start = now()
    sample = dict(name="scores.db", mimeType="application/octet-stream", buffer=bytes(data))
    if recover_at:
        with broken_catalog(page, CATALOG[2]) as attempts:
            load(page, recover_at + "/tizhi/")
            check_catalog_warning(page, attempts)
            n, start = len(log), now()
            page.set_input_files("#history-files", sample)
            wait(page, "document.querySelector('#summary').textContent.includes('待匹配 3 局')")
            assert page.is_disabled("#tosu") and "已匹配 0 局" in page.inner_text("#summary")
            assert page.inner_text("#rows").count("待匹配") == 3
            assert "谱面目录没下载成功" in page.inner_text("#status")
            assert "不用再导入" in page.inner_text("#status")
            assert "缺原谱" not in page.inner_text("#starter-title")
        page.click("#retry")
    else:
        page.set_input_files("#history-files", sample)
    wait(page, "document.querySelector('#summary').textContent.includes('已匹配 2 局')")
    if recover_at:
        page.locator("#catalog-warning").wait_for(state="hidden")
        assert "未完局 1 局" in page.inner_text("#summary") and page.is_hidden("#retry")
        assert page.inner_text("#rows").count("未完局") == 1
    # The summary paints before the separate five-skill assets finish loading.
    # Keep timing the import, but account for every completed response.
    import_ms = elapsed(start)
    wait(page, "document.querySelectorAll('#dan5-cards .dan5-card').length === 5")
    assert page.is_visible("#dan5") and page.is_hidden("#dan5-error")
    measured = traffic(log[n:], import_ms)
    assert page.inner_text("#name") == "V5-Tester"
    assert "1.50×" in page.inner_text("#rows") and "1.00×" in page.inner_text("#rows")
    shards = [p for p in paths(log[n:]) if "/by-md5/" in p]
    assert sorted(shards) == [f"/js/v5/model/catalog/by-md5/{c}.bin.gz" for c in "0123456789abcdef"], shards
    assert not any(md5 in p for p in paths(log[n:]))
    with page.expect_download() as pending:
        page.click("#tosu")
    check_export(pending.value, 2)
    no_models(log[n:], cold=True)
    return measured


def realm_import(page, base, log):
    # The Realm bridge must remain lazy even after a successful stable import.
    modules = ["/tizhi/js/realm-v5-adapter.mjs", "/tizhi/js/realm-reader.mjs"]
    start = len(log)
    load(page, base + "/tizhi/")
    assert not set(paths(log[start:])).intersection(modules)
    n = len(log)

    def select(data):
        page.set_input_files("#local-files", dict(name="client.realm",
                             mimeType="application/octet-stream", buffer=data))

    select(bytes(24))
    wait(page, "document.querySelector('#status').textContent.includes('损坏')")
    assert page.is_disabled("#tosu") and page.is_visible("#starter")
    assert [p for p in paths(log[n:]) if p in modules] == modules
    result = {"lazy": True, "invalid_rejected": True}

    # When the optional SDK fixture is installed, also exercise a complete
    # import, account selection and the inactivity reminder in this browser.
    fixture = DATA / "lazer-realm-wasm-r1/fixtures/standard.realm"
    if fixture.is_file():
        select(fixture.read_bytes())
        page.click("#choose-none")
        page.locator('#players input[value="V5 fixture"]').check()
        assert page.locator("#players input:checked").count() == 1
        page.click("#choose-confirm")
        wait(page, "document.querySelector('#summary').textContent.includes('已匹配 3 局')")
        assert page.inner_text("#name") == "V5 fixture"
        assert page.inner_text("#sources .lazer-counts") == "lazer 换算 3 局"
        assert "久未游玩" in page.inner_text("#cal-title")
        assert page.inner_text("#level") == "3.35"
        assert page.is_enabled("#tosu")
        result["matched"] = 3
    return result


def unranked(page, base, log, screenshot):
    # Exercise the real webkitdirectory input even on browsers with the
    # File System Access API. The latter must never see an AppData selection.
    refs = json.loads((DATA / "v5-release-r1/manifest.json").read_bytes())["golden20_references"]
    charts = {i: (GOLDEN / refs[i]["file"]).read_bytes() for i in (0, 5, 11, 13)}
    md5 = {i: hashlib.md5(data).hexdigest() for i, data in charts.items()}
    sha = hashlib.sha256(charts[0]).hexdigest()
    requests = []
    page.context.on("request", lambda req: requests.append((req.method, req.url)))
    page.emulate_media(color_scheme="dark")
    page.add_init_script("""
        window.folderPicks = [];
        window.showDirectoryPicker = async options => {
            window.folderPicks.push(options.mode);
            throw new DOMException("Blocked directory", "AbortError");
        };
    """)
    load(page, base + "/tizhi/")

    def choose(directory):
        assert "绝不上传" in page.inner_text("#unranked-privacy")
        with page.expect_file_chooser() as picking:
            page.click("#unranked-choose")
        assert picking.value.element.get_attribute("id") == "unranked-files"
        assert picking.value.element.get_attribute("webkitdirectory") is not None
        assert page.evaluate("window.folderPicks") == []
        picking.value.set_files(str(directory), timeout=15000)
        page.locator("#unranked-progress[data-phase=done], #unranked-error:not([hidden])").wait_for(timeout=60000)
        assert page.is_hidden("#unranked-error"), page.inner_text("#unranked-error")

    for cached in (False, True):
        assert page.is_hidden("#unranked-guide") and page.is_disabled("#tosu")
        page.click("#unranked-summary")
        page.locator("#unranked-progress").wait_for(state="attached")
        assert page.is_checked("#unranked-pending")
        page.check("#unranked-all")
        assert page.evaluate("window.folderPicks") == []
        n = len(log)
        with tempfile.TemporaryDirectory(prefix="v5-folder-") as tmp:
            root = Path(tmp) / "files"
            folder = root / sha[:2] / sha[0]
            folder.mkdir(parents=True)
            (folder / sha).write_bytes(charts[0])
            (folder / (sha[:2] + "0" * 62)).write_bytes(bytes(2048))
            choose(root)
        assert page.inner_text("#unranked-found") == "1"
        assert page.inner_text("#unranked-cached") == str(int(cached))
        count = int(not cached)
        assert page.inner_text("#unranked-computed") == f"{count} / {count}"
        assert page.is_visible("#starter") and page.is_disabled("#tosu")
        assert paths(log[n:]).count(S17) == count
        load(page, base + "/tizhi/")

    # Mix an official chart, a cached one and four pending (MD5,rate) pairs.
    # Split judgement counts are unnecessary for these imported legacy plays.
    main = page.context.new_page()
    load(main, base + "/")
    scores = []
    for i, rate in [(None, 1), (0, 1), (13, 1), (11, 1), (5, 1), (11, 1.17)]:
        if i is None:
            digest, total = catalog_records()[193127][1].hex(), 422
        else:
            digest = md5[i]
            total = len(charts[i].split(b"[HitObjects]")[1].strip().splitlines())
        good = total * (5 + 2 * len(scores)) // 100
        scores.append(dict(mode=3, keys=4, username="V5-Tester", md5=digest, is_legacy=True,
                           at=1735689600000 + len(scores) * 16 * 86400000, rate=rate,
                           statistics=dict(perfect=total - good, good=good)))
    page.set_input_files("#local-files", dict(name="scores.json", mimeType="application/json",
                                              buffer=json.dumps(scores).encode()))
    wait(page, "document.querySelector('#summary').textContent.includes('待匹配 4 局')")
    assert "已匹配 2 局" in page.inner_text("#summary")
    assert page.is_visible("#unranked-guide") and "还有 4 局" in page.inner_text("#unranked-guide")
    assert page.is_visible("#unranked-banner") and page.inner_text("#unranked-count") == "4"
    wait(main, "document.querySelector('#owner').textContent.includes('已匹配 2 / 6 局')")
    pp = page.context.new_page()
    pp.goto(base + "/pp/")
    pp.locator("#unranked-reminder").wait_for()
    assert pp.inner_text("#unranked-count") == "4"
    link = pp.locator("#unranked-reminder a")
    assert link.get_attribute("href") == "../tizhi/#unranked"
    direct = page.context.new_page()
    load(direct, link.evaluate("a => a.href"))
    direct.locator("#unranked[open] #unranked-choose:enabled").wait_for()
    assert direct.is_checked("#unranked-pending")
    direct.close()
    page.bring_to_front()
    page.click("#unranked-summary")
    page.check("#unranked-all")
    page.click("#unranked-summary")
    page.click("#unranked-start")
    page.locator("#unranked[open] #unranked-choose:focus").wait_for()
    assert page.is_checked("#unranked-pending")
    choose(GOLDEN / "charts")
    wait(page, "document.querySelector('#summary').textContent.includes('已匹配 6 局')")
    assert page.inner_text("#unranked-computed") == "4 / 4"
    assert page.is_hidden("#unranked-guide") and page.is_hidden("#retry")
    assert page.is_hidden("#unranked-banner")
    pp.locator("#unranked-reminder").wait_for(state="hidden")
    assert all(s in page.inner_text("#sources") for s in ("官方目录 1 局", "本地 Unranked 实算 5 局"))
    assert page.locator("#rows .record").count() == 6 and "1.17×" in page.inner_text("#rows")
    assert page.locator("#trend svg circle").count() >= 2 and float(page.inner_text("#level")) > 0
    assert page.locator("#affinity-bars b").count() == 4 and "久未游玩" in page.inner_text("#cal-title")
    wait(main, "document.querySelector('#owner').textContent.includes('已匹配 6 / 6 局')")
    assert main.is_visible("#personal") and "%" in main.inner_text("#prediction")
    ratings = main.evaluate("""async () => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open("osu-star-v5-local"));
        try {
            const store = db.transaction("ratings").objectStore("ratings");
            const [keys, values] = await Promise.all([read(store.getAllKeys()), read(store.getAll())]);
            return Object.fromEntries(keys.map((key,i) => [String(key), values[i]]));
        } finally { db.close(); }
    }""")
    for i, digest in md5.items():
        row = ratings["v5-s17:" + digest + ":1"]
        assert row["screened"] and row["n_obj"] > 0 and row["title"]
        assert abs(row["star_pub"] - refs[i]["s17_star_pub"]) < 1e-5
        out11 = [*row["v"], *(row[k] for k in ("star_pub", "star_hm", "star_nat", "z_dan", "z_dan_pub", "s", "g"))]
        assert len(out11) == 11 and all(map(math.isfinite, out11))
    assert ratings["v5-s17:" + md5[11] + ":1.17"]["star_pub"] > refs[11]["s17_star_pub"]
    assert not re.search("V5-Tester|webkitRelativePath|replayFile|packPath", json.dumps(ratings))
    assert all(method == "GET" and url.startswith(base + "/") and
               not any(x in url for x in [sha, *md5.values(), "V5-Tester", "scores.json"])
               for method, url in requests if url.startswith(("https:", "http:"))), requests
    with page.expect_download() as pending:
        page.click("#tosu")
    exported = check_export(pending.value, 6)
    main.click("#edit")
    with main.expect_download() as pending:
        main.click("#export")
    assert check_export(pending.value, 6) == exported
    main.click("#profile [data-close]")
    mobile(page)
    if screenshot:
        folder = PREVIEW / "web"
        folder.mkdir(parents=True, exist_ok=True)
        page.bring_to_front()
        page.mouse.move(2, 2)
        page.evaluate("document.activeElement.blur(); window.scrollTo(0,0)")
        page.evaluate("() => document.fonts.ready.then(() => new Promise(ok => requestAnimationFrame(() => ok())))")
        page.screenshot(path=folder / "tizhi-unranked-dark.png", full_page=True, animations="disabled")
    before = main.inner_text("#prediction")
    page.click("#cal-toggle")
    page.click("#cal-slider")
    page.fill("#cal-offset", "-0.35")
    page.click("#cal-apply")
    page.locator("#cal-reset").wait_for()
    wait(main, "old => document.querySelector('#prediction').textContent !== old", before)
    with page.expect_download() as pending:
        page.click("#tosu")
    adjusted = check_export(pending.value, 6)["player"]
    assert adjusted["theta"] < exported["player"]["theta"] and adjusted["u"] == exported["player"]["u"]
    return dict(precomputed=1, cache_hits=1, new_ratings=4, matched=6, export_n=exported["player"]["n"])


def bookmarks(page, base):
    suffix = "?via=old%20preview&n=2#retained"
    for folder in ("/", "/tizhi/"):
        target = base + folder
        page.goto(target + "v5.html" + suffix, wait_until="commit")
        page.wait_for_url(target + suffix)
        wait_for_view(page)
        assert page.text_content("#header .version") == "V5"
        assert "V5 预览" not in page.inner_text("body")
        links = page.locator("#header nav a").evaluate_all("""links => links.map(
            a => [a.textContent.trim(), a.getAttribute('href'), a.href])""")
        journal = folder == "/tizhi/"
        assert links == [
            ["谱面评星", "../" if journal else "./", base + "/"],
            ["四轨手记", "./" if journal else "./tizhi/", base + "/tizhi/"],
            ["PP 推荐", "../pp/" if journal else "./pp/", base + "/pp/"],
        ], links
        assert not page.locator('a[href*="v5.html"], a[href^="/"]').count()
        container = "footer" if journal else ".advanced"
        rollback = page.locator(container + ' a[href="./legacy.html"]')
        assert rollback.evaluate("a => a.href") == target + "legacy.html"
        assert page.request.get(target + "legacy.html").status == 200
    page.locator('.ingest a[href="../#manual"]').click()
    page.locator("#manual-dialog").wait_for()
    wait_for_view(page)
    assert page.url == base + "/#manual"


def search_retry(page, base, log):
    start = len(log)
    with broken_catalog(page, CATALOG[0]) as attempts:
        load(page, base + "/")
        check_catalog_warning(page, attempts)
        page.fill("#search", "Blue Zenith")
        wait(page, "document.querySelector('#results').textContent.includes('谱面目录没下载成功')")
        assert "没找到" not in page.inner_text("#results")
        assert not any(p in CATALOG[1:] for p in paths(log[start:]))
        page.click("#title")
    page.click("#catalog-retry")
    page.locator("#catalog-warning").wait_for(state="hidden")
    check_preload(page, log, start)
    page.click("#search")
    page.locator("#results button").filter(has_text="FOUR DIMENSIONS").first.wait_for()


def manual_and_rate_retry(page, base):
    with broken_catalog(page, CATALOG[2]) as attempts:
        load(page, base + "/")
        check_catalog_warning(page, attempts)
        page.click("#manual")
        page.fill("#entry-search", "Blue Zenith")
        wait(page, "document.querySelector('#entry-results').textContent.includes('谱面目录没下载成功')")
        assert "没找到" not in page.inner_text("#entry-results")
    page.locator("#entry-results button").filter(has_text="重新搜索").click()
    page.locator("#entry-results button").filter(has_text="FOUR DIMENSIONS").first.wait_for()
    assert page.is_hidden("#catalog-warning")
    page.keyboard.press("Escape")
    choose(page, "Blue Zenith", "FOUR DIMENSIONS")
    with broken_catalog(page, "/js/v5/model/catalog/by-md5/") as attempts:
        page.click("button[data-rate='1.5']")
        page.locator("#rate-retry").wait_for()
        assert len(attempts) == 3 and "谱面目录没下载成功" in page.inner_text("#status")
    page.click("#rate-retry")
    ready(page, 1.5, "离线目录")
    assert not page.is_visible("#rate-retry")


def realm_catalog_retry(page, base):
    # Mirror the reported 0/199 with only a synthetic Realm. The 99 custom
    # speeds must remain pending even after the 100 Ranked plays recover.
    db = subprocess.check_output(["node", "--input-type=module", "-e", """
        import {scoreRealm} from './realm-fixture.mjs';
        const rows = Array.from({length:199}, (_,time) => ({time, mods:JSON.stringify(
            time < 99 ? [{acronym:'DT', settings:{speed_change:1.1}}] : [])}));
        process.stdout.write(Buffer.from(await scoreRealm(rows).arrayBuffer()));
    """], cwd=Path(__file__).resolve().parent, creationflags=subprocess.CREATE_NO_WINDOW)
    with broken_catalog(page, CATALOG[1]) as attempts:
        load(page, base + "/tizhi/")
        check_catalog_warning(page, attempts)
        page.set_input_files("#local-files", dict(name="client.realm", mimeType="application/octet-stream", buffer=db))
        wait(page, "document.querySelector('#status').textContent.includes('0 / 199')")
        status = page.inner_text("#status")
        assert "谱面目录没下载成功" in status and "不用再导入" in status, status
        assert "待补原谱" not in status and "缺原谱" not in page.inner_text("#starter-title")
        # On a cold page the journal module is loaded after the status line.
        page.locator("#retry").wait_for()
        mobile(page)
    page.click("#status button")
    wait(page, "document.querySelector('#status').textContent.includes('100 / 199')")
    assert "99 局改速" in page.inner_text("#status")
    assert "没下载成功" not in page.inner_text("#status") and page.is_hidden("#catalog-warning")
    assert "待匹配 99 局" in page.inner_text("#summary")
    page.locator("#dan5-cards .dan5-card").nth(4).wait_for()


def automatic_retry(page, base, log):
    start, attempts = len(log), []

    def fail_once(route):
        attempts.append(now())
        if len(attempts) == 1:
            route.fulfill(body="short")
        else:
            route.continue_()

    page.context.route("**" + CATALOG[2] + "*", fail_once)
    load(page, base + "/")
    check_preload(page, log, start)
    assert len(attempts) == 2 and attempts[1] - attempts[0] >= .4, attempts
    choose(page, "Blue Zenith", "FOUR DIMENSIONS")


def sweep(page, log):
    # Load the two common tables, then physically disconnect the browser from
    # the network for all 22,668 curve, public-star and experimental-dan reads.
    resident = page.evaluate_handle("""async () => {
        const {createV5Catalog} = await import('./js/v5/catalog.js');
        const {estimateDan} = await import('./js/v5/dan-scale.js');
        const refs = await (await fetch('./js/v5/model/dan-references-v5.json')).json();
        const catalog = createV5Catalog();
        const charts = await catalog.search('', {limit:Infinity});
        return {catalog, charts, refs, estimateDan};
    }""")
    page.context.set_offline(True)
    try:
        n = len(log)
        start = now()
        count = resident.evaluate("""async ({catalog, charts, refs, estimateDan}, grid) => {
            const readings = await catalog.lookupMany(charts);
            const md5s = new Set();
            for (const [i,chart] of charts.entries()) {
                const r = readings[i], points = await catalog.curve(chart.md5);
                if (r?.star_pub !== chart.star_pub || !estimateDan(r, refs)?.label ||
                    points.length !== grid.length || points.some((p,j) =>
                    p.rate !== grid[j] || !Number.isFinite(p.star_pub))) throw Error('W8 ' + chart.beatmapId);
                md5s.add(chart.md5);
            }
            return md5s.size;
        }""", GRID)
        ms = elapsed(start)
        assert count == 22668 and n == len(log)
        return dict(count=count, ms=ms, requests=len(log)-n)
    finally:
        page.context.set_offline(False)
        resident.dispose()


def profile(page, journal, base, metrics):
    # Two distinct real catalog maps. The pre-opened second tab must update, too.
    before = readout(page)
    page.click("#manual")
    page.fill(".accuracy", "93.71")
    mobile(page)
    page.click("#save")
    page.locator("#manual-dialog").wait_for(state="hidden")
    check_profile(page, 1)
    wait(journal, "document.querySelectorAll('#rows .record').length === 1")
    page.click("#edit")
    page.click("#shortcut")
    page.fill("#entry-search", "716926")
    page.locator("#entry-results button").filter(has_text="Blue Zenith").first.click()
    page.fill(".accuracy", "96.23")
    page.click("#save")
    page.locator("#manual-dialog").wait_for(state="hidden")
    check_profile(page, 2)
    assert readout(page) == before
    wait(journal, "document.querySelectorAll('#rows .record').length === 2")
    page.reload()
    page.locator("#personal").wait_for()
    ready(page, 1, "示例谱面")
    metrics["acc"] = check_profile(page, 2)
    assert metrics["acc"] < 88 and "88%" in page.inner_text("#warnings")
    assert page.evaluate("""async () => {
        const req = indexedDB.open('osu-star-v5-local');
        const db = await new Promise((resolve,reject) => {
            req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        try {
            const count = db.transaction('plays').objectStore('plays').count();
            return await new Promise(ok => count.onsuccess = () => ok(count.result));
        } finally { db.close(); }
    }""") == 2
    load(journal, base + "/tizhi/")
    wait(journal, "document.querySelector('#summary').textContent.includes('已匹配 2 局')")
    assert "已匹配 2 局" in journal.inner_text("#summary")
    assert "估得还不稳" in journal.inner_text("#level-notes")
    assert set(journal.locator("#rows b").all_inner_texts()) == {"93.71%", "96.23%"}
    with journal.expect_download() as pending:
        journal.click("#tosu")
    exported = check_export(pending.value, 2)
    metrics["export_n"] = exported["player"]["n"]
    choose(page, "1044355", "Act VI. Challenge")
    check_profile(page, 2)
    assert any(x.startswith(("+", "-")) for x in page.locator("#impacts b").all_text_contents())
    metrics["mobile_profile"] = [mobile(p) for p in [page, journal]]
    # Verify the external consumer can reconstruct exactly the same point forecast.
    page.click("#edit")
    with page.expect_download() as pending:
        page.click("#export")
    assert check_export(pending.value, 2) == exported
    page.click("#profile [data-close]")
    params = json.loads((MODEL / "frozen_v5_plugin_params.json").read_bytes())
    chart = catalog_records()[1044355][4:15]
    if not page.is_visible("#method"):
        page.click("details.advanced summary")
    for method in ["P2_prior_gh", "P1_prior"]:
        page.select_option("#method", method)
        expected = page.evaluate("""async ([data, params, chart, method]) => {
            const {importAnonymousProfile, predictAccuracy} = await import('./js/v5/personal-predictor.js');
            return predictAccuracy(importAnonymousProfile(data), chart, {params, method});
        }""", [exported, params, chart, method])
        assert page.inner_text("#prediction") == f"{expected['acc'] * 100:.2f}%"
        assert f"{expected['gap96'] * 100:+.2f}" in page.inner_text("#gap")
        for i, effect in enumerate(expected["impacts"]):
            row = page.locator("#impacts .impact").nth(i)
            for j, value in enumerate([effect["stars"], effect["acc"] * 100]):
                label = row.locator("b").nth(j).inner_text().rstrip("★")
                if 0 < abs(value) < .005:
                    assert label == ("+微量" if value > 0 else "-微量")
                else:
                    assert abs(float(label) - value) <= .005


def g11_benchmark(server, context, repeats=5):
    with context() as ctx:
        page = ctx.new_page()
        load(page, server.base + "/")
        created = []
        page.on("worker", lambda w: created.append(w.url))
        refs = json.loads((DATA / "v5-release-r1/manifest.json").read_bytes())["golden20_references"]
        pack = [refs[i] for i in (11, 5, 0, 3)]
        files = [base64.b64encode((GOLDEN / ref["file"]).read_bytes()).decode() for ref in pack]
        n = len(server.log)
        result = page.evaluate("""async ([files, repeats]) => {
            const {V5WorkerClient} = await import('./js/v5/worker-client.js');
            const decode = data => Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
            const bytes = decode(files[0]);
            const client = new V5WorkerClient();
            const rates = [1, .75, 1.25, .5, 1.5, 1.75, 2];
            const samples = {single: [], curve: [], firstCurve: null, stars: null,
                cores: navigator.hardwareConcurrency, ram: navigator.deviceMemory, sab: typeof SharedArrayBuffer};
            try {
                const {md5} = await client.registerChart('warm', bytes);
                if ((await client.catalogCurve(md5)).length) throw Error('G11 unexpectedly listed');
                await client.infer('warm',1);
                let totals;
                for (let i = -1; i < repeats; ++i) {
                    // Fresh IDs keep the engine warm but force all eight forward passes.
                    const chart = 'single'+i, series = 'curve'+i;
                    await client.registerChart(chart, bytes);
                    await client.registerChart(series, bytes);
                    let start = performance.now();
                    const one = await client.infer(chart,1);
                    const ms = performance.now() - start;
                    const points = [];
                    start = performance.now();
                    const rows = await client.curve(series, rates, {onPoint: p => points.push(p)});
                    const wall = performance.now() - start;
                    if (rows.length !== rates.length || rows.some(({rating,rate}, j) =>
                        rate !== rates[j] || points[j]?.rate !== rate || rating?.source === 'catalog' ||
                        !Number.isFinite(rating?.star_pub)) || rows[0].rating.star_pub !== one.star_pub)
                        throw Error('G11 missing or invalid');
                    const stars = rows.map(p => p.rating.star_pub);
                    totals = rows;
                    if (i < 0) { samples.firstCurve = wall; samples.stars = stars; }
                    else {
                        if (stars.some((v,j) => v !== samples.stars[j])) throw Error('unstable totals');
                        samples.single.push(ms); samples.curve.push(wall);
                    }
                }
                const out11 = r => [r.star_pub, r.star_hm, r.star_nat, r.z_dan, r.z_dan_pub, ...r.v, r.s, r.g];
                for (const {rate, rating} of totals) {
                    const reference = out11(await client.infer('warm', rate));
                    if (out11(rating).some((v,i) => !Number.isFinite(v) || v !== reference[i]))
                        throw Error('Resident and pooled out11 disagree at ' + rate);
                }
                const {charts} = await client.importFiles(files.map((file,i) => ({
                    name: i + '.osu', bytes: decode(file)
                })));
                const batch = await client.batch(charts.map(c => c.chartId));
                if (batch.length !== files.length || batch.some((p,i) => p.chartId !== charts[i].chartId))
                    throw Error('Incorrect pack ordering');
                samples.batch = batch.map(p => p.rating.star_pub);
                return samples;
            } finally { client.close(); }
        }""", [files, repeats])
        requests = paths(server.log[n:])
        assert requests.count(S17) == 1 and S29 not in requests, requests
        assert sum(p.endswith(".wasm") for p in requests) == 1, requests
        assert result["sab"] == "undefined"
        for key in ("single", "curve"):
            result[key] = [round(ms, 2) for ms in result[key]]
            result[key + "_median"] = statistics.median(result[key])
        result["helpers"] = sum(url.endswith("/worker-total.js") for url in created)
        cores, ram = result["cores"] or 0, result.get("ram") or 6
        cap = 2 if ram <= 4 else 8 if ram >= 8 else 4
        expected = min(len(result["stars"]), cores - 1, cap) if cores >= 3 and ram > 2 else 0
        assert result["helpers"] == expected, (created, result)
        assert abs(result["stars"][0] - pack[0]["s17_star_pub"]) < 1e-5
        for star, ref in zip(result["batch"], pack, strict=True):
            assert abs(star - ref["s17_star_pub"]) < 1e-5, (star, ref)
        result["firstCurve"] = round(result["firstCurve"], 2)
        return result


def run_browser(browser, server, screenshots=False):
    errors, metrics = [], {"version": browser.version}
    log, base = server.log, server.base
    start_log = len(log)

    def context():
        ctx = browser.new_context(viewport={"width": 1360, "height": 960}, accept_downloads=True)
        ctx.set_default_timeout(15000)
        ctx.on("page", lambda p: p.on("pageerror", lambda e: errors.append(("pageerror", str(e)))))
        ctx.on("console", lambda m: errors.append(("console", m.text)) if m.type == "error" else None)
        ctx.on("response", lambda r: errors.append((r.status, r.url)) if r.status >= 400 else None)
        ctx.on("requestfailed", lambda r: errors.append((r.failure, r.url)))
        return ctx

    try:
        # Independent cold paths for a local chart, imported scores and catalog browsing.
        cold = context()
        page = cold.new_page()
        ms = load(page, base + "/")
        check_preload(page, log, start_log)
        metrics["v5"] = traffic(log[start_log:], ms)
        metrics["catalog"] = traffic([r for r in log[start_log:] if r["path"] in CATALOG], None)
        metrics["mobile_empty"] = [mobile(page)]
        local_charts(page, log, metrics)
        cold.close()

        n = len(log)
        history = context()
        journal = history.new_page()
        ms = load(journal, base + "/tizhi/")
        check_preload(journal, log, n)
        metrics["tizhi"] = traffic(log[n:], ms)
        assert journal.is_visible("#starter") and journal.is_disabled("#tosu")
        metrics["mobile_empty"].append(mobile(journal))
        metrics["scores_import"] = scores_import(journal, log)
        history.close()
        # Every failure starts from an empty Cache Storage.
        with context() as retry:
            metrics["retry_import"] = scores_import(retry.new_page(), log, recover_at=base)
        with context() as retry:
            realm_catalog_retry(retry.new_page(), base)
        with context() as retry:
            manual_and_rate_retry(retry.new_page(), base)
        with context() as retry:
            automatic_retry(retry.new_page(), base, log)
        with context() as retry:
            search_retry(retry.new_page(), base, log)
        main = context()
        journal = main.new_page()
        load(journal, base + "/tizhi/")
        page = main.new_page()
        load(page, base + "/")
        searches(page, log, metrics)
        profile(page, journal, base, metrics)
        metrics["offline"] = sweep(page, log)
        no_models(log[n:], cold=True)
        journal.click("#demo")
        wait(journal, "document.querySelector('#demo').textContent.includes('退出')")
        assert journal.is_disabled("#tosu") and journal.locator("#rows .record").count() == 8
        assert any(p.endswith("/demo-assets.js") for p in paths(log[n:]))
        journal.click("#demo")
        assert "已匹配 2 局" in journal.inner_text("#summary")
        main.close()
        metrics["g11_ms"] = g11_benchmark(server, context)
        with context() as packs:
            page = packs.new_page()
            metrics["pack"] = pack_switcher(page, base, screenshots and not server.mount)
        with context() as local:
            page = local.new_page()
            metrics["unranked"] = unranked(page, base, log, screenshots and server.mount == "/osu-star-web")
        with context() as realm:
            page = realm.new_page()
            metrics["realm"] = realm_import(page, base, log)
        with context() as links:
            page = links.new_page()
            bookmarks(page, base)
        assert not errors, errors
        failed = [r for r in log[start_log:] if r["status"] >= 400]
        assert not failed, failed
        metrics.update(errors=0, http_errors=0, checks=13)
        return metrics
    finally:
        if errors:
            print("Browser errors", errors, flush=True)
        with suppress(Error):
            if not page.is_closed():
                print("Page state", page.inner_text("body")[-1200:], flush=True)


def main():
    if not __debug__:
        raise RuntimeError("Run without -O to enable acceptance assertions")
    results = {}
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), sync_playwright() as pw:
        for mount in MOUNTS:
            with site(mount) as server:
                for name, exe in BROWSERS.items():
                    server.log.clear()
                    label = f"{name} {mount}/"
                    print(label, exe, flush=True)
                    with installed(pw, exe) as browser:
                        agent = browser.contexts[0].pages[0].evaluate("navigator.userAgent")
                        assert ("Edg/" if name == "Edge" else "Chrome/") in agent, agent
                        results[label] = run_browser(browser, server, screenshots=name == "Chrome")
                    print(label, json.dumps(results[label], ensure_ascii=False), flush=True)
    print(f"PASS {sum(x['checks'] for x in results.values())}/{13*len(BROWSERS)*len(MOUNTS)}", flush=True)


if __name__ == "__main__":
    main()
