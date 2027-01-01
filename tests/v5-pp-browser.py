"""python -B tests/v5-pp-browser.py (uses the tosu source tree if not packaged).

Real Chrome, fresh profiles, no COOP/COEP. The tosu login frame, scores.db
and client.realm are synthetic. Ratings and song metadata come from the release.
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
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("e2e", HERE / "v5-e2e-browser.py")
e2e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e)
wait = e2e.wait
OUT = e2e.PREVIEW
TOSU = HERE.parent / "dist/osu-star-tosu"
if not (TOSU / "setup.html").is_file():
    TOSU = HERE.parent / "tosu"
DESKTOP = {"width": 1360, "height": 960}
MOBILE = {"width": 390, "height": 844}
SHARD = "/js/v5/model/catalog/by-md5/"
PP_INDEX = "/catalog/v4/pp-index.json.gz"
RATIO_FILES = ("/pp/data/ratio-s1-manifest.json", "/pp/data/ratio-s1-int16.bin.gz")
CARDS = "#results .pp-card"
GAIN = '#pp-sort button[data-sort="gain"]'
PP = '#pp-sort button[data-sort="pp"]'
SCANNED = {"ht": 18664, "nm": 18660, "dt": 18664, "all": 55988}
SOLVER = "ou730-n30-13-l2"


def fixture(*, with_best=False):
    """Monthly NM plays with optional personal bests on an extreme and a playable chart."""
    def field(value):
        return bytes((11, len(value))) + value.encode("ascii")

    metadata = json.loads(gzip.decompress((e2e.MODEL / "catalog-metadata.json.gz").read_bytes()))
    objects = {row[0]: row[metadata["cols"].index("n_obj")] for row in metadata["rows"]}
    pool = [row for row in e2e.catalog_records().values()
            if row[2:4] == (1, 0) and 5.1 < row[4] < 6.5]
    levels = (4.5, 4.8, 4.7, 5.0, 5.2, 5.0, 5.3, 5.6, 5.7, 6.2, 6.05, 5.8, 5.8, 5.4)
    count = 16 * len(levels)
    data = bytearray(struct.pack("<ii", 20250101, count + (2 if with_best else 0)))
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
    if with_best:
        # Ranked NM, SR 10.07091. The earlier play wins on 320 ACC even
        # though the later all-yellow play has 100% on the stable display.
        # The second chart has an unusually good PB followed by an ordinary run.
        records = e2e.catalog_records()
        for bid, day, total, goods, last_goods in [(5269878, 20381, 9346, 140, 0),
                                                   (5510352, 20383, 6300, 94, 850)]:
            md5 = field(records[bid][1].hex())
            assert total == objects[bid]
            data += md5 + struct.pack("<i", 2)
            for i, counts in enumerate([(0, 0, 0, total-goods, goods, 0),
                                        (total-last_goods, 0, 0, 0, last_goods, 0)]):
                ticks = 621355968000000000 + (day + i) * 864000000000
                data += struct.pack("<Bi", 3, 20201101) + md5 + field("Luna") + field(f"{count+i+1:032x}")
                data += struct.pack("<6HiHBiBqiq", *counts, 912345, total, 1, 0, 0, ticks, -1, 0)
            count += 2
    return bytes(data), count


def realm_fixture():
    """The local binary fixture targets one Ranked chart with 422 objects and 32 holds."""
    return subprocess.check_output(["node", "--input-type=module", "-e", """
        import {scoreRealm} from './realm-fixture.mjs';
        const rows = [[], ['HT'], ['DT']].map(mods => ({
            mods: JSON.stringify(mods),
            stats: JSON.stringify({perfect:300, great:100, good:54, ok:0, meh:0, miss:0}),
        }));
        process.stdout.write(Buffer.from(await scoreRealm(rows).arrayBuffer()));
    """], cwd=HERE, creationflags=subprocess.CREATE_NO_WINDOW), 3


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


def earned_pp(page):
    earned = page.locator("#estimate-earned")
    if not earned.is_visible():
        assert page.is_disabled(GAIN) and page.get_attribute(PP, "aria-pressed") == "true"
        assert page.get_attribute("#results", "data-sort") == "pp"
        assert not page.locator("#results :is(.gain, .pb, .pb-note)").count()
        return None
    label = earned.inner_text()
    match = re.fullmatch(r"已获 ([\d,]+) pp（当前范围）", label)
    assert match and page.is_enabled(GAIN), label
    value = int(match[1].replace(",", ""))
    assert value <= int(page.inner_text("#estimate-total").replace(",", "")), label
    return value


def estimate(page, scope="nm", basis="按当前水平"):
    panel = page.locator("#pp-estimate")
    assert panel.is_visible() and panel.get_attribute("data-scope") == scope
    text = panel.inner_text()
    assert all(label in text for label in ("满刷预计总 PP", basis, "满刷加权", "Bonus")), text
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
        bars = page.locator("#mod-mix .mix-bar i").evaluate_all("bars => bars.map(b => +b.style.flexGrow)")
        assert bars == list(map(int, counts.groups())), bars
    return total


def layouts(page):
    assert page.locator("button[data-mod]").all_inner_texts() == ["HT", "NM", "DT", "全部"]
    assert page.locator("#pp-estimate button[data-estimate-mode]").all_inner_texts() == ["常态", "发挥上沿"]
    assert page.locator("#pp-sort button").all_inner_texts() == ["预计 PP", "预计涨总 PP"]
    e2e.mobile(page)
    # Check both sides of the media queries, including the tightest grid at
    # each size. Song metadata may use ellipses, but PB/PP must fit in full.
    for width in (1360, 1081, 1080, 931, 930, 721, 720, 551, 550, 390, 389, 366, 365):
        page.set_viewport_size({"width": width, "height": 844})
        issues = page.evaluate("""() => {
            const nodes = document.querySelectorAll(
                'html, body, #profile-note, .filters, .filter-controls, .control, .segments, .segments button, ' +
                '.options, .sort-control, #pp-estimate, #pp-estimate > *, #estimate-earned, #estimate-note, ' +
                '#results, .pp-card, .pp-card > *, .map .row, .expected > *, .pb, .links > *'
            );
            const bad = [...nodes].filter(el => el.scrollWidth > el.clientWidth)
                .map(el => [el.id || el.className || el.tagName, el.scrollWidth, el.clientWidth]).slice(0, 5);
            for (const selector of ['button[data-mod]', 'button[data-estimate-mode]', '#pp-sort button']) {
                const row = [...document.querySelectorAll(selector)].map(b => b.getBoundingClientRect());
                if (row.some((r, i) => r.top !== row[0].top || !r.width || (i && r.left < row[i-1].right)))
                    bad.push(row);
            }
            return bad;
        }""")
        assert not issues, (width, issues)
    page.set_viewport_size(DESKTOP)


def verify_gain_sort(page):
    """Exercise the full catalogue after both clients' estimates have warmed."""
    assert page.get_attribute(PP, "aria-pressed") == "true"
    original = page.locator(CARDS).all_inner_texts()
    before = page.inner_text("#pp-estimate")
    samples, elapsed = [], []
    # Time the click event through the committed list, excluding Playwright's
    # locator/actionability waits. The worker reports the pure ranking cost.
    page.evaluate("""selector => {
        document.querySelector(selector).addEventListener('click', () => {
            const list = document.querySelector('#results'), start = performance.now();
            const observer = new MutationObserver(() => {
                if (list.ariaBusy !== 'false' || list.dataset.sort !== 'gain') return;
                observer.disconnect();
                window.gainElapsed = performance.now() - start;
            });
            window.gainElapsed = null;
            observer.observe(list, {attributes:true, attributeFilter:['aria-busy']});
        });
    }""", GAIN)

    def gains(number):
        data = results(page, "all", number=number)
        assert data["sort"] == "gain" and page.get_attribute(GAIN, "aria-pressed") == "true"
        assert "预计涨总 PP" in page.inner_text("#progress")
        assert page.inner_text("#pp-estimate") == before and estimate_ms(page) == 0
        values = page.locator(CARDS + " .gain").all_inner_texts()
        assert len(values) == 30 and not page.locator(CARDS + " .pb-note").count(), values
        assert all(re.fullmatch(r"总PP \+\d+\.\d", text) for text in values), values
        amounts = [float(text.split("+")[1]) for text in values]
        assert amounts == sorted(amounts, reverse=True) and amounts[-1] > 0, amounts
        return amounts, float(data["ms"])

    for i in range(5):
        if i:
            page.click(PP)
            assert results(page, "all")["sort"] == "pp" and page.locator(CARDS).all_inner_texts() == original
        page.click(GAIN)
        first, ms = gains(1)
        samples.append(ms)
        elapsed.append(page.evaluate("window.gainElapsed"))
    layouts(page)
    page.click("#next")
    second, _ = gains(2)
    assert first[-1] >= second[0]
    page.click('button[data-client="lazer"]')
    assert results(page, "all", "lazer")["sort"] == "pp" and earned_pp(page) is None
    page.click('button[data-client="stable"]')
    assert results(page, "all")["sort"] == "pp" and earned_pp(page) is not None
    assert page.locator(CARDS).all_inner_texts() == original
    return {"scanned": SCANNED["all"], "median_ms": round(statistics.median(samples), 2),
            "samples_ms": samples, "click_to_dom_median_ms": round(statistics.median(elapsed), 2),
            "click_to_dom_ms": elapsed}


