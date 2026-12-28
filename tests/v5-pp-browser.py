"""python -B tests/v5-pp-browser.py after npm run build:tosu.

Real Chrome, fresh profiles, no COOP/COEP. Only the tosu login frame and
scores.db are synthetic. All ratings and song metadata come from the release.
"""
import asyncio
import gzip
import importlib.util
import json
import re
import statistics
import struct
import subprocess
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import sync_playwright


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("e2e", HERE / "v5-e2e-browser.py")
e2e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e)
wait = e2e.wait
OUT = HERE / "out/v5-ui-preview"
TOSU = HERE.parent / "dist/osu-star-tosu"
DESKTOP = {"width": 1360, "height": 960}
MOBILE = {"width": 390, "height": 844}
SHARD = "/js/v5/model/catalog/by-md5/"
PP_INDEX = "/catalog/v4/pp-index.json.gz"
CARDS = "#results .pp-card"
SCANNED = {"nm": 18660, "dt": 18664, "all": 37324}


def fixture():
    """One NM play per chart. Each 30-day step occupies a distinct 14-day bin."""
    def field(value):
        return bytes((11, len(value))) + value.encode("ascii")

    metadata = json.loads(gzip.decompress((e2e.MODEL / "catalog-metadata.json.gz").read_bytes()))
    objects = {row[0]: row[metadata["cols"].index("n_obj")] for row in metadata["rows"]}
    pool = [row for row in e2e.catalog_records().values()
            if row[2:4] == (1, 0) and 5.1 < row[4] < 6.5]
    levels = (4.5, 4.8, 4.7, 5.0, 5.2, 5.0, 5.3, 5.6, 5.7, 6.2, 6.05, 5.8, 5.8, 5.4)
    count = 16 * len(levels)
    data = bytearray(struct.pack("<ii", 20250101, count))
    for i in range(count):
        month, slot = divmod(i, 16)
        row = pool[(17 * i) % len(pool)]
        md5 = field(row[1].hex())
        total = objects[row[0]]
        # Vary only the input judgement mix to simulate a player who favours
        # long notes, improves through July, then loses some accuracy.
        bias = sum(x * y for x, y in zip(row[9:13], (.23, -.12, .22, -.22)))
        loss = min(.19, max(.002, .04 + .055 * (row[4] - levels[month] - 1.54 * bias)))
        good = round(total * 3 * loss)
        ticks = 621355968000000000 + (20380 + month * 30) * 864000000000 + slot * 3000000000
        data += md5 + struct.pack("<iBi", 1, 3, 20201101) + md5 + field("Luna") + field(f"{i+1:032x}")
        data += struct.pack("<6HiHBiBqiq", total-good, 0, 0, 0, good, 0, 912345, total, 1, 0, 0, ticks, -1, 0)
    return bytes(data), count


@contextmanager
def context(browser, server):
    errors = []
    with browser.new_context(viewport=DESKTOP, color_scheme="dark", accept_downloads=True) as ctx:
        ctx.set_default_timeout(15000)
        ctx.on("page", lambda p: p.on("pageerror", lambda e: errors.append(str(e))))
        ctx.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        ctx.on("requestfailed", lambda r: errors.append((r.failure, r.url)))

        def audit(request):
            if request.url.startswith("blob:"):
                return
            if (request.method != "GET" or request.post_data_buffer is not None or
                    not request.url.startswith(server.base + "/") or
                    re.search(r"scores\.db|profile\.json|Luna|(?<![a-f\d])[a-f\d]{32}(?![a-f\d])", request.url)):
                errors.append((request.method, request.url))

        def isolation(response):
            if response.request.resource_type == "document":
                for header in ("cross-origin-opener-policy", "cross-origin-embedder-policy"):
                    if header in response.headers:
                        errors.append((header, response.url))

        ctx.on("request", audit)
        ctx.on("response", isolation)
        try:
            yield ctx
        except Exception:
            for page in ctx.pages:
                print(page.url, ascii(page.inner_text("body")[:900]), flush=True)
            raise
        finally:
            if errors:
                print("Browser errors", errors, flush=True)
    assert not errors, errors
    assert not [r for r in server.log if r["status"] >= 400]
    assert not [p for p in e2e.paths(server.log) if p.startswith("/model/") or
                p.endswith((".onnx", ".wasm")) or "/weights_" in p]


def capture(page, filename, *, through=None, full=False):
    path = OUT / filename
    path.parent.mkdir(parents=True, exist_ok=True)
    page.bring_to_front()
    page.mouse.move(1, 1)
    page.evaluate("document.activeElement.blur(); window.scrollTo(0, 0)")
    page.evaluate("() => document.fonts.ready.then(() => new Promise(ok => requestAnimationFrame(() => ok())))")
    if through:
        # Fit a whole row of panels or cards in the desktop viewport.
        bottom = through.evaluate("el => Math.ceil(el.getBoundingClientRect().bottom)")
        page.set_viewport_size({**DESKTOP, "height": bottom + 10})
    page.screenshot(path=path, animations="disabled", full_page=full)
    page.set_viewport_size(DESKTOP)


