"""Windows smoke test. Run python -B tests/v5-spark-browser.py with installed Chrome."""
import asyncio
import gzip
import importlib.util
import json
import os
import subprocess
import tempfile
import zipfile
from functools import partial
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("e2e", HERE / "v5-e2e-browser.py")
e2e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e2e)
wait = e2e.wait
SPARK = "/js/v5/model/weights_v5_spark_fp32.bin"


def files(folder):
    charts = json.loads(gzip.decompress((HERE / "fixtures/v5-spark.json.gz").read_bytes()))
    songs = folder / "Songs"
    songs.mkdir()
    archive = folder / "Spark.osz"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as pack:
        for bid in ["5621568", "545786", "1545542"]:
            od, events = charts[bid]
            lines = ["osu file format v14", "[General]", "Mode:3", "[Metadata]", "Title:Spark " + bid,
                     "Artist:Fixture", "Version:" + bid, "[Difficulty]", "CircleSize:4", f"OverallDifficulty:{od}",
                     "[TimingPoints]", "0,500,4,1,0,80,1,0", "[HitObjects]"]
            t = 0
            for dt, lane, duration in events:
                t += dt
                data = "1,0,0" if duration < 0 else f"128,0,{t+duration}"
                lines.append(f"{64+lane*128},192,{t},{data}:0:0:0:")
            file = songs / (bid + ".osu")
            file.write_bytes("\r\n".join(lines).encode())
            pack.write(file, file.name)
    return songs / "5621568.osu", songs, archive


def cached(page):
    return page.evaluate("""() => new Promise((resolve,reject) => {
        const open = indexedDB.open('osu-star-v5-local');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result, req = db.transaction('ratings').objectStore('ratings').getAll();
            req.onsuccess = () => { db.close(); resolve(req.result); };
            req.onerror = () => reject(req.error);
        };
    })""")


def layout(page):
    for width in (390, 1360):
        page.set_viewport_size({"width": width, "height": 844})
        for theme in ("dark", "light"):
            page.emulate_media(color_scheme=theme)
            page.evaluate("() => new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(() => ok())))")
            assert page.evaluate("""() => {
                const rect = s => document.querySelector(s).getBoundingClientRect();
                const controls = ['#spark-mode','#spark-label','.spark-mode .badge'].map(rect);
                const center = r => r.top+r.height/2;
                const button = rect('#spark-full'), card = rect('#spark-info');
                return document.documentElement.scrollWidth <= innerWidth &&
                    controls.every((r,i) => r.width && r.left >= 0 && r.right <= innerWidth &&
                      (!i || r.left > controls[i-1].right && Math.abs(center(r)-center(controls[0])) < 2)) &&
                    button.left >= card.left && button.right <= card.right && button.bottom <= card.bottom;
            }"""), (theme, width)
            for selector in ("#spark-mode", "#spark-full"):
                assert page.locator(selector).evaluate("""el => {
                    el.scrollIntoView({block:'center'});
                    const r = el.getBoundingClientRect();
                    return el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
                }"""), (theme, width, selector)


def comparisons(page):
    page.fill("#od", "0")
    # All three actions occur before the first worker reply can be dispatched.
    assert page.evaluate("""() => {
        const compare = document.querySelector('#compare'), od = document.querySelector('#od');
        compare.click();
        od.value = '10';
        od.dispatchEvent(new Event('input'));
        if (compare.disabled) return false;
        compare.click();
        return compare.disabled;
    }""")
    wait(page, "document.querySelector('#comparison').textContent.includes('OD 10')")
    page.fill("#od", "11")
    assert "★" not in page.inner_text("#comparison")
    page.click("#compare")
    assert page.locator("#od:invalid").count() and page.is_enabled("#compare")
    page.fill("#od", "0")
    page.evaluate("""() => {
        document.querySelector('#compare').click();
        document.querySelector('[data-rate="1.5"]').click();
    }""")
    e2e.ready(page, 1.5, "本地谱面")
    assert "★" not in page.inner_text("#comparison")
    page.evaluate("""() => {
        document.querySelector('#compare').click();
        const menu = document.querySelector('#legacy');
        menu.value = 'v3';
        menu.dispatchEvent(new Event('change'));
    }""")
    assert page.is_enabled("#compare") and "★" not in page.inner_text("#comparison")