def verify_estimate_modes(page, scope, screenshot_theme=None):
    panel = page.locator("#pp-estimate")
    cards = page.locator(CARDS)
    original = cards.all_inner_texts()
    def values():
        return cards.evaluate_all("""rows => Object.fromEntries(rows.map(r => [
            r.dataset.bid + '-' + r.dataset.mod,
            [+r.querySelector('.expected strong').textContent, parseFloat(r.querySelector('.expected b').textContent)]
        ]))""")
    start = values()
    lift = page.locator("#info [data-lift-stars]").text_content()
    assert lift == "0.35", lift  # 0.8 times the 224-play fixture's personal sigma.
    snapshot = panel.inner_text()
    typical = estimate(page, scope)
    earned = earned_pp(page)
    assert earned is not None
    assert panel.get_attribute("data-estimate-mode") == "typical"
    assert panel.locator('[data-estimate-mode="typical"]').get_attribute("aria-pressed") == "true"
    assert page.is_hidden("#estimate-note")

    def select(mode):
        panel.locator(f'button[data-estimate-mode="{mode}"]').click()
        page.locator(f'#pp-estimate[data-estimate-mode="{mode}"][aria-busy="false"]').wait_for()
        assert panel.locator('button[aria-pressed="true"]').get_attribute("data-estimate-mode") == mode
        page.locator('#results[aria-busy="false"] .pp-card').first.wait_for()
        assert earned_pp(page) == earned
        if mode == "typical":
            assert cards.all_inner_texts() == original
        else:
            now = values()
            assert any(now[k][0] > start[k][0] and now[k][1] > start[k][1] for k in now.keys() & start.keys())
        return estimate(page, scope)

    upper = select("upper")
    assert upper > typical, (typical, upper)
    assert f"按好状态（+{lift}★）估的参考上限，平时未必打得到" in page.inner_text("#estimate-note")
    upper_snapshot = panel.inner_text()
    for rank in ("BP1", "BP100"):
        pattern = rank + r" (\d+) pp"
        assert int(re.search(pattern, upper_snapshot)[1]) > int(re.search(pattern, snapshot)[1])
    if scope == "all":
        assert page.inner_text("#mix-counts") not in snapshot
    layouts(page)
    if screenshot_theme:
        capture(page, f"web/pp-upper-desktop-{screenshot_theme}.png", through=cards.nth(3))
        page.set_viewport_size(MOBILE)
        capture(page, f"web/pp-upper-mobile-{screenshot_theme}.png")
    for mode, total, text in [("typical", typical, snapshot), ("upper", upper, upper_snapshot),
                              ("typical", typical, snapshot)]:
        assert select(mode) == total and estimate_ms(page) == 0
        assert panel.inner_text() == text
    return upper


