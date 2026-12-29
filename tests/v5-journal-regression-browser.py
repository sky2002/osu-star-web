"""python -B -X utf8 tests/v5-journal-regression-browser.py. Fresh Chrome storage per case."""
import asyncio
import gzip
import hashlib
import json
import runpy
import subprocess
import tempfile
from functools import partial
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import expect, sync_playwright


pp = runpy.run_path(str(Path(__file__).with_name("v5-pp-browser.py")))
e2e = pp["e2e"]
catalog = "**/catalog-dan5.bin.gz*"


def upload(page, chart=None):
    md5 = hashlib.md5(chart).hexdigest() if chart else "2af9474cdc00229d9cbc30b7a5d9dd57"
    row = dict(mode=3, player="Test", md5=md5, at=1735689600000, rate=1.17 if chart else 1,
               statistics=dict(perfect=300 if chart else 434, great=10, good=10))
    files = [dict(name="scores.json", mimeType="application/json", buffer=json.dumps([row]).encode())]
    if chart:
        files.append(dict(name="test.osu", mimeType="text/plain", buffer=chart))
    page.set_input_files("#local-files", files)
    e2e.wait(page, "document.querySelector('#status').textContent.includes('已匹配 1 / 1 局')")
    page.locator("#cal-toggle").wait_for()
    assert page.inner_text("#name") == "Test" and page.is_enabled("#tosu")


def snapshot(page, strip=False):
    # Simulate old plays and cached readings without chart metadata.
    return page.evaluate("""async strip => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open('osu-star-v5-local'));
        try {
            const tx = db.transaction(['profiles','plays','ratings'], strip ? 'readwrite' : 'readonly');
            const done = new Promise((ok, fail) => {
                tx.oncomplete = ok; tx.onabort = () => fail(tx.error);
            });
            const plays = tx.objectStore('plays'), ratings = tx.objectStore('ratings');
            const [[slot], [record], [rating], [key]] = await Promise.all([
                read(tx.objectStore('profiles').getAll()), read(plays.getAll()),
                read(ratings.getAll()), read(ratings.getAllKeys())
            ]);
            const profile = slot?.__v5ProfileSlot === 1 ? slot.profile : slot;
            if (strip) {
                delete record.play.version;
                delete rating.version;
                delete record.play.rating.dan5;
                delete rating.dan5;
                plays.put(record, [record.modelVersion, record.play.id]);
                ratings.put(rating, key);
            }
            await done;
            return {profile, play:record?.play, rating};
        } finally { db.close(); }
    }""", strip)


def check_cards(page):
    page.locator("#dan5-cards .dan5-card").nth(4).wait_for()
    assert page.is_hidden("#dan5-error")
    assert all(x not in page.inner_text("#dan5") for x in ("NaN", "Infinity"))


def chart_names(page, subject, expected):
    page.locator("#dan5-cards .dan5-card").nth(subject).click()
    names = page.locator("#dan5-list tbody td:nth-child(2), #rows .record strong")
    expect(names).to_have_text([expected, expected])
    assert names.locator("img").count() == 0
    return names


def old_catalog_names(page):
    upload(page)
    pp["calibrate"](page)
    check_cards(page)
    old = snapshot(page, True)
    assert "version" not in old["play"] and "version" not in old["rating"]
    page.add_init_script("""(() => {
        window.profileWrites = 0;
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function(...args) {
            if (this.name === 'profiles') window.profileWrites++;
            return put.apply(this, args);
        };
    })()""")
    page.reload()
    check_cards(page)
    chart_names(page, 1, "only my railgun (TV Size) [4K HD]")
    assert page.evaluate("window.profileWrites") == 0
    assert snapshot(page)["profile"] == old["profile"]


def manual_chart(page):
    page.click('.ingest a[href="../#manual"]')
    page.fill("#entry-search", "193127")
    page.locator("#entry-results button").filter(has_text="4K HD").click()
    page.fill("#entries .accuracy", "97.50")
    page.click("#save")
    page.locator("#manual-dialog").wait_for(state="hidden")
    play = snapshot(page)["play"]
    assert (play["source"], play["title"], play["version"]) == ("manual", "only my railgun (TV Size)", "4K HD")
    page.click('nav a[href="./tizhi/"]')
    check_cards(page)
    chart_names(page, 1, "only my railgun (TV Size) [4K HD]")


