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
OUT = e2e.PREVIEW
TOSU = HERE.parent / "dist/osu-star-tosu"
DESKTOP = {"width": 1360, "height": 960}
MOBILE = {"width": 390, "height": 844}
SHARD = "/js/v5/model/catalog/by-md5/"
PP_INDEX = "/catalog/v4/pp-index.json.gz"
CARDS = "#results .pp-card"
SCANNED = {"ht": 18664, "nm": 18660, "dt": 18664, "all": 55988}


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


def estimate_ms(page):
    return float(page.get_attribute("#pp-estimate", "data-ms"))


def estimate(page, scope="nm", basis="按当前水平"):
    panel = page.locator("#pp-estimate")
    assert panel.is_visible() and panel.get_attribute("data-scope") == scope
    text = panel.inner_text()
    assert all(label in text for label in ("满刷预计总 PP", basis, "加权", "Bonus")), text
    assert re.search(r"BP1 \d+ pp \((HT|NM|DT)\)", text) and re.search(r"BP100 \d+ pp", text), text
    total = int(page.inner_text("#estimate-total").replace(",", ""))
    weighted = float(page.inner_text("#weighted").replace(",", ""))
    bonus = float(page.inner_text("#bonus"))
    assert bonus == 413.89 and abs(total - weighted - bonus) <= .51, text
    if scope == "nm":
        assert "仅 NM" in text and page.is_visible("#load-rates")
        assert "6.90 MB" in page.inner_text("#load-rates")
    else:
        assert "全 Mod" in text and "同图取最高" in text and "前 100" in text and page.is_hidden("#load-rates")
        counts = re.search(r"HT\s*(\d+)\s*/\s*NM\s*(\d+)\s*/\s*DT\s*(\d+)", text)
        assert counts and sum(map(int, counts.groups())) == 100, text
    return total


def layouts(page):
    assert page.locator("button[data-mod]").all_inner_texts() == ["HT", "NM", "DT", "全部"]
    e2e.mobile(page)
    for width in (1360, 1080, 930, 720, 550, 390, 365):
        page.set_viewport_size({"width": width, "height": 844})
        issues = page.evaluate("""() => {
            const nodes = document.querySelectorAll(
                'html, body, .filters, .filter-controls, .segments, button[data-mod], #pp-estimate, #load-rates'
            );
            const bad = [...nodes].filter(el => el.scrollWidth > el.clientWidth)
                .map(el => [el.id || el.className || el.tagName, el.scrollWidth, el.clientWidth]);
            const mods = [...document.querySelectorAll('button[data-mod]')].map(b => b.getBoundingClientRect());
            if (mods.some((r, i) => r.top !== mods[0].top || !r.width || (i && r.left < mods[i-1].right)))
                bad.push(mods);
            return bad;
        }""")
        assert not issues, (width, issues)
    page.set_viewport_size(DESKTOP)


def switch_cost(page, mod, scope="all"):
    samples = []
    totals = {}
    for client in ["lazer", "stable"] * 4:
        page.click(f'button[data-client="{client}"]')
        samples.append(float(results(page, mod, client)["ms"]))
        total = estimate(page, scope)
        if client in totals:
            assert totals[client] == total and estimate_ms(page) == 0
        totals[client] = total
    assert min(samples) > 0
    assert totals["stable"] != totals["lazer"], totals
    return {"scanned": SCANNED[mod], "median_ms": round(statistics.median(samples), 2),
            "samples_ms": samples, "pp": totals}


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
    assert page.is_hidden("#unranked-banner")
    assert "相邻间隔 ≤ 95 ms" in page.text_content("#affinity-info")
    assert "原始系数 u" in page.locator("#affinity-bars .impact").first.get_attribute("title")
    assert "相邻间隔 ≤ 95 ms" in page.locator("#affinity-bars .impact span").nth(2).get_attribute("title")
    e2e.mobile(page)
    if screenshots:
        capture(page, "web/tizhi-peak-dark.png", through=page.locator("#overview"))
    return payload, current