def switch_cost(page, mod, scope="all"):
    samples = []
    totals = {}
    for client in ["lazer", "stable"] * 4:
        page.click(f'button[data-client="{client}"]')
        samples.append(float(results(page, mod, client)["ms"]))
        note = page.inner_text("#profile-note")
        if client == "lazer":
            assert earned_pp(page) is None
            assert "还没有 lazer 的彩黄比记录，先按全服平均算" in note and "重拖" not in note, note
        else:
            assert earned_pp(page) is not None
            assert "已计入个人彩黄比（224 局）" in note, note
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


def calibrate(page):
    page.click("#cal-toggle")
    page.click("#cal-slider")
    page.fill("#cal-offset", "-0.3")
    page.click("#cal-apply")
    page.locator("#cal-reset").wait_for()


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
    calibrate(page)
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
    records = page.evaluate("""async () => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open("osu-star-v5-local"));
        try {
            return await read(db.transaction("profiles").objectStore("profiles").getAll());
        } finally { db.close(); }
    }""")
    # Keep both raw records in the comparison when switching prediction modes.
    assert len(records) == 2
    slot, = [row for row in records if row.get("__v5ProfileSlot") == 1]
    assert slot["profile"]["calibration"]
    return records


def migration_snapshot(page, *, seed=False, strip_pairs=False):
    """Simulate the previous release in this test's private IndexedDB before navigating to PP."""
    snapshot = page.evaluate("""async ([seed, stripPairs, solver]) => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open("osu-star-v5-local"));
        try {
            const tx = db.transaction(["profiles", "plays", "ratings"], seed || stripPairs ? "readwrite" : "readonly");
            const done = new Promise((ok, fail) => {
                tx.oncomplete = ok; tx.onabort = () => fail(tx.error);
            });
            const profiles = tx.objectStore("profiles"), ratings = tx.objectStore("ratings");
            const key = "v5-s17:" + "f".repeat(32) + ":1.17";
            if (seed) ratings.put({source:"unranked", screened:true, star_pub:5.75}, key);
            const [plays, cached] = await Promise.all([
                read(tx.objectStore("plays").getAll()), read(ratings.get(key))
            ]);
            const version = plays[0].modelVersion, profileKey = [version, solver];
            const [slot, bare] = await Promise.all([read(profiles.get(profileKey)), read(profiles.get(version))]);
            const profile = slot?.profile;
            const isolated = slot == null ? bare == null : slot.__v5ProfileSlot === 1 &&
                slot.legacy === (bare == null ? null : JSON.stringify(bare));
            let legacy = bare ?? null;
            if (seed) {
                // Leave only the old release's model key. Its deliberately stale
                // fit must be recomputed on the first PP refresh without a signal.
                profiles.delete(profileKey);
                legacy = {...profile, solverVersion:"ou730-n30-13", level:profile.level + 1, u:[0,0,0,0],
                    calibration:{...profile.calibration, baseLevel:profile.calibration.baseLevel + 1}};
                profiles.put(legacy, version);
            }
            if (stripPairs) {
                for (const {modelVersion, play} of plays) {
                    const {ratioV1, ratioApp, ratioClient, ...legacy} = play;
                    tx.objectStore("plays").put({modelVersion, play:legacy}, [modelVersion, play.id]);
                }
            }
            const keys = await read(profiles.getAllKeys());
            await done;
            return {profile, legacy, plays, cached, isolated, keys};
        } finally { db.close(); }
    }""", [seed, strip_pairs, SOLVER])
    assert snapshot.pop("isolated")
    version = snapshot["plays"][0]["modelVersion"]
    keys = [version] if snapshot["legacy"] else []
    if not seed and snapshot.get("profile"):
        keys.append([version, SOLVER])
    assert snapshot.pop("keys") == keys
    return snapshot