def rescan(page):
    title = "REFORM Dan Pack " + "A" * 180
    version = "<img src=x onerror=alert(1)>"
    chart = (f"osu file format v14\n[General]\nMode:3\n[Metadata]\nTitle:{title}\nArtist:Test\nVersion:{version}\n"
             "[Difficulty]\nCircleSize:4\nOverallDifficulty:8\n[TimingPoints]\n0,500,4,2,0,100,1,0\n"
             "[HitObjects]\n" + "\n".join(f"{64+128*(i%4)},192,{1000+200*i},1,0,0:0:0:0:"
                                          for i in range(320))).encode()
    upload(page, chart)
    pp["calibrate"](page)
    check_cards(page)
    fresh = snapshot(page)
    assert fresh["play"]["version"] == fresh["rating"]["version"] == version
    assert fresh["play"]["rating"]["dan5"] == fresh["rating"]["dan5"]
    assert fresh["profile"]["calibration"]["delta"] == -.3
    old = snapshot(page, True)
    assert old["play"]["rating"]["z_dan_pub"] == old["rating"]["z_dan_pub"]
    assert "dan5" not in old["rating"] and "dan5" not in old["play"]["rating"]
    page.reload()
    page.locator("#dan5-scan").wait_for()
    assert page.text_content("#unranked-count") == "0" and page.is_hidden("#unranked-banner")
    page.click("#dan5-scan")
    page.locator("#unranked[open] #unranked-choose:enabled").wait_for()
    assert page.is_checked("#unranked-pending")
    with tempfile.TemporaryDirectory(prefix="v5-journal-") as folder:
        (Path(folder) / "test.osu").write_bytes(chart)
        with page.expect_file_chooser() as picking:
            page.click("#unranked-choose")
        picking.value.set_files(folder)
        page.locator("#unranked-progress[data-phase=done], #unranked-error:not([hidden])").wait_for()
        assert page.is_hidden("#unranked-error"), page.inner_text("#unranked-error")
    assert page.inner_text("#unranked-computed") == "0 / 0"
    page.reload()
    check_cards(page)
    assert page.is_hidden("#dan5-scan") and page.is_visible("#cal-reset")
    assert snapshot(page) == fresh
    names = chart_names(page, 2, f"{title} [{version}]")
    for width in (1360, 365):
        page.set_viewport_size({"width": width, "height": 844})
        # The closing bracket must wrap and still fit in the song column.
        assert names.evaluate_all("""nodes => nodes.every(node => {
            const box = node.closest('td, .record > div').getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(node);
            const lines = [...range.getClientRects()];
            return lines.at(-1).top > lines[0].top && lines.at(-1).width > 0 &&
                lines.every(r => r.left >= box.left - 1 && r.right <= box.right + 1 &&
                    r.bottom <= box.bottom + 1 && r.left >= 0 && r.right <= innerWidth);
        })"""), width


def asset_retry(page, asset):
    page.route(asset, lambda route: route.fulfill(status=503))
    upload(page)
    page.locator("#dan5-error").wait_for()
    before = snapshot(page)
    page.unroute(asset)
    pp["calibrate"](page)
    check_cards(page)
    assert snapshot(page)["play"] == before["play"]


def module_retry(page):
    upload(page)
    check_cards(page)
    before = snapshot(page)
    script = "**/v5-dan5-engine.js"
    page.route(script, lambda route: route.fulfill(status=503))
    page.reload()
    page.locator("#dan5-error").wait_for()
    assert page.is_visible("#overview") and page.is_enabled("#tosu")
    assert page.locator("#rows .record").count() == 1
    assert snapshot(page) == before
    page.unroute(script)
    pp["calibrate"](page)
    check_cards(page)
    assert snapshot(page)["play"] == before["play"]