def filters(page):
    forecast = page.inner_text("#pp-estimate")

    def unchanged():
        assert page.inner_text("#pp-estimate") == forecast and estimate_ms(page) == 0

    first = page.locator(CARDS).first
    start = first.get_attribute("data-bid")
    page.click("#next")
    results(page, number=2)
    assert first.get_attribute("data-bid") != start
    unchanged()
    page.select_option("#min-acc", "99")
    high = results(page)
    unchanged()
    page.select_option("#min-acc", "95")
    wait(page, "n => +document.querySelector('#results').dataset.total > n", int(high["total"]))
    page.uncheck("#exclude-played")
    page.fill("#query", "Becoming Myself")
    played = page.locator(CARDS + '[data-bid="5383786"]')
    played.wait_for()
    unchanged()
    page.check("#exclude-played")
    played.wait_for(state="detached")
    unchanged()
    page.fill("#query", "FlappiBakuse")
    page.uncheck("#exclude-played")
    played.wait_for()
    page.fill("#query", "")
    initial = int(results(page)["total"])
    page.check("#boost")
    wait(page, "n => +document.querySelector('#results').dataset.total < n", initial)
    assert int(results(page)["total"]) > 30
    unchanged()
    page.uncheck("#boost")
    wait(page, "n => +document.querySelector('#results').dataset.total === n", initial)


def stored_profiles(page):
    return page.evaluate("""async () => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open("osu-star-v5-local"));
        try {
            return await read(db.transaction("profiles").objectStore("profiles").getAll());
        } finally { db.close(); }
    }""")


def migration_snapshot(page, *, seed=False):
    """Simulate the previous release in this test's private IndexedDB before navigating to PP."""
    return page.evaluate("""async seed => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open("osu-star-v5-local"));
        try {
            const tx = db.transaction(["profiles", "plays", "ratings"], seed ? "readwrite" : "readonly");
            const done = new Promise((ok, fail) => {
                tx.oncomplete = ok; tx.onabort = () => fail(tx.error);
            });
            const profiles = tx.objectStore("profiles"), ratings = tx.objectStore("ratings");
            const key = "v5-s17:" + "f".repeat(32) + ":1.17";
            if (seed) ratings.put({source:"unranked", screened:true, star_pub:5.75}, key);
            const [[profile], [version], plays, cached] = await Promise.all([
                read(profiles.getAll()), read(profiles.getAllKeys()),
                read(tx.objectStore("plays").getAll()), read(ratings.get(key))
            ]);
            if (seed) {
                // No application notification. PP must detect this on its first refresh.
                const {solverVersion, ...old} = profile;
                profiles.put({...old, level:old.level + 1, u:[0,0,0,0],
                    calibration:{...old.calibration, baseLevel:old.calibration.baseLevel + 1}}, version);
            }
            await done;
            return {profile, plays, cached};
        } finally { db.close(); }
    }""", seed)


def verify_curve(page, rate):
    card = page.locator(CARDS).first
    text, bid = card.inner_text(), card.get_attribute("data-bid")
    assert card.locator('a[href^="https://osu.ppy.sh/"]').count() == 1
    suffix = {.75: "&mod=HT", 1: "", 1.5: "&mod=DT"}[rate]
    assert card.locator(".curve").get_attribute("href").endswith(f"#b={bid}{suffix}")
    card.locator(".curve").click()
    e2e.ready(page, rate, "离线目录")
    assert f"b={bid}" in page.url
    assert page.inner_text("#star") in text and page.inner_text("#prediction") in text, text
    assert "相邻间隔 ≤ 95 ms" in page.text_content("#acc-info")
    assert "相邻间隔 ≤ 95 ms" in page.locator("#impacts .impact span").nth(2).get_attribute("title")
    before = stored_profiles(page)
    assert len(before) == 1 and before[0]["calibration"]
    readings = lambda: [page.inner_text(s) for s in ("#prediction", "#gap", "#impacts", "#net-acc", "#star", "#dan")]
    current = readings()
    page.click("#acc-peak")
    peak = readings()
    assert "历史巅峰" in page.inner_text("#acc-basis-note")
    assert float(peak[0][:-1]) > float(current[0][:-1])
    assert all(peak[i] != current[i] for i in (1, 2, 3)), (current, peak)
    assert peak[4:] == current[4:]
    assert stored_profiles(page) == before
    page.click("#acc-current")
    assert readings() == current and stored_profiles(page) == before