def verify_backfill(ctx, server, client):
    """Re-import the identical bytes after downgrading only the stored play records."""
    page = ctx.new_page()
    name, (data, count) = ("scores.db", fixture()) if client == "stable" else ("client.realm", realm_fixture())
    source = dict(name=name, mimeType="application/octet-stream", buffer=data)

    def upload():
        start = len(server.log)
        e2e.load(page, server.base + "/tizhi/")
        page.set_input_files("#local-files", source)
        # The summary is already populated on the second visit. Wait for the new import.
        wait(page, "s => document.querySelector('#status').textContent.includes(s)", f"已匹配 {count} / {count} 局")
        requests = e2e.paths(server.log[start:])
        assert not any(path.startswith("/pp/") or path == PP_INDEX for path in requests), requests

    def visit_pp():
        pp_link(page)
        if client == "lazer":
            page.click('button[data-client="lazer"]')
            results(page, client=client)
        return page.inner_text("#profile-note")

    upload()
    calibrate(page)
    fresh = migration_snapshot(page, strip_pairs=True)
    assert fresh["profile"]["calibration"]["delta"] == -.3
    assert len(fresh["plays"]) == count
    for row in fresh["plays"]:
        p = row["play"]
        assert p["ratioClient"] == client and 0 <= p["ratioApp"] <= p["ratioV1"] <= 1
    old = visit_pp()
    assert "还没算进个人彩黄比" in old and "重拖" in old, old
    assert earned_pp(page) is None
    upload()
    assert migration_snapshot(page) == fresh
    assert page.is_visible("#cal-reset")
    restored = visit_pp()
    # Only the NM row of the three-rate Realm fixture is eligible on initial load.
    n = count if client == "stable" else 1
    assert f"已计入个人彩黄比（{n} 局）" in restored and "重拖" not in restored, restored
    assert earned_pp(page) is not None
    if client == "lazer":
        # One chart at all three rates, including the 32 tail judgements.
        # The stronger DT replaces NM without adding a second bonus.
        def one_score(sr):
            app = (300 * 320 + 100 * 300 + 54 * 200) / (454 * 320)
            return round(8 * (sr - .15)**2.2 * (5 * app - 4) * (1 + .1 * 454 / 1500) + 416.6667 * .005)

        assert earned_pp(page) == one_score(2.16393)
        assert "高约" in page.get_attribute("#profile-note", "title")
        follow_lazer_card(page, server, page.locator(CARDS).first)
        visit_pp()
        page.click("#load-rates")
        page.locator('#pp-estimate[data-scope="all"]').wait_for()
        assert "已计入个人彩黄比（3 局）" in page.inner_text("#profile-note")
        assert earned_pp(page) == one_score(2.83352)
        follow_lazer_card(page, server, page.locator(CARDS).first)
        assert migration_snapshot(page) == fresh
        check_root(page, server)
        # With no PP link, all three local ratings contribute even offline.
        params = json.loads((e2e.MODEL / "frozen_v5_plugin_params.json").read_bytes())
        start = len(server.log)
        ctx.set_offline(True)
        try:
            expected = page.evaluate("""async ([{profile, plays}, params]) => {
                const {exampleRating} = await import('./js/v5/example.js');
                const {predictAccuracy} = await import('./js/v5/personal-predictor.js');
                const {convertV1G2c, expectedGapG2c} = await import('./js/v5/rates.js?v=20270101b');
                const residuals = plays.map(({play:p}) => p.ratioV1 - p.ratioApp -
                    expectedGapG2c(p.ratioV1, p, 'lazer')).sort((a,b) => a-b);
                const map = {rating:exampleRating(1), rate:1, od:8};
                const v1 = predictAccuracy(profile, map.rating, {params}).acc;
                const show = du => (convertV1G2c(v1, map, 'lazer', du).display * 100).toFixed(2) + '%';
                return [show(residuals[1] * 3 / 13), show(0)];
            }""", [fresh, params])
            page.click("#acc-lazer")
            assert expected[0] != expected[1] and page.inner_text("#prediction") == expected[0], expected
        finally:
            ctx.set_offline(False)
        assert not server.log[start:], e2e.paths(server.log[start:])


def check_insertions(page):
    """Rescore the stable NM fixture from the imported fractions and official SR."""
    index = json.loads(gzip.decompress((e2e.DOCS / PP_INDEX.lstrip("/")).read_bytes()))
    sr = {row[0]: row[2] / index["scale"] for row in index["rows"]}
    bids = {r[1].hex(): r[0] for r in e2e.catalog_records().values()}
    best = {}
    for row in migration_snapshot(page)["plays"]:
        play = row["play"]
        assert play["ratioClient"] == "stable" and play["rate"] == 1
        bid = bids[play["md5"]]
        pp = 8 * (sr[bid] - .15)**2.2 * (5 * play["ratioApp"] - 4) * (1 + .1 * min(1, play["total"] / 1500))
        if pp > best.get(bid, 0):
            best[bid] = pp

    def total(scores):
        top = sorted(scores.values(), reverse=True)[:1000]
        return sum(pp * .95**i for i, pp in enumerate(top)) + 416.6667 * (1 - .995**len(top))

    base = total(best)
    result = page.evaluate("window.ppResult")
    assert len(best) == result["earned"]["count"] and abs(base - result["earned"]["total"]) < 1e-9
    assert round(base) == earned_pp(page) and result["estimate"]["total"] >= base
    labels = page.locator(CARDS).evaluate_all("""cards => cards.map(c =>
        [+c.dataset.bid, c.querySelector('.gain')?.textContent ?? null])""")
    assert len(labels) == len(result["results"]) == 30
    for (bid, label), row in zip(labels, result["results"]):
        assert bid == row["bid"]
        expected = total({**best, bid: max(row["pp"], best.get(bid, 0))}) - base
        assert abs(expected - row["netGain"]) < 1e-9, (bid, expected, row)
        assert label == (f"总PP +{expected:.1f}" if expected >= .05 else None), (bid, expected, label)