def results(page, mod="nm", client="stable", number=1):
    selector = f'#results[data-mod="{mod}"][data-client="{client}"][data-page="{number}"][aria-busy="false"]'
    wait(page, "s => document.querySelector(s)?.querySelectorAll('.pp-card').length === 30", selector, 30000)
    data = page.locator(selector).evaluate("el => ({...el.dataset})")
    assert int(data["scanned"]) == SCANNED[mod], data
    assert page.evaluate("!crossOriginIsolated")
    return data


def switch_cost(page, mod):
    samples = []
    for client in ["lazer", "stable"] * 4:
        page.click(f'button[data-client="{client}"]')
        samples.append(float(results(page, mod, client)["ms"]))
    assert min(samples) > 0
    return {"scanned": SCANNED[mod], "median_ms": round(statistics.median(samples), 2),
            "samples_ms": samples}


def pp_link(page):
    nav = page.locator("header nav a")
    assert nav.count() == 3 and nav.nth(2).inner_text().strip() == "PP 推荐"
    nav.nth(2).click()
    assert page.url.endswith("/pp/")
    return results(page)


def journal(page, base, screenshots):
    data, count = fixture()
    page.click("#preview a")
    assert page.url == base + "/tizhi/"
    e2e.wait_for_view(page)
    page.set_input_files("#local-files", dict(name="scores.db", mimeType="application/octet-stream", buffer=data))
    wait(page, "n => document.querySelector('#summary').textContent.includes('已匹配 ' + n + ' 局')", count)
    page.locator("#trend-peak").wait_for()
    historical = page.inner_text("#level-peak")
    original = float(page.inner_text("#level"))
    assert "历史巅峰" in historical and "2026-07" in historical, historical
    page.click("#cal-toggle")
    page.click("#cal-slider")
    page.fill("#cal-offset", "-0.3")
    page.click("#cal-apply")
    page.locator("#cal-reset").wait_for()
    current = page.inner_text("#level")
    assert abs(original - float(current) - .30) < 1e-6
    assert historical == page.inner_text("#level-peak") and page.is_visible("#trend-peak")
    assert "2026-07-16" in page.locator("#trend-peak title").text_content()
    with page.expect_download() as pending:
        page.click("#tosu")
    payload = e2e.check_export(pending.value, count)
    assert payload["player"]["nodes"] == 14 and min(map(abs, payload["player"]["u"])) > .01
    assert payload["peakMonth"] == "2026-07" and f"{payload['peakStarPub']:.2f}" in historical
    assert payload["peakStarPub"] > original > float(current)
    e2e.mobile(page)
    if screenshots:
        capture(page, "web/tizhi-peak-dark.png", through=page.locator("#overview"))
    return payload, current


def filters(page):
    first = page.locator(CARDS).first
    start = first.get_attribute("data-bid")
    page.click("#next")
    results(page, number=2)
    assert first.get_attribute("data-bid") != start
    page.select_option("#min-acc", "99")
    high = results(page)
    page.select_option("#min-acc", "95")
    wait(page, "n => +document.querySelector('#results').dataset.total > n", int(high["total"]))
    page.uncheck("#exclude-played")
    page.fill("#query", "Becoming Myself")
    played = page.locator(CARDS + '[data-bid="5383786"]')
    played.wait_for()
    page.check("#exclude-played")
    played.wait_for(state="detached")
    page.fill("#query", "FlappiBakuse")
    page.uncheck("#exclude-played")
    played.wait_for()
    page.fill("#query", "")
    initial = int(results(page)["total"])
    page.check("#boost")
    wait(page, "n => +document.querySelector('#results').dataset.total < n", initial)
    assert int(results(page)["total"]) > 30
    page.uncheck("#boost")
    wait(page, "n => +document.querySelector('#results').dataset.total === n", initial)


def verify_curve(page, rate):
    card = page.locator(CARDS).first
    text, bid = card.inner_text(), card.get_attribute("data-bid")
    assert card.locator('a[href^="https://osu.ppy.sh/"]').count() == 1
    card.locator(".curve").click()
    e2e.ready(page, rate, "离线目录")
    assert f"b={bid}" in page.url
    assert page.inner_text("#star") in text and page.inner_text("#prediction") in text, text