def recovery(browser, server):
    with browser.new_context() as ctx:
        page = ctx.new_page()
        errors, attempts = [], []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        ctx.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        ctx.add_init_script("localStorage.setItem('v5-spark-mode', '1')")
        data = bytearray((e2e.DOCS / SPARK.lstrip("/")).read_bytes())
        data[-1] ^= 1

        def corrupt_once(route):
            attempts.append(route.request.url)
            if len(attempts) == 1:
                route.fulfill(body=bytes(data), content_type="application/octet-stream")
            else:
                route.continue_()

        ctx.route("**" + SPARK + "*", corrupt_once)
        start = len(server.log)
        page.goto(server.base + "/")
        page.locator("#rate-retry").wait_for()
        assert "校验失败" in page.inner_text("#status") and len(attempts) == 1
        assert page.text_content("#raw-star") == "—" and page.is_hidden("#stream")
        page.click("#rate-retry")
        e2e.ready(page, 1, "示例谱面")
        wait(page, "document.querySelector('#curve-note').textContent.includes('已计算 76')")
        assert len(attempts) == 2 and cached(page) == []
        page.goto(server.base + "/?linked#b=697605&mod=DT")
        e2e.ready(page, 1.5, "离线目录")
        assert "目录查表" in page.text_content("#raw-context")
        page.fill("#search", "Neon Skyline")
        page.locator("#results button").filter(has_text="示例").first.click()
        e2e.ready(page, 1, "示例谱面")
        assert "Spark" in page.text_content("#raw-context")
        assert abs(float(page.text_content("#raw-star")) - 5.6254935265) < 1e-5
        bad = ("[General]\rMode:3\r[Difficulty]\rCircleSize:4\rOverallDifficulty:8\r"
               "[HitObjects]\r64,192,100,128,0,50:0:0:0:")
        page.set_input_files("#maps", dict(name="bad.osu", mimeType="text/plain", buffer=bad.encode()))
        wait(page, "document.querySelector('#model').textContent === '未能计算'")
        assert "长条尾" in page.inner_text("#status")
        assert page.text_content("#star") == "—" and page.is_hidden("#stream")
        assert not page.locator("#segments path[d], #curve path[d]").count()
        assert not [p for p in e2e.paths(server.log[start:]) if p.endswith(".wasm") or "weights_s" in p]
        assert not errors, errors
        print("PASS corrupt weight rejection, retry, automatic curve, direct link, sample and invalid hold")