def verify_recorded_best(ctx, server):
    """Go through the real stable importer, worker, list and total in a fresh journal."""
    page = ctx.new_page()
    # Freeze only the age calculation so that the monthly fixtures do not
    # drift across the 90-day boundary between test runs.
    page.add_init_script("""(() => {
        if (!location.pathname.endsWith('/pp/')) return;
        const send = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(message, ...args) {
            if (message?.options?.estimateMode) {
                message.options.nowMs = Date.UTC(2026, 11, 31, 12);
                this.addEventListener('message', e => {window.ppResult = e.data}, {once:true});
            }
            return send.call(this, message, ...args);
        };
    })()""")
    data, count = fixture(with_best=True)
    e2e.load(page, server.base + "/tizhi/")
    page.set_input_files("#local-files", dict(name="scores.db", mimeType="application/octet-stream", buffer=data))
    wait(page, "n => document.querySelector('#summary').textContent.includes('已匹配 ' + n + ' 局')", count)
    pp_link(page)
    page.uncheck("#exclude-played")
    results(page)
    extreme = page.locator(CARDS + '[data-bid="5269878"][data-mod="nm"]')
    playable = page.locator(CARDS + '[data-bid="5510352"][data-mod="nm"]')
    # Derive the actual stable score from the 320 counts, independently of the forecast.
    def actual_pp(sr, total, goods):
        app = ((total - goods) * 320 + goods * 200) / (total * 320)
        return 8 * (sr - .15)**2.2 * (5 * app - 4) * 1.1

    best = actual_pp(10.07091, 9346, 140)
    played_pp = actual_pp(7.27270, 6300, 94)

    def check_best():
        assert page.inner_text("#bp1") == f"BP1 {best:.0f} pp (NM)"
        assert page.get_attribute("#bp1", "title").endswith("99.50%")
        assert not extreme.count()
        assert earned_pp(page) == 6927

    def check_list(mode):
        check_best()
        assert page.locator(CARDS).first.get_attribute("data-bid") == "5510352"
        pp = float(playable.locator(".expected strong").inner_text())
        acc = float(playable.locator(".expected b").inner_text()[:-1])
        assert pp < played_pp and acc < 99.50
        assert playable.locator(".pb").text_content() == f"已有 PB {played_pp:.1f} pp · 99.50%"
        assert playable.locator(".pb-note").inner_text() == "低于已有 PB"
        assert "发挥上沿" in playable.locator(".pb-note").get_attribute("title")
        assert not playable.locator(".gain").count()
        # The last run was over 90 days ago and below this player's prior.
        # V5 directly predicts 96.9515 / 97.9479%, with pure axis contrasts.
        # S1-s17 int16 at the +.012 offset changes only the 320 ACC and PP.
        expected = {"typical": (428.4, 96.95, "+1.29%"), "upper": (468.1, 97.95, "+0.91%")}
        actual = (pp, acc, playable.locator(".influence b span").inner_text())
        assert actual == expected[mode], actual
        assert estimate(page) == {"typical": 8889, "upper": 9588}[mode]

    check_list("typical")
    check_insertions(page)
    initial = page.locator(CARDS).all_inner_texts()
    layouts(page)
    capture(page, "web/pp-pb-desktop.png", through=page.locator(CARDS).nth(2))
    page.set_viewport_size({"width": 365, "height": 1280})
    capture(page, "web/pp-pb-mobile.png")
    page.click('button[data-basis="peak"]')
    assert results(page)["basis"] == "peak"
    check_best()
    assert playable.locator(".expected b").inner_text() == "98.78%"
    assert playable.locator(".pb").text_content() == f"已有 PB {played_pp:.1f} pp · 99.50%"
    page.click('button[data-basis="current"]')
    assert results(page)["basis"] == "current"
    page.click(GAIN)
    assert results(page)["sort"] == "gain" and not playable.count()
    assert page.locator(CARDS + " .gain").count() == 30
    page.fill("#query", "5510352")
    page.locator("#empty").wait_for()
    assert all(word in page.inner_text("#empty") for word in ("暂无可涨分谱", "发挥上沿", "ACC"))
    assert not page.locator(CARDS).count() and estimate_ms(page) == 0
    page.click(PP)
    playable.wait_for()
    assert page.input_value("#query") == "5510352"
    page.fill("#query", "")
    assert results(page)["sort"] == "pp" and page.locator(CARDS).all_inner_texts() == initial
    page.check("#exclude-played")
    results(page)
    check_best()
    assert not playable.count()
    unplayed = page.locator(CARDS).all_inner_texts()
    for mode in ("upper", "typical"):
        page.click(f'button[data-estimate-mode="{mode}"]')
        results(page)
        assert not playable.count()
        assert (page.locator(CARDS).all_inner_texts() == unplayed) == (mode == "typical")
        page.uncheck("#exclude-played")
        results(page)
        check_list(mode)
        page.check("#boost")
        results(page)
        check_list(mode)
        page.uncheck("#boost")
        results(page)
        page.select_option("#min-acc", "99")
        results(page)
        assert not playable.count()
        check_best()
        page.select_option("#min-acc", "95")
        results(page)
        if mode == "upper":
            page.check("#exclude-played")
            results(page)
    assert page.locator(CARDS).all_inner_texts() == initial

    # A PB cannot make the extreme chart eligible, even at the lowest filter.
    # The total uses the stable PB only at NM, including in the all-rate scope.
    page.fill("#query", "5269878")
    page.select_option("#min-acc", "90")
    for mode in ("typical", "upper"):
        page.click(f'button[data-estimate-mode="{mode}"]')
        page.locator("#empty").wait_for()
        check_best()
        page.click('button[data-client="lazer"]')
        page.locator("#empty").wait_for()
        assert earned_pp(page) is None
        assert int(re.search(r"BP1 (\d+) pp", page.inner_text("#bp1"))[1]) < round(best)
        page.click('button[data-client="stable"]')
        page.locator("#empty").wait_for()
        check_best()
        page.click('button[data-mod="dt"]')
        page.locator("#empty").wait_for()
        assert page.get_attribute("#pp-estimate", "data-scope") == "all"
        check_best()
        page.click('button[data-mod="nm"]')
        page.locator("#empty").wait_for()
        check_best()
    # The HT card has no same-speed PB. The imported NM score still blocks a gain.
    page.click('button[data-mod="ht"]')
    page.fill("#query", "5510352")
    slower = page.locator(CARDS + '[data-bid="5510352"][data-mod="ht"]')
    slower.wait_for()
    assert not slower.locator(".pb, .gain").count()
    assert slower.locator(".pb-note").text_content() == f"低于 NM PB {played_pp:.1f} pp"
    assert earned_pp(page) == 6927 and estimate_ms(page) == 0
    layouts(page)

    # The chart has a stale low retry. Its normal chart-page retry must not
    # replace the PP forecast, either at the lifted level or at the prior.
    snapshot = migration_snapshot(page)
    page.fill("#query", "")
    page.click('button[data-mod="nm"]')
    results(page)
    for mode, label, v1, display in [("upper", "发挥上沿", "97.95%", "97.36%"),
                                    ("typical", "常态", "96.95%", "96.32%")]:
        if mode == "typical":
            pp_link(page)
            page.uncheck("#exclude-played")
        page.click('button[data-client="lazer"]')
        results(page, client="lazer")
        assert page.get_attribute("#pp-estimate", "data-estimate-mode") == mode
        assert playable.locator(".expected b").inner_text() == display
        follow_lazer_card(page, server, playable)
        wait(page, "s => document.querySelector('#confidence').textContent === s", "PP 推荐 · " + label)
        assert page.inner_text("#prediction") == display
        assert "对应V1" + v1 in re.sub(r"\s+", "", page.inner_text("#gap"))
        assert migration_snapshot(page) == snapshot