def recommendations(ctx, server):
    base, log = server.base, server.log
    page = ctx.new_page()
    e2e.load(page, base + "/")
    e2e.no_models(log, cold=True)
    assert not any("/pp" in p or "catalog" in p for p in e2e.paths(log)), e2e.paths(log)
    e2e.mobile(page)
    neutral = pp_link(page)
    assert page.is_visible("#target") and page.input_value("#min-acc") == "95"
    assert PP_INDEX in e2e.paths(log) and not any(SHARD in p for p in e2e.paths(log))
    page.fill("#target", "3.1")
    wait(page, "n => +document.querySelector('#results').dataset.total !== n", int(neutral["total"]))
    page.click("#theme")
    assert page.evaluate("document.documentElement.dataset.theme") == "light"
    page.click("#help")
    assert "20241007" in page.inner_text("#info") and "2026-12-01" in page.inner_text("#info")
    e2e.mobile(page)
    page.click("#info [data-close]")
    page.click("#theme")
    screenshots = bool(server.mount)
    payload, current = journal(page, base, screenshots)
    first = pp_link(page)
    assert current in page.inner_text("#pp-level")
    top = page.locator(CARDS).first
    assert top.get_attribute("data-bid") == "5510352"
    sample = top.inner_text()
    assert all(value in sample for value in ("长条", "+1.53", "95.80", "5.51", "7.27")), sample
    assert not any(SHARD in p for p in e2e.paths(log))
    if screenshots:
        capture(page, "web/pp-desktop-dark.png", through=page.locator(CARDS).nth(4))
        page.set_viewport_size(MOBILE)
        capture(page, "web/pp-mobile-dark.png")
    e2e.mobile(page)
    metrics = {"peak": payload["peakStarPub"], "current": current,
               "first_personal_ms": float(first["ms"]), "nm": switch_cost(page, "nm")}
    filters(page)
    verify_curve(page, 1)
    pp_link(page)
    page.click('button[data-mod="dt"]')
    results(page, "dt")
    assert page.locator(CARDS + '[data-mod="dt"]').count() == 30
    metrics["dt"] = switch_cost(page, "dt")
    page.click('button[data-mod="all"]')
    results(page, "all")
    metrics["all"] = switch_cost(page, "all")
    e2e.mobile(page)
    page.fill("#query", "no-such-song-999999999")
    page.locator("#empty").wait_for()
    assert not page.locator(CARDS).count()
    page.click("#retry")
    results(page, "all")
    page.click('button[data-mod="dt"]')
    results(page, "dt")
    shards = [p for p in e2e.paths(log) if SHARD in p]
    assert sorted(shards) == [SHARD + c + ".bin.gz" for c in "0123456789abcdef"], shards
    verify_curve(page, 1.5)
    print(base, json.dumps(metrics, ensure_ascii=False), flush=True)
    return payload, current


def setup(ctx, base, payload, current):
    def login(ws):
        ws.send(json.dumps({"state": {"number": 0}, "client": "stable", "profile": {"name": "Luna"}}))
    ctx.route_web_socket("**/websocket/v2", login)
    page = ctx.new_page()
    response = page.goto(base + "/setup.html")
    assert response.ok and page.evaluate("!crossOriginIsolated")
    assert "0.5.1" in page.inner_text("body")
    wait(page, "document.querySelector('#state').textContent.includes('Luna')")
    page.set_input_files("#file", dict(name="profile.json", mimeType="application/json",
                                       buffer=json.dumps(payload).encode()))
    wait(page, "document.querySelector('#source').textContent.includes('匿名档案')")
    assert current in page.inner_text("#calLevel")
    peak = page.inner_text("#calPeak")
    assert payload["peakMonth"] in peak and f"{payload['peakStarPub']:.2f}" in peak, peak
    page.fill("#calOffset", "-0.2")
    assert peak == page.inner_text("#calPeak") and current not in page.inner_text("#calLevel")
    page.click("#calReset")
    assert current in page.inner_text("#calLevel") and peak == page.inner_text("#calPeak")
    e2e.mobile(page)
    capture(page, "tosu/tosu-setup-peak.png", full=True)


def main():
    if not __debug__:
        raise RuntimeError("Run without -O to enable acceptance assertions")
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), sync_playwright() as pw:
        with e2e.installed(pw, e2e.BROWSERS["Chrome"]) as browser:
            print("Chrome", browser.version, flush=True)
            for mount in e2e.MOUNTS:
                with e2e.site(mount) as server, context(browser, server) as ctx:
                    payload, current = recommendations(ctx, server)
            with patch.object(e2e, "DOCS", TOSU), e2e.site("/osu-star-web/osu-star-tosu") as server:
                with context(browser, server) as ctx:
                    setup(ctx, server.base, payload, current)
    print("PASS 3/3 | local, Pages, tosu | 0 HTTP errors | 4 screenshots", flush=True)


if __name__ == "__main__":
    main()