def verify_pp_basis(page, payload, current):
    assert page.is_hidden("#unranked-reminder")
    assert "当前 96% 水平" in page.inner_text("#level-label")
    before = stored_profiles(page)
    assert len(before) == 1 and before[0]["calibration"]
    cards = page.locator(CARDS)
    initial = cards.all_inner_texts()
    nm = estimate(page)
    page.click("button[data-basis=peak]")
    assert results(page)["basis"] == "peak"
    assert "历史巅峰 96% 水平" in page.inner_text("#level-label")
    assert payload["peakMonth"] in page.inner_text("#level-label")
    assert f"{payload['peakStarPub']:.2f}★" == page.inner_text("#pp-level")
    assert cards.all_inner_texts() != initial
    assert estimate(page, "nm", "按历史巅峰") > nm
    assert stored_profiles(page) == before
    page.click("[data-profile]")
    with page.expect_download() as download:
        page.click("#export")
    assert e2e.check_export(download.value, payload["player"]["n"]) == payload
    page.click("#profile [data-close]")
    e2e.mobile(page)
    page.click("button[data-basis=current]")
    assert results(page)["basis"] == "current"
    assert current in page.inner_text("#pp-level")
    assert cards.all_inner_texts() == initial and stored_profiles(page) == before
    assert estimate(page) == nm and estimate_ms(page) == 0


def pending_only(ctx, base):
    page = ctx.new_page()
    e2e.load(page, base + "/tizhi/")
    missing = dict(mode=3, keys=4, username="Fixture", md5="b" * 32, is_legacy=True,
                   at=1735689600000, rate=1.17, statistics=dict(perfect=888, good=10))
    page.set_input_files("#local-files", dict(name="scores.json", mimeType="application/json",
                                             buffer=json.dumps([missing]).encode()))
    page.locator("#unranked-banner").wait_for()
    assert page.is_disabled("#tosu")
    pp_link(page)
    assert page.is_visible("#preview-pending") and page.is_hidden("#preview-import")
    assert page.inner_text("#unranked-count") == "1"
    page.click("#unranked-reminder a")
    assert page.url == base + "/tizhi/#unranked"
    page.locator("#unranked[open] #unranked-choose:enabled").wait_for()
    assert page.is_checked("#unranked-pending")
    e2e.mobile(page)