def verify_curve(page, rate):
    card = page.locator(CARDS).first
    text, bid = card.inner_text(), card.get_attribute("data-bid")
    assert card.locator('a[href^="https://osu.ppy.sh/"]').count() == 1
    suffix = {.75: "&mod=HT", 1: "", 1.5: "&mod=DT"}[rate]
    assert card.locator(".curve").get_attribute("href").endswith(f"#b={bid}{suffix}")
    card.locator(".curve").click()
    e2e.ready(page, rate, "离线目录")
    assert f"b={bid}" in page.url
    assert page.get_attribute("#acc-stable", "aria-pressed") == "true"
    assert page.get_attribute("#acc-lazer", "aria-pressed") == "false"
    assert page.inner_text("#star") in text and page.inner_text("#prediction") in text, text
    assert "相邻间隔 ≤ 95 ms" in page.text_content("#acc-info")
    assert "相邻间隔 ≤ 95 ms" in page.locator("#impacts .impact span").nth(2).get_attribute("title")
    before = stored_profiles(page)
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
    page.click("#acc-lazer")
    lazer = readings()
    assert lazer[4:] == current[4:] and lazer[0] != current[0]
    page.click("#acc-stable")
    assert readings() == current and stored_profiles(page) == before


def follow_lazer_card(page, server, card, *, preview=False):
    bid, mod = card.get_attribute("data-bid"), card.get_attribute("data-mod")
    od = card.locator(".credits").inner_text().rsplit("OD ", 1)[1]
    star = card.locator(".comparison strong").inner_text()
    expected = card.locator(".expected b").inner_text()
    link = card.locator(".curve")
    query = parse_qs(urlsplit(link.get_attribute("href")).fragment)
    assert query["b"] == [bid] and query["client"] == ["lazer"] and query["od"] == [od], query
    assert query.get("mod", ["NM"]) == [mod.upper()]
    assert set(query) <= {"b", "client", "od", "mod", "basis"}, query
    start = len(server.log)
    link.click()
    e2e.ready(page, {"nm": 1, "ht": .75, "dt": 1.5}[mod], "离线目录")
    assert not set(e2e.paths(server.log[start:])).intersection((PP_INDEX, *RATIO_FILES))
    assert page.evaluate("sessionStorage.getItem('v5-curve-ratio')") is None
    assert page.get_attribute("#acc-lazer", "aria-pressed") == "true"
    assert page.get_attribute("#acc-stable", "aria-pressed") == "false"
    assert page.inner_text("#star") + "★" == star
    if preview:
        assert page.is_visible("#cold") and page.is_hidden("#personal")
        assert page.is_visible("#pp-preview") and page.inner_text("#pp-preview").endswith(expected)
    else:
        assert page.is_hidden("#pp-preview")
        assert page.inner_text("#prediction") == expected, (bid, expected, page.inner_text("#prediction"))