def large_archive(page):
    metadata = json.loads(gzip.decompress((e2e.MODEL / "catalog-metadata.json.gz").read_bytes()))
    objects = {row[0]: row[metadata["cols"].index("n_obj")] for row in metadata["rows"]}
    ranked = [row for row in e2e.catalog_records().values() if row[2:4] == (1, 0)][:1700]
    scores = []
    for bid, md5, *_ in ranked:
        for rate, misses in [(.75, 1), (1, 2), (1.5, 5)]:
            scores.append(dict(mode=3, player="Test", md5=md5.hex(), is_legacy=True,
                               rate=rate, at=1735689600000 + len(scores),
                               statistics=dict(perfect=objects[bid] - misses, miss=misses)))
    assert len(scores) == 5100
    page.set_input_files("#local-files", dict(name="scores.json", mimeType="application/json",
                                              buffer=json.dumps(scores).encode()))
    e2e.wait(page, "document.querySelector('#status').textContent.includes('已匹配 5100 / 5100 局')",
             timeout=60000)

    def readings():
        check_cards(page)
        page.locator(".dan5-card").first.click()
        rows = [page.inner_text("#dan5-cards")]
        for tab in page.locator("#dan5-tabs button").all():
            tab.click()
            rows.append(page.inner_text("#dan5-list"))
        assert len(rows) == 6 and any("1.50×" in text for text in rows)
        page.click("#more")
        recent = page.locator("#rows .record strong").all_text_contents()
        assert len(recent) == 24 and all(name.endswith("]") for name in recent)
        return rows, recent

    original = readings()
    # Remove the previous release's omitted fields. Force DT back through the
    # catalog while NM and HT hydrate from their own local cache entries.
    page.evaluate("""async () => {
        const read = req => new Promise((ok, fail) => {
            req.onsuccess = () => ok(req.result); req.onerror = () => fail(req.error);
        });
        const db = await read(indexedDB.open('osu-star-v5-local'));
        try {
            const tx = db.transaction(['plays','ratings'], 'readwrite');
            const done = new Promise((ok, fail) => {
                tx.oncomplete = ok; tx.onabort = () => fail(tx.error);
            });
            const plays = tx.objectStore('plays'), ratings = tx.objectStore('ratings');
            for (const row of await read(plays.getAll())) {
                const {play, modelVersion} = row;
                delete play.rating.z_dan_pub;
                delete play.version;
                plays.put(row, [modelVersion, play.id]);
                if (play.rate === 1.5) ratings.delete([modelVersion, play.md5, 150]);
            }
            await done;
        } finally { db.close(); }
    }""")
    page.reload()
    assert readings() == original
    assert "z_dan_pub" not in snapshot(page)["play"]["rating"]


def clear_during_load(page):
    pending = []
    page.route(catalog, lambda route: pending.append(route))
    upload(page)
    page.click("#demo")
    check_cards(page)
    assert page.locator("#rows .record").count() == 8 and len(pending) == 1
    page.click("#demo")
    page.locator("#cal-toggle").wait_for()
    assert page.inner_text("#name") == "Test"
    pp["calibrate"](page)
    page.click("button[data-profile]")
    page.click("#clear")
    page.click("#erase")
    page.locator("#starter").wait_for()
    pending[0].continue_()
    # Wait for the suspended request and all consumers of its result.
    page.evaluate("""async () => {
        const {loadDan5Catalog} = await import('./js/v5-dan5-catalog.js');
        await loadDan5Catalog();
        await new Promise(requestAnimationFrame);
    }""")
    assert page.is_hidden("#dan5") and page.is_hidden("#calibration") and page.is_disabled("#tosu")
    assert page.locator("#rows .record, .dan5-card").count() == 0
    assert not any(snapshot(page).values())


if __name__ == "__main__":
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), sync_playwright() as pw:
        with e2e.installed(pw, e2e.BROWSERS["Chrome"]) as browser, e2e.site("/osu-star-web") as site:
            for scenario, args in [(old_catalog_names, ()), (manual_chart, ()), (rescan, ()),
                                   (asset_retry, ("**/dan5-model.json*",)),
                                   (asset_retry, (catalog,)), (module_retry, ()),
                                   (clear_during_load, ()), (large_archive, ())]:
                with browser.new_context() as ctx:
                    page = ctx.new_page()
                    page.set_default_timeout(10000)
                    errors = []
                    page.on("pageerror", lambda err: errors.append(str(err)))
                    e2e.load(page, site.base + "/tizhi/")
                    scenario(page, *args)
                    assert not errors, errors
                    print("PASS", scenario.__name__, *args, flush=True)
