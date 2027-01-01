"""python -B tosu/fixtures/chrome_smoke.py [--screenshot]

Run after the V5 build. Requires aiohttp, playwright (driver only) and Chrome.
The mock serves the release, a local WebSocket, test charts and an in-memory profile.
"""
import asyncio
import base64
from contextlib import asynccontextmanager, suppress
from functools import partial
from hashlib import md5
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from unittest.mock import patch

from aiohttp import web
from playwright.async_api import Error, async_playwright, expect

SOURCE = Path(__file__).resolve().parents[1]
RELEASE = SOURCE.parent / "dist" / "osu-star-tosu"
PREFIX = f"/{RELEASE.name}/"
DATA = SOURCE.parent.parent / "osu-diff/data"
CHARTS = DATA / "cache/ssm-cpu-simd-r1/golden20/charts"
CHROME = Path(os.environ.get("CHROME_PATH", "C:/Program Files/Google/Chrome/Application/chrome.exe"))
HOST = "127.0.0.1"
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


class MockTosu:
    def __init__(self):
        self.maps = [(CHARTS / f).read_bytes() for f in ("00_tech_shannon.osu", "01_short_low_rice.osu")]
        self.maps.append((DATA / "crowd-chart-model-20261009/osu/1443309.osu").read_bytes())
        self.profile = None
        self.js_mime = False
        self.ids = [md5(b).hexdigest() for b in self.maps]
        self.files = {PREFIX + p.relative_to(RELEASE).as_posix(): p for p in RELEASE.rglob("*") if p.is_file()}
        self.files[PREFIX] = self.files[PREFIX + "index.html"]
        self.sockets = set()
        self.fetches = []
        self.paths = []
        self.frame = None

    async def send(self, chart=0, state=5, rate=1, mods=(), elapsed=0, *, result=None, stagger=0):
        notes = self.maps[chart].split(b"[HitObjects]", 1)[1].strip().splitlines()
        first = int(notes[0].split(b",")[2])
        self.frame = {
            "client": "stable", "profile": {"name": "Alice"}, "state": {"number": state},
            "beatmap": {"mode": {"number": 3}, "checksum": self.ids[chart],
                        "time": {"firstObject": first, "live": first + elapsed}},
            "play": {"mods": {"array": list(mods), "rate": rate}},
            "resultsScreen": {"mode": 3, "playerName": "Alice", "scoreId": 123,
                              "hits": {"geki": len(notes) - 1, "katu": 1}},
        }
        screen = self.frame["resultsScreen"]
        for field, value in (result or {}).items():
            if value is None:
                screen.pop(field, None)
            else:
                screen[field] = value
        for i, ws in enumerate(list(self.sockets)):
            if i and stagger:
                await asyncio.sleep(stagger)
            await ws.send_json(self.frame)

    async def handle(self, request):
        path = request.path
        self.paths.append(path)
        if path == "/websocket/v2":
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            self.sockets.add(ws)
            try:
                await ws.send_json(self.frame)
                async for _ in ws:
                    pass
            finally:
                self.sockets.discard(ws)
            return ws
        if path == "/files/beatmap/file":
            key = self.frame["beatmap"]["checksum"]
            self.fetches.append((self.frame["state"]["number"], request.query.get("k")))
            if key != request.query.get("k"):
                raise web.HTTPConflict()
            return web.Response(body=self.maps[self.ids.index(key)])
        if path == PREFIX + "profile.json" and self.profile:
            return web.Response(text=self.profile, content_type="application/json")
        if path not in self.files:
            raise web.HTTPNotFound()
        file = self.files[path]
        # Older tosu servers have no special MIME types for .mjs or .wasm.
        mime = {".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json"}
        if self.js_mime:
            mime.update({".mjs": "text/javascript", ".wasm": "application/wasm"})
        return web.Response(body=file.read_bytes(), content_type=mime.get(file.suffix, "application/octet-stream"))


def check_closed(port):
    with socket.socket() as sock:
        sock.settimeout(1)
        assert sock.connect_ex((HOST, port)) != 0, f"Listener still open on {port}"
    print(f"Closed {HOST}:{port}")