def verify_lazer_curve(page, server, payload):
    pp_link(page)
    page.click('button[data-mod="ht"]')
    results(page, "ht")
    cards = page.locator(CARDS)
    stable = cards.evaluate_all("""cards => Object.fromEntries(cards.map(card =>
        [card.dataset.bid, card.querySelector('.expected b').textContent]))""")
    page.click('button[data-client="lazer"]')
    results(page, "ht", "lazer")
    # Match by chart, not rank. Choose a non-default OD so ignoring the link is detectable.
    rows = cards.evaluate_all("""cards => cards.map(card =>
        [card.dataset.bid, card.querySelector('.credits').textContent.split('OD ').at(-1)])""")
    bid, od = max((row for row in rows if row[0] in stable), key=lambda row: abs(float(row[1]) - 8))
    assert 0 <= float(od) <= 12 and float(od) != 8
    before = migration_snapshot(page)
    follow_lazer_card(page, server, page.locator(CARDS + f'[data-bid="{bid}"]'))
    assert float(page.inner_text("#prediction")[:-1]) < float(stable[bid][:-1])
    gap = re.sub(r"\s+", "", page.inner_text("#gap"))
    assert gap.startswith("对应V1" + stable[bid]) and gap.endswith("★"), gap
    assert "V1 稳打 96%" in page.get_attribute("#gap", "title")
    info = page.text_content("#acc-info")
    assert all(s in info for s in ("V1", "lazer 305", "OD", "彩黄比")), info

    for width in (1360, 390, 365):
        page.set_viewport_size({**MOBILE, "width": width})
        page.evaluate("() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok())))")
        issues = page.evaluate("""() => {
            const nodes = document.querySelectorAll(
                'html, body, #personal, #acc-basis, #acc-basis .pills, #acc-basis button, #gap, #net-impact'
            );
            return [...nodes].filter(el => el.scrollWidth > el.clientWidth)
                .map(el => [el.id || el.className || el.tagName, el.scrollWidth, el.clientWidth]);
        }""")
        assert not issues, (width, issues)
        if server.mount:
            capture(page, f"web/acc-lazer-305-{width}.png", full=True)
    page.set_viewport_size(DESKTOP)
    page.click("#edit")
    with page.expect_download() as download:
        page.click("#export")
    assert e2e.check_export(download.value, payload["player"]["n"]) == payload
    page.click("#profile [data-close]")
    assert migration_snapshot(page) == before

    def fixed_readings():
        return page.locator("#star, #dan, #impacts .impact b:first-of-type, #net-stars").all_inner_texts()

    start = len(server.log)
    fixed, lazer = fixed_readings(), page.inner_text("#personal")
    assert len(fixed) == 7
    page.click("#acc-stable")
    assert page.get_attribute("#acc-stable", "aria-pressed") == "true"
    assert page.get_attribute("#acc-lazer", "aria-pressed") == "false"
    assert page.inner_text("#prediction") == stable[bid] and "96%" in page.inner_text("#gap")
    assert fixed_readings() == fixed and migration_snapshot(page) == before
    page.click("#acc-lazer")
    assert page.inner_text("#personal") == lazer and migration_snapshot(page) == before
    page.click("details.advanced summary")
    page.select_option("#method", "P2_prior_gh")
    assert "对应 V1" in page.inner_text("#gap") and "★" not in page.inner_text("#gap")
    page.select_option("#method", "P1_prior")
    assert page.inner_text("#personal") == lazer
    assert not server.log[start:], e2e.paths(server.log[start:])
    # This player's HT link carries a nonzero S1 row but no lazer history.
    # The frozen row gives 96.09%. G2c gives 96.05% at HT and 84.38% at NM.
    assert bid == "5540799"
    page.click("#acc-curve-panel summary")
    page.locator("#acc-curve-body").wait_for()
    for rate, expected in ((None, "96.09%"), (1, "84.38%"), (.75, "96.05%")):
        if rate is not None:
            page.click(f'button[data-rate="{rate}"]')
            e2e.ready(page, rate, "离线目录")
        assert page.inner_text("#prediction") == expected, (rate, page.inner_text("#prediction"))
        assert page.inner_text("#acc-curve-pin").endswith(expected)
    assert not set(e2e.paths(server.log[start:])).intersection((PP_INDEX, *RATIO_FILES))
    pp_link(page)
    page.click('button[data-basis="peak"]')
    page.click('button[data-client="lazer"]')
    assert results(page, client="lazer")["basis"] == "peak"
    follow_lazer_card(page, server, page.locator(CARDS).first)
    assert page.get_attribute("#acc-peak", "aria-pressed") == "true"


def verify_pp_basis(page, payload, current):
    assert page.is_hidden("#unranked-reminder")
    assert "当前 96% 水平" in page.inner_text("#level-label")
    before = stored_profiles(page)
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
    assert earned_pp(page) is None
    assert page.inner_text("#unranked-count") == "1"
    page.click("#unranked-reminder a")
    assert page.url == base + "/tizhi/#unranked"
    page.locator("#unranked[open] #unranked-choose:enabled").wait_for()
    assert page.is_checked("#unranked-pending")
    e2e.mobile(page)


def check_root(page, server, *, cold=False):
    start = len(server.log)
    e2e.load(page, server.base + "/")
    e2e.check_preload(page, server.log, start, cold=cold)
    assert page.get_attribute("#acc-stable", "aria-pressed") == "true"
    assert page.get_attribute("#acc-lazer", "aria-pressed") == "false"


def pp_retry(ctx, server):
    page = ctx.new_page()
    start = len(server.log)
    with e2e.broken_catalog(page, e2e.CATALOG[2]) as attempts:
        page.goto(server.base + "/pp/")
        page.locator("#empty #retry").wait_for()
        assert "谱面目录没下载成功" in page.inner_text("#empty")
        assert len(attempts) == 3, attempts
        assert not page.locator(CARDS).count()
    page.click("#retry")
    results(page)
    assert page.is_hidden("#empty")
    requests = e2e.paths(server.log[start:])
    assert not any(SHARD in p for p in requests), requests
    assert all(requests.count(p) == 1 for p in e2e.CATALOG), requests