def recommendations(ctx, server):
    base, log = server.base, server.log
    page = ctx.new_page()
    e2e.load(page, base + "/")
    e2e.no_models(log, cold=True)
    assert not any("/pp" in p or "catalog" in p for p in e2e.paths(log)), e2e.paths(log)
    e2e.mobile(page)
    neutral = pp_link(page)
    assert page.is_hidden("#pp-basis") and page.is_hidden("#unranked-reminder")
    assert page.is_visible("#target") and page.input_value("#min-acc") == "95"
    preview = estimate(page, "nm", "按试看水平")
    assert PP_INDEX in e2e.paths(log) and not any(SHARD in p for p in e2e.paths(log))
    page.fill("#target", "3.1")
    wait(page, "n => +document.querySelector('#results').dataset.total !== n", int(neutral["total"]))
    assert estimate(page, "nm", "按试看水平") < preview
    page.click("#theme")
    assert page.evaluate("document.documentElement.dataset.theme") == "light"
    layouts(page)
    page.click("#help")
    assert "20241007" in page.inner_text("#info") and "2026-12-01" in page.inner_text("#info")
    assert "相邻间隔 ≤ 95 ms" in page.inner_text("#info") and "历史巅峰" in page.inner_text("#info")
    assert "0.95" in page.inner_text("#info") and "Bonus" in page.inner_text("#info")
    e2e.mobile(page)
    page.click("#info [data-close]")
    page.click("#theme")
    screenshots = bool(server.mount)
    payload, current = journal(page, base, screenshots)
    snapshot = migration_snapshot(page, seed=True)
    assert len(snapshot["plays"]) == 224 and snapshot["cached"]["star_pub"] == 5.75
    assert snapshot["profile"]["solverVersion"] == "ou730-n30-13"
    assert snapshot["profile"]["calibration"]["delta"] == -.3
    if not server.mount:
        # Exercise the IndexedDB-only fallback here and Web Locks on Pages.
        page.add_init_script("Object.defineProperty(navigator, 'locks', {value:undefined})")
    first = pp_link(page)
    nm_estimate_ms = estimate_ms(page)
    assert migration_snapshot(page) == snapshot
    assert current in page.inner_text("#pp-level")
    top = page.locator(CARDS).first
    assert top.get_attribute("data-bid") == "5510352"
    sample = top.inner_text()
    # OU730 prototype on the 224-play fixture, including the -0.30 star calibration.
    assert all(value in sample for value in ("长条（强项）", "+1.72%", "95.88%", "5.51", "7.27")), sample
    verify_pp_basis(page, payload, current)
    assert not any(SHARD in p for p in e2e.paths(log))
    if screenshots:
        capture(page, "web/pp-desktop-dark.png", through=page.locator(CARDS).nth(4))
        page.set_viewport_size(MOBILE)
        capture(page, "web/pp-mobile-dark.png")
    layouts(page)
    metrics = {"peak": payload["peakStarPub"], "current": current,
               "nm_estimate_ms": nm_estimate_ms,
               "first_personal_ms": float(first["ms"]), "nm": switch_cost(page, "nm", "nm")}
    filters(page)
    verify_curve(page, 1)
    pp_link(page)
    nm = estimate(page)
    assert nm == metrics["nm"]["pp"]["stable"]
    # Loading the estimate on its own should leave the current NM page untouched.
    if server.mount:
        page.click("#next")
        results(page, number=2)
        before_load = page.locator(CARDS).all_inner_texts()
    started = e2e.now()
    if server.mount:
        page.click("#load-rates")
        page.locator('#pp-estimate[data-scope="all"]').wait_for()
        results(page, "nm", number=2)
        assert page.locator(CARDS).all_inner_texts() == before_load
    else:
        page.click('button[data-mod="ht"]')
        results(page, "ht")
    metrics["load_rates_ms"] = e2e.elapsed(started)
    metrics["all_estimate_ms"] = estimate_ms(page)
    full = estimate(page, "all")
    assert full > nm, (full, nm)
    metrics["full_summary"] = " ".join(page.inner_text("#pp-estimate").split())
    for mod in ("ht", "dt", "all"):
        if page.get_attribute("#results", "data-mod") != mod:
            page.click(f'button[data-mod="{mod}"]')
            results(page, mod)
            assert estimate_ms(page) == 0
        if mod != "all":
            assert page.locator(CARDS + f'[data-mod="{mod}"]').count() == 30
        assert estimate(page, "all") == full
        metrics[mod] = switch_cost(page, mod)
        assert metrics[mod]["pp"] == metrics["ht"]["pp"]
    page.click("button[data-basis=peak]")
    assert results(page, "all")["basis"] == "peak"
    metrics["peak_pp"] = estimate(page, "all", "按历史巅峰")
    assert metrics["peak_pp"] > full
    layouts(page)
    page.click("button[data-basis=current]")
    assert results(page, "all")["basis"] == "current"
    assert estimate(page, "all") == full and estimate_ms(page) == 0
    page.fill("#query", "no-such-song-999999999")
    page.locator("#empty").wait_for()
    assert not page.locator(CARDS).count() and estimate(page, "all") == full
    page.click("#retry")
    results(page, "all")
    page.click('button[data-mod="nm"]')
    results(page)
    assert estimate(page, "all") == full and estimate_ms(page) == 0
    filters(page)
    shards = [p for p in e2e.paths(log) if SHARD in p]
    assert sorted(shards) == [SHARD + c + ".bin.gz" for c in "0123456789abcdef"], shards
    page.click('button[data-mod="ht"]')
    results(page, "ht")
    page.click("#theme")
    layouts(page)
    if screenshots:
        capture(page, "web/pp-ht-desktop-light.png", through=page.locator(CARDS).nth(4))
        page.set_viewport_size(MOBILE)
        capture(page, "web/pp-ht-mobile-light.png")
    verify_curve(page, .75)
    pp_link(page)
    page.click('button[data-mod="dt"]')
    results(page, "dt")
    assert estimate(page, "all") == full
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
    assert "0.5.2" in page.inner_text("body")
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
                    with context(browser, server) as pending:
                        pending_only(pending, server.base)
            with patch.object(e2e, "DOCS", TOSU), e2e.site("/osu-star-web/osu-star-tosu") as server:
                with context(browser, server) as ctx:
                    setup(ctx, server.base, payload, current)
    print("PASS 3/3 | local, Pages, tosu | 0 HTTP errors | 6 screenshots", flush=True)


if __name__ == "__main__":
    main()