def smoke(browser, server, folder):
    single, songs, pack = files(folder)
    ctx = browser.new_context()
    page = ctx.new_page()
    page.set_viewport_size({"width": 1360, "height": 960})
    cdp = ctx.new_cdp_session(page)
    errors, requests = [], []
    page.on("pageerror", lambda exc: errors.append(str(exc)))
    ctx.on("console", lambda msg: errors.append(msg.text) if msg.type == "error" else None)
    ctx.on("response", lambda r: errors.append((r.status, r.url)) if r.status >= 400 else None)

    def record(route):
        requests.append(route.request.url)
        route.continue_()

    # Context routes include the dedicated worker. Cross-check on the server
    # to catch worker requests even if a browser misses a routing event.
    ctx.route("**/*", record)
    page.goto(server.base + "/")
    e2e.ready(page, 1, "示例谱面")
    assert not page.is_checked("#spark-mode")
    assert not any("spark" in url for url in requests)
    page.click("#dan-help")
    page.click("#acc-help")
    page.click("#acc-curve-panel summary")
    page.locator("#acc-curve path").first.wait_for()
    page.check("#spark-mode")
    wait(page, "document.querySelector('#model').textContent.includes('极速省流')")
    assert page.is_hidden("#acc-info") and page.is_hidden("#dan-info")
    assert page.locator("#acc-curve path").count() == 0
    assert page.is_disabled("#method") and page.is_disabled("#dual")
    assert page.evaluate("localStorage.getItem('v5-spark-mode')") == "1"
    requests.clear()
    start = len(server.log)
    page.reload()
    e2e.ready(page, 1, "示例谱面")
    assert page.is_checked("#spark-mode")
    assert abs(float(page.text_content("#raw-star")) - 5.6254935265) < 1e-5
    page.click('[data-rate="1.5"]')
    e2e.ready(page, 1.5, "示例谱面")
    assert abs(float(page.text_content("#raw-star")) - 9.2259140015) < 1e-5
    layout(page)
    e2e.drop(page, cdp, single)
    assert page.inner_text(".public-label") == "V5 Spark 谱面星数（测试版）"
    assert "14.4 KiB" in page.inner_text("#model")
    assert page.is_disabled("#dual") and page.is_visible("#spark-info")
    assert page.is_hidden("#personal") and page.is_hidden("#acc-curve-panel")
    assert "切回 V5 完整版" in page.inner_text("#dan") and page.text_content("#raw-dan") == "—"
    assert "最难段落" in page.inner_text("#hard")
    assert abs(float(page.text_content("#raw-star")) - 3.7725934982) < 1e-5
    page.click("button.account")
    page.click("#shortcut")
    page.fill(".accuracy", "97")
    page.click("#save")
    wait(page, "document.querySelector('#entry-status').textContent.includes('完整版')")
    page.click("#manual-dialog [data-close]")
    assert cached(page) == []
    for rate in [.25, 4, 1.5]:
        page.fill("#rate-num", str(rate))
        page.press("#rate-num", "Enter")
        e2e.ready(page, rate, "本地谱面")
    assert abs(float(page.text_content("#raw-star")) - 6.4424686432) < 1e-5
    wait(page, "document.querySelector('#curve-note').textContent.includes('已计算 76 个倍速')", timeout=30000)
    page.click("#in")
    assert page.inner_text("#scale") == "2×"
    e2e.mobile(page)
    page.set_input_files("#folders", songs)
    wait(page, "document.querySelectorAll('#diff-tabs button').length === 3")
    e2e.ready(page, 1, "本地谱面")
    e2e.drag_files(page, cdp, [pack])
    wait(page, "document.querySelector('#pack-title').textContent === 'Spark'")
    e2e.ready(page, 1, "本地谱面")
    page.click("#pack-batch")
    wait(page, "document.querySelector('#progress').textContent.includes('3 / 3')")
    stars = page.locator("#diff-tabs button").evaluate_all("rows => rows.map(r => +r.dataset.star)")
    assert [round(x, 2) for x in stars] == [3.77, 5.46, 10.30], stars
    assert cached(page) == []
    assert not any("/catalog/" in u for u in requests)
    e2e.choose(page, "Blue Zenith", "FOUR DIMENSIONS")
    assert page.inner_text(".public-label") == "V5 目录星数（查表免下载）"
    assert "目录查表" in page.text_content("#raw-context")
    assert page.is_visible("#acc-curve-panel") and page.is_hidden("#spark-info")
    assert page.is_enabled("#method") and page.is_disabled("#compare")
    assert page.text_content("#raw-dan") != "—"
    page.click("#pack-next")
    e2e.ready(page, 1, "本地谱面")
    assert page.is_visible("#spark-info") and page.is_hidden("#acc-curve-panel")
    assert abs(float(page.text_content("#raw-star")) - stars[0]) < 1e-5
    page.click('[data-rate="1.5"]')
    e2e.ready(page, 1.5, "本地谱面")
    assert not errors, errors
    seen = e2e.paths(server.log)
    assert not [p for p in seen + [urlsplit(u).path for u in requests] if p.endswith(".wasm") or "weights_s" in p]
    assert e2e.paths(server.log[start:]).count(SPARK) == 1
    assert sum(u.endswith(SPARK + "?v=20270101b") for u in requests) == 1
    print("PASS Spark reload, .osu, rates, curve, segments, folder, .osz, batch, catalog, IDB, 0 heavy requests")

    # Only an explicit click in the comparison pane may fetch a legacy runtime.
    before, star = cached(page), page.text_content("#raw-star")
    page.click(".advanced summary")
    n = len(server.log)
    for model in ("v4", "v3", "P1h", "CNN36"):
        page.select_option("#legacy", model)
        assert "WASM" in page.inner_text("#comparison")
        page.click("#compare")
        wait(page, "!document.getElementById('compare').disabled", timeout=60000)
        label = page.inner_text("#comparison")
        assert label.startswith(model + " · ") and "★" in label, label
        assert page.text_content("#raw-star") == star and page.is_checked("#spark-mode")
    assert cached(page) == before
    assert not any("weights_s" in p or "ssm_v5" in p for p in e2e.paths(server.log[n:]))
    print("PASS explicit Spark comparisons with v4, v3, P1h and CNN36, main star and IDB unchanged")

    page.click("#spark-full")
    e2e.ready(page, 1.5, "本地谱面")
    assert not page.is_checked("#spark-mode") and page.is_enabled("#dual")
    assert page.inner_text(".public-label") == "V5 谱面星数"
    assert page.text_content("#raw-dan") != "—" and page.is_hidden("#spark-info")
    assert "本地实算" in page.inner_text("#model")
    assert page.locator("#diff-tabs button[data-star]").count() < 3
    seen = e2e.paths(server.log)
    assert e2e.S17 in seen and any(p.endswith(".wasm") for p in seen)
    page.select_option("#legacy", label="V5 Spark（测试版）")
    page.fill("#od", "6.7")
    page.fill("#rate-num", "1.23")
    page.press("#rate-num", "Enter")
    e2e.ready(page, 1.23, "本地谱面")
    page.click("#compare")
    wait(page, "document.querySelector('#comparison').textContent.includes('4.753★')")
    assert "V5 Spark（测试版） · 1.23× · OD 6.7" in page.inner_text("#comparison")
    comparisons(page)
    page.check("#dual")
    wait(page, "document.querySelector('#model').textContent.includes('双底模')")
    page.click("#acc-curve-panel summary")
    page.locator("#acc-curve path").first.wait_for()
    assert page.evaluate("""() => {
        const get = id => document.getElementById(id);
        get('spark-mode').click();
        return !get('dual').checked && get('dual').disabled && !get('hard').textContent &&
            !get('segments').querySelector('path[d]') && !get('curve').querySelector('path[d]') &&
            get('raw-dan').textContent === '—' && get('raw-star').textContent === '—' &&
            get('acc-curve-panel').hidden && !get('acc-curve').querySelector('path') &&
            !get('diff-tabs').querySelector('[data-star]') && get('dan').textContent.includes('Spark');
    }""")
    e2e.ready(page, 1.5, "本地谱面")
    assert page.text_content("#raw-star") == star
    page.click("#spark-full")
    e2e.ready(page, 1.5, "本地谱面")
    assert page.is_enabled("#dual") and not page.is_checked("#dual")
    assert page.is_visible("#acc-curve-body")
    values = cached(page)
    assert values and all(r.get("v") and not r.get("isSpark") for r in values)
    page.reload()
    e2e.ready(page, 1, "示例谱面")
    e2e.drop(page, cdp, single)
    assert not page.is_checked("#spark-mode") and page.inner_text("#model") == "本地实算"
    page.click("#manual")
    page.fill(".accuracy", "96.32")
    page.click("#save")
    page.locator("#personal").wait_for()
    prediction = page.inner_text("#prediction")
    assert "%" in prediction
    before = cached(page)
    page.check("#spark-mode")
    e2e.ready(page, 1, "本地谱面")
    assert page.is_hidden("#personal") and page.text_content("#prediction") == "—"
    assert page.is_hidden("#effects") and page.is_hidden("#dan-group")
    assert cached(page) == before
    page.uncheck("#spark-mode")
    e2e.ready(page, 1, "本地谱面")
    assert page.is_visible("#personal") and page.inner_text("#prediction") == prediction
    assert not errors, errors
    print("PASS V5 switch, full model downloads, comparison with OD, default V5, profile, 0 console/page errors")
    ctx.close()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O")
    out = HERE / "out"
    out.mkdir(exist_ok=True)
    os.environ["TMP"] = os.environ["TEMP"] = tempfile.tempdir = str(out)
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), sync_playwright() as pw:
        with e2e.site("/osu-star-web") as site, pw.chromium.launch(
            executable_path=e2e.BROWSERS["Chrome"], headless=True, args=["--disable-gpu"]
        ) as chrome:
            with tempfile.TemporaryDirectory(dir=out) as root:
                smoke(chrome, site, Path(root))
                recovery(chrome, site)