@asynccontextmanager
async def serve(mock):
    app = web.Application()
    app.router.add_get("/{path:.*}", mock.handle)
    runner = web.AppRunner(app, shutdown_timeout=2)
    await runner.setup()
    port = None
    try:
        await web.TCPSite(runner, HOST, 0).start()
        port = runner.addresses[0][1]
        await mock.send()
        yield f"http://{HOST}:{port}"
    finally:
        for ws in list(mock.sockets):
            await ws.close()
        await runner.cleanup()
        if port:
            check_closed(port)


@asynccontextmanager
async def chrome(tmp):
    if os.environ.get("V5_PLAYWRIGHT_LAUNCH") == "1":
        driver = partial(asyncio.create_subprocess_exec, creationflags=NO_WINDOW)
        with patch.object(asyncio, "create_subprocess_exec", driver):
            async with async_playwright() as pw:
                async with await pw.chromium.launch(executable_path=CHROME, headless=True, args=[
                        "--disable-gpu", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]) as browser:
                    print("Chrome", browser.version)
                    yield browser
        return
    profile = tmp / "profile"
    port_file = profile / "DevToolsActivePort"
    port = None
    args = [str(CHROME), "--headless=new", f"--user-data-dir={profile}", "--remote-debugging-port=0",
            "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
            "--disable-component-update", "--disable-sync", "--disable-default-apps", "--disable-breakpad",
            "--disable-crashpad-for-testing", "--disable-crash-reporter",
            "--disable-renderer-backgrounding", "--disable-background-timer-throttling", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"]
    process = await asyncio.create_subprocess_exec(*args, creationflags=NO_WINDOW, cwd=tmp,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        async with asyncio.timeout(15):
            while not port_file.exists() or not port_file.stat().st_size:
                if process.returncode is not None:
                    raise RuntimeError(f"Chrome startup failed ({process.returncode})")
                await asyncio.sleep(.05)
        port = int(port_file.read_text().splitlines()[0])
        # Apply the same Windows flag to Playwright's Node driver.
        with patch.object(asyncio, "create_subprocess_exec", partial(asyncio.create_subprocess_exec, creationflags=NO_WINDOW)):
            async with async_playwright() as pw:
                browser = await pw.chromium.connect_over_cdp(f"http://{HOST}:{port}")
                print("Chrome", browser.version)
                try:
                    yield browser
                finally:
                    with suppress(Error):
                        await (await browser.new_browser_cdp_session()).send("Browser.close")
    finally:
        if process.returncode is None:
            try:
                await asyncio.wait_for(process.wait(), 5)
            except TimeoutError:
                process.kill()
                await process.wait()
        if port:
            check_closed(port)


async def exercise(mock, origin, browser):
    passed = []
    errors = []

    def ok(label):
        passed.append(label)
        print("PASS", label)

    async def route(r):
        if not r.request.url.startswith(origin + "/"):
            errors.append("External request " + r.request.url)
            await r.abort()
        else:
            await r.continue_()

    context = await browser.new_context(accept_downloads=True)
    context.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    context.on("weberror", lambda e: errors.append(str(e.error)))
    context.on("requestfailed", lambda r: errors.append(f"{r.failure} {r.url}"))
    context.on("response", lambda r: errors.append(f"HTTP {r.status} {r.url}") if r.status >= 400 else None)
    await context.route("**/*", route)
    context.on("page", lambda page: page.on("websocket", lambda ws:
               errors.append(ws.url) if ws.url != "ws" + origin[4:] + "/websocket/v2" else None))
    card, setup = await context.new_page(), await context.new_page()
    c, s = card.locator, setup.locator
    await card.set_viewport_size({"width": 460, "height": 124})
    try:
        await card.goto(origin + PREFIX)
        await expect(c("#star")).to_have_text("3.59", timeout=10000)
        await expect(c("#dan")).to_have_text("3.60")
        await expect(c("#tier")).to_have_text("≈ REFORM 4th")
        for key in ("#rank", "#hint", "#prediction"):
            await expect(c(key)).to_be_visible()
        await expect(c("#curve")).to_be_hidden()
        assert await card.evaluate("!crossOriginIsolated && typeof SharedArrayBuffer === 'undefined' && document.body.scrollHeight <= 124")
        assert PREFIX + "model/ssm_v5_fp32_simd.wasm" in mock.paths
        assert mock.fetches == [(5, mock.ids[0])]
        ok("G00 default three rows, s17 SIMD, W2 tier, no cross-origin isolation")

        await setup.goto(origin + PREFIX + "setup.html")
        await expect(s("#state")).to_contain_text("Alice")
        await expect(s("#showCurve")).not_to_be_checked()
        history = json.loads((SOURCE / "fixtures/future-plugin-r1.json").read_text(encoding="utf8"))["history"]
        profile, acc = await setup.evaluate("""async history => {
            const {downloadText} = await import('./profiles.js');
            const {CACHE_KEY} = await import('./reader.js');
            const {DEFAULT_PARAMS, solvePlayer, explain} = await import('./predictor.js');
            const player = solvePlayer(DEFAULT_PARAMS, history);
            const chart = JSON.parse(localStorage.getItem(CACHE_KEY))[0][1].result;
            if (chart.detail) throw Error('Unexpected eager detail');
            const data = downloadText(player);
            const t = new DataTransfer();
            t.items.add(new File([data], 'profile.json', {type:'application/json'}));
            document.querySelector('#drop').dispatchEvent(new DragEvent('drop', {dataTransfer:t, bubbles:true}));
            return [data, explain(DEFAULT_PARAMS, player, chart).acc.toFixed(2) + '%'];
        }""", history)
        await expect(c("#acc")).to_have_text(acc, timeout=2000)
        await expect(c("#star")).to_have_text("3.59")
        await expect(c("#dan")).to_have_text("3.60")
        assert len(mock.fetches) == 1 and not re.search(r"Alice|md5|history|plays", profile)
        ok(f"anonymous drop, live ACC {acc}, unchanged public readings")
        async with setup.expect_download() as event:
            await s("#export").click()
        download = await event.value
        assert download.suggested_filename == "profile.json"
        assert json.loads((await download.path()).read_text(encoding="utf8")) == json.loads(profile)
        ok("anonymous profile export round trip")

        # Stress G00's longest axis label with a two-digit gap and impact at low ACC.
        low = json.loads(profile)
        low["player"].update(n=2, nodes=1, theta=3.75, beta=0, u=[0, 6, 0, 0])
        await s("#file").set_input_files({"name": "profile.json", "mimeType": "application/json",
                                          "buffer": json.dumps(low).encode()})
        await expect(c("#caution")).to_be_visible()
        await expect(c("#caution")).to_contain_text("初估")
        await expect(c("#caution")).to_contain_text("仅供参考")
        await expect(c("#cause")).to_contain_text("多押叠")
        assert float((await c("#acc").text_content()).strip("%")) < 88
        title = await c("#caution").get_attribute("title")
        assert "只有 2 局成绩，估得还不稳" in title and "低于 88% 时参考性会变差" in title
        assert await c("#caution").evaluate("""el => {
            const box = el.getBoundingClientRect();
            return el.scrollWidth <= el.clientWidth + 1 && box.right <= innerWidth && box.bottom <= innerHeight
                && box.left >= document.querySelector('#cause').getBoundingClientRect().right;
        }""")
        await s("#file").set_input_files({"name": "profile.json", "mimeType": "application/json",
                                          "buffer": profile.encode()})
        await expect(c("#acc")).to_have_text(acc)
        ok("two-play estimate and low-ACC warning both visible at 460 x 124")

        await s("#showPrediction").uncheck()
        await expect(c("#prediction")).to_be_hidden()
        await s("#showPrediction").check()
        await expect(c("#acc")).to_have_text(acc)
        await s("#autoRecord").uncheck()
        await mock.send(state=2)
        await expect(s("#source")).to_contain_text("打歌中")
        await mock.send(state=7)
        await expect(s("#source")).to_contain_text("0 局")
        await mock.send()
        await expect(c("#acc")).to_have_text(acc)
        assert len(mock.fetches) == 1
        await s("#autoRecord").check()
        ok("prediction switch sync and disabled recording leave history empty")

        await s("#showCurve").check()
        await expect(c("#curve")).to_be_visible()
        await expect(c("#peak")).to_contain_text("3.88")
        assert await card.evaluate("document.body.scrollHeight <= 124 && document.body.scrollWidth <= 460")
        assert await c("#bars").evaluate("el => el.getContext('2d').getImageData(0,0,el.width,el.height).data.some(x=>x)")
        assert len(mock.fetches) == 2
        ok("W11 curve opt-in, populated canvas and G00 peak")
        for mod in ("HD", "NF", "FL"):
            await mock.send(mods=[mod])
            await expect(c("#notes")).to_contain_text(mod)
        await mock.send(mods=["HR"])
        await expect(c("#notes")).to_contain_text("OD")
        assert len(mock.fetches) == 2
        ok("ignored mods and OD notices refresh without fetching")

        for elapsed in (11246, 56228):
            await mock.send(state=2, elapsed=elapsed)
            await expect(c("#playhead")).to_be_visible()
            await card.wait_for_function("p => Math.abs(parseFloat(document.querySelector('#playhead').style.left)-p)<.1",
                                         arg=100 * elapsed / 112457, timeout=3000)
        await expect(c("#acc")).to_have_text(acc)
        assert len(mock.fetches) == 2
        ok("state 2 moves cached playhead, freezes forecast")
        if "--screenshot" in sys.argv:
            png = await c("main").screenshot(omit_background=True)
            print("SCREENSHOT", base64.b64encode(png).decode())
        await mock.send(state=7)
        await expect(s("#source")).to_contain_text("1 局")
        await expect(c("#acc")).to_have_text(acc)
        ok("stable V1 result recorded once with pre-play forecast")

        await mock.send(chart=1, state=2)
        await expect(c("#status")).to_contain_text("暂停")
        await expect(c("#curve")).to_be_hidden()
        await s("#showCurve").uncheck()
        await s("#showCurve").check()
        await asyncio.sleep(.6)
        assert len(mock.fetches) == 2
        await mock.send(chart=1)
        await expect(c("#star")).to_have_text("6.55")
        await expect(c("#tier")).to_have_text("REFORM Beta 高")
        await expect(setup.frame_locator("#preview").locator("#tier")).to_have_text("REFORM Beta 高")
        await expect(c("#curve")).to_be_visible()
        assert mock.fetches[2:] == [(5, mock.ids[1])]
        ok("uncached state 2 blocks fetch even across switches, G01 resumes on selection")
        for rate in (.25, 4):
            await mock.send(chart=1, rate=rate)
            await expect(c("#rate")).to_have_text(f"{rate:.2f}×")
            await expect(c("#curve")).to_be_visible()
            await expect(c("#star")).to_have_text(re.compile(r"^\d+\.\d\d$"))
        assert len(mock.fetches) == 5
        ok("0.25x and 4.00x detail inference")
        await mock.send(chart=1, rate=1.25)
        await mock.send()
        await expect(c("#star")).to_have_text("3.59")
        await expect(c("#curve")).to_be_visible()
        await asyncio.sleep(.45)
        await s("#showCurve").uncheck()
        await expect(c("#curve")).to_be_hidden()
        assert len(mock.fetches) == 5
        ok("rapid change skips intermediate job, G00 cache reuse, opt-out restores three rows")

        result = await setup.evaluate("""async bytes => {
            const {createV5Engine, supportsSIMD} = await import('./v5-adapter.js');
            const engine = await createV5Engine({simd: supportsSIMD({validate: () => false})});
            try {
                const r = engine.infer(Uint8Array.from(bytes), 1, {detail:true});
                return [engine.variant, r.star_pub.toFixed(2), r.detail.rows.length, r.detail.hardest];
            } finally { engine.destroy(); }
        }""", list(mock.maps[0]))
        assert result == ["scalar", "3.59", 22, 11]
        assert PREFIX + "model/ssm_v5_fp32_scalar.wasm" in mock.paths
        ok("simulated no-SIMD probe, real scalar G00 and 22 windows")
        assert mock.paths.count("/websocket/v2") == 2

        # Time from handing the input to the warm Worker. Worker-side events
        # can reach DevTools only after the synchronous WASM call has returned.
        await s("#showCurve").check()
        await expect(c("#curve")).to_be_visible()
        await card.bring_to_front()
        worker, = card.workers
        await card.evaluate("""() => {
            const send = Worker.prototype.postMessage;
            Worker.prototype.postMessage = function (job, transfer) {
                Worker.prototype.postMessage = send;
                send.call(this, job, transfer);
                window.started = [job.checksum, job.detail, job.bytes.byteLength];
            };
        }""")
        closed = asyncio.Event()
        worker.once("close", lambda _: closed.set())
        await mock.send(chart=2)
        await card.wait_for_function("() => !!window.started", polling=10, timeout=3000)
        assert await card.evaluate("window.started") == [mock.ids[2], True, 0]
        await asyncio.sleep(.10)
        assert "读谱" in await c("#status").inner_text(), await c("main").inner_text()
        await mock.send(chart=2, state=2)
        await expect(c("#status")).to_contain_text("暂停")
        await asyncio.wait_for(closed.wait(), 3)
        assert not card.workers and mock.fetches[5:] == [(5, mock.ids[2])]
        assert await card.evaluate("""async id => {
            const {CACHE_KEY} = await import('./reader.js');
            return !localStorage.getItem(CACHE_KEY).includes(id);
        }""", mock.ids[2])
        ok("state 2 terminates the live W11 Worker on #1443309, no late cache entry")

        await setup.close()
        await card.evaluate("localStorage.clear()")
        await card.goto("about:blank")
        async with asyncio.timeout(3):
            while mock.sockets:
                await asyncio.sleep(.02)
        await mock.send()
        assert PREFIX + "profile.json" not in mock.paths
        mock.js_mime = True
        mock.profile = profile
        await card.goto(origin + PREFIX + "?profile=1&curve=1")
        await expect(c("#acc")).to_have_text(acc, timeout=10000)
        await expect(c("#curve")).to_be_visible()
        await expect(c("#star")).to_have_text("3.59")
        assert mock.paths.count(PREFIX + "profile.json") == 1
        assert mock.fetches[6:] == [(5, mock.ids[0])]
        ok("explicit OBS profile and curve on fresh storage, native JS and WASM MIME")

        # Two WebSocket listeners share history but receive the result at different times.
        overlay = await context.new_page()
        await overlay.set_viewport_size({"width": 460, "height": 124})
        await overlay.goto(origin + PREFIX + "?curve=1")
        await expect(overlay.locator("#curve")).to_be_visible()
        assert len(mock.sockets) == 2

        async def plays():
            return await card.evaluate("""async () => {
                const {activeProfile} = await import('./profiles.js');
                const {localStore} = await import('./storage.js');
                return activeProfile(localStore(), 'Alice').plays;
            }""")

        async def start():
            await mock.send(state=2)
            for page in (card, overlay):
                await expect(page.locator("#playhead")).to_be_visible()

        async def finish():
            await mock.send(mods=["HD"])
            for page in (card, overlay):
                await expect(page.locator("#notes")).to_contain_text("HD")

        assert await plays() == 0
        await start()
        # Let one listener settle (>750 ms) before the other sees the result.
        # Concurrent writes could otherwise overwrite each other and mask a duplicate.
        await mock.send(state=7, result={"scoreId": None}, stagger=1)
        assert await plays() == 1
        await finish()
        assert await plays() == 1
        ok("two overlays, staggered result without ID or timestamp recorded once")

        total = sum(mock.frame["resultsScreen"]["hits"].values())
        for k, conflict in enumerate([{"failed": True}, {"scoreVersion": 2}, {"playerName": "Bob"}], 2):
            good = {"scoreId": 123 + k, "hits": {"geki": total - k, "katu": k}}
            await start()
            await mock.send(state=7, result=good)
            await mock.send(state=7, result={**good, **conflict})
            await mock.send(state=7, result=good)
            await finish()
            assert await plays() == 1, conflict
        ok("later failure, ScoreV2 or player mismatch invalidates the entire result")
        await start()
        late = {"scoreId": 130, "hits": {"geki": total - 5, "katu": 5}}
        await mock.send(state=7, result=late)
        async with asyncio.timeout(5):
            while await plays() != 2:
                await asyncio.sleep(.05)
        await mock.send(state=7, result={**late, "grade": "F"})
        await finish()
        assert await plays() == 1
        ok("correction after settlement retracts only the late failure")
        assert not any(state == 2 for state, _ in mock.fetches)
        assert not errors, errors
        ok("no console, page, request or external-origin errors")
    finally:
        await context.close()
        if errors:
            print("ERRORS", errors)
    assert not errors, errors
    return len(passed)


async def main():
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    mock = MockTosu()
    with TemporaryDirectory(prefix=".chrome-", dir=SOURCE) as folder:
        tmp = Path(folder).resolve()
        assert tmp.parent == SOURCE
        with patch.dict(os.environ, {key: str(tmp) for key in ("TEMP", "TMP", "TMPDIR")}):
            async with serve(mock) as origin, chrome(tmp) as browser:
                count = await exercise(mock, origin, browser)
    print(f"Chrome {count}/{count} PASS, beatmap requests {len(mock.fetches)}, state 2 requests 0")


if __name__ == "__main__":
    asyncio.run(main())