def recommendations(ctx, server):
    base, log = server.base, server.log
    page = ctx.new_page()
    check_root(page, server, cold=True)
    e2e.mobile(page)
    neutral = pp_link(page)
    assert neutral["sort"] == "pp" and earned_pp(page) is None
    assert page.is_hidden("#pp-basis") and page.is_hidden("#unranked-reminder")
    assert page.is_visible("#target") and page.input_value("#min-acc") == "95"
    preview = estimate(page, "nm", "按试看水平")
    assert PP_INDEX in e2e.paths(log) and not any(SHARD in p for p in e2e.paths(log))
    assert all(e2e.paths(log).count(path) == 1 for path in RATIO_FILES)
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
    assert all(word in page.inner_text("#info") for word in ("彩黄比", "OD", "305", "发挥上沿", "+0.49★"))
    help_text = page.inner_text("#info")
    assert all(word in help_text for word in ("随手一把", "同步更新", "推荐列表", "停用上次准度修正",
               "已有 PB", "同端同速", "仅 NM 估算", "全 Mod", "预计涨总 PP")), help_text
    assert "切换只改这张卡片" not in help_text
    assert page.locator("[data-lift-stars]").all_text_contents() == ["0.49", "0.49"]
    e2e.mobile(page)
    page.click("#info [data-close]")
    page.click("#theme")
    page.click('button[data-client="lazer"]')
    results(page, client="lazer")
    follow_lazer_card(page, server, page.locator(CARDS).first, preview=True)
    pp_link(page)
    screenshots = bool(server.mount)
    payload, current = journal(page, base, screenshots)
    snapshot = migration_snapshot(page, seed=True)
    assert len(snapshot["plays"]) == 224 and snapshot["cached"]["star_pub"] == 5.75
    assert snapshot["profile"]["solverVersion"] == SOLVER
    assert snapshot["legacy"]["solverVersion"] == "ou730-n30-13"
    assert snapshot["profile"]["calibration"]["delta"] == -.3
    if not server.mount:
        # Exercise the IndexedDB-only fallback here and Web Locks on Pages.
        page.add_init_script("Object.defineProperty(navigator, 'locks', {value:undefined})")
    # Inspect only the field names at the ranking worker boundary.
    page.add_init_script("""(() => {
        if (!location.pathname.endsWith('/pp/')) return;
        const send = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(message, ...args) {
            const plays = message?.state?.plays;
            if (plays?.length) {
                const allowed = 'hasSource,md5,rate,ratioApp,ratioClient,ratioV1';
                window.checkedPlays = plays.filter(p => Object.keys(p).sort().join(',') === allowed).length;
            }
            return send.call(this, message, ...args);
        };
    })()""")
    first = pp_link(page)
    assert page.evaluate("window.checkedPlays") == len(snapshot["plays"])
    nm_estimate_ms = estimate_ms(page)
    assert "已计入个人彩黄比（224 局）" in page.inner_text("#profile-note")
    # This synthetic player hits yellow rather than rainbow on every 300.
    ratio_title = page.get_attribute("#profile-note", "title")
    assert "320" in ratio_title and "低" in ratio_title and "百分点" in ratio_title, ratio_title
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
               "nm_upper": verify_estimate_modes(page, "nm", "dark" if screenshots else None),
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
    metrics["gain"] = verify_gain_sort(page)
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
    metrics["all_upper"] = verify_estimate_modes(page, "all", "light" if screenshots else None)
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
    verify_lazer_curve(page, server, payload)
    # Reopen / with a profile and no hash. Both the first paint and the first
    # manual switch must remain independent of the ranking service.
    reopened = ctx.new_page()
    check_root(reopened, server)
    assert reopened.is_visible("#personal")
    start = len(log)
    reopened.click("#acc-lazer")
    assert reopened.get_attribute("#acc-lazer", "aria-pressed") == "true"
    assert migration_snapshot(reopened) == snapshot
    assert not log[start:], e2e.paths(log[start:])
    print(base, json.dumps(metrics, ensure_ascii=False), flush=True)
    return payload, current


def setup(ctx, base, payload, current):
    def login(ws):
        ws.send(json.dumps({"state": {"number": 0}, "client": "stable", "profile": {"name": "Luna"}}))
    ctx.route_web_socket("**/websocket/v2", login)
    page = ctx.new_page()
    response = page.goto(base + "/setup.html")
    assert response.ok and page.evaluate("!crossOriginIsolated")
    assert "0.5.3" in page.inner_text("body")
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
                    with context(browser, server) as retry:
                        pp_retry(retry, server)
                    with context(browser, server) as pending:
                        pending_only(pending, server.base)
                    if mount:
                        with context(browser, server) as recorded:
                            verify_recorded_best(recorded, server)
                        for client in ("stable", "lazer"):
                            with context(browser, server) as old:
                                verify_backfill(old, server, client)
            with patch.object(e2e, "DOCS", TOSU), e2e.site("/osu-star-web/osu-star-tosu") as server:
                with context(browser, server) as ctx:
                    setup(ctx, server.base, payload, current)
    print("PASS 3/3 | local, Pages, tosu | 2/2 IndexedDB backfills | 0 HTTP errors | 15 screenshots", flush=True)


if __name__ == "__main__":
    main()
