"""python -B tests/v5-pp-regression-browser.py — local Chrome, fresh storage."""
import asyncio
import json
import runpy
import subprocess
from functools import partial
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


pp = runpy.run_path(str(Path(__file__).with_name("v5-pp-browser.py")))
e2e = pp["e2e"]
results = pp["results"]


def preview_with_pending_score(page, base):
    # A read failure prevents the journal checking the expected 454 judgements.
    page.context.route("**/catalog-metadata.json.gz*", lambda route: route.fulfill(status=503))
    e2e.load(page, base + "/tizhi/")
    row = dict(mode=3, player="Fixture", md5="2af9474cdc00229d9cbc30b7a5d9dd57",
               at=1735689600000, statistics={"great": 1})
    page.set_input_files("#local-files", dict(name="test.json", mimeType="application/json",
                                               buffer=json.dumps([row]).encode()))
    e2e.wait(page, "document.querySelector('#status').textContent.includes('0 / 1')")
    pending = pp["migration_snapshot"](page)["plays"][0]["play"]
    assert pending["ratioClient"] == "lazer" and not pending.get("verifiedTotal")
    page.context.unroute("**/catalog-metadata.json.gz*")
    page.goto(base + "/pp/")
    results(page)
    page.click("button[data-client=lazer]")
    results(page, client="lazer")
    preview = page.inner_text("#estimate-total"), page.inner_text("#results")
    page.click("button[data-profile]")
    page.click("#clear")
    page.click("#erase")
    e2e.wait(page, "document.querySelector('#owner').textContent.includes('0 / 0')")
    results(page, client="lazer")
    assert preview == (page.inner_text("#estimate-total"), page.inner_text("#results"))


def retry_catalog(page, base):
    # During deployment a valid manifest can briefly disagree with the index.
    stale = json.loads((e2e.DOCS / "catalog/v4/manifest.json").read_bytes())
    stale["pp_index"]["count"] += 1
    # Playwright routing disables the HTTP cache. Serve the stale response
    # directly so a retry must recover from both browser and worker caches.
    get = e2e.Static.do_GET

    def stale_manifest(handler):
        if not handler.path.endswith("/catalog/v4/manifest.json"):
            return get(handler)
        data = json.dumps(stale).encode()
        handler.send_response(200)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(data)))
        handler.send_header("Cache-Control", "public, max-age=600")
        handler.end_headers()
        handler.wfile.write(data)

    with patch.object(e2e.Static, "do_GET", stale_manifest):
        page.goto(base + "/pp/")
        page.locator("#retry").wait_for()
        assert "PP 索引校验未通过" in page.inner_text("#empty p")
        assert not page.locator(pp["CARDS"]).count()
    page.click("#retry")
    results(page)
    # A single failed rate shard recovers without a click or page reload.
    failures = []

    def fail_once(route):
        failures.append(route.request.url)
        route.fulfill(status=503)

    page.route("**/by-md5/a.bin.gz*", fail_once, times=1)
    page.click("#load-rates")
    page.locator('#pp-estimate[data-scope="all"]').wait_for()
    results(page)
    assert len(failures) == 1 and page.is_hidden("#retry")


def pp_index_offline(page, base):
    attempts = []

    def offline(route):
        attempts.append(route.request.url)
        route.fulfill(status=503)

    page.route("**/catalog/v4/pp-index.json.gz*", offline)
    page.goto(base + "/pp/")
    page.locator("#retry").wait_for()
    assert len(attempts) == 3
    assert "谱面目录没下载成功" in page.inner_text("#empty p")
    assert page.inner_text("#retry") == "重试"
    assert not page.locator(pp["CARDS"]).count()
    page.unroute_all()
    page.click("#retry")
    results(page)


def retry_rates_and_link(page, base):
    page.goto(base + "/pp/")
    results(page)
    with e2e.broken_catalog(page, pp["SHARD"] + "a.bin.gz") as attempts:
        page.click("#load-rates")
        page.locator("#retry").wait_for()
        assert len(attempts) == 3 and not page.locator(pp["CARDS"]).count()
    page.click("#retry")
    page.locator('#pp-estimate[data-scope="all"]').wait_for()
    results(page)

    # A cold chart tab consumes the PP preview once. Its retry button must
    # retain that exact S1 prediction even though sessionStorage is now empty.
    page.click('button[data-client="lazer"]')
    results(page, client="lazer")
    card = page.locator(pp["CARDS"]).first
    expected = card.locator(".expected b").inner_text()
    assert page.evaluate("caches.delete('osu-star-v5-assets')")
    with e2e.broken_catalog(page, e2e.CATALOG[2]) as attempts:
        card.locator(".curve").click()
        page.locator("#linked-retry").wait_for()
        assert len(attempts) == 3
        assert page.evaluate("sessionStorage.getItem('v5-curve-ratio')") is None
    page.click("#linked-retry")
    e2e.ready(page, 1, "离线目录")
    assert page.is_hidden("#catalog-warning") and page.is_hidden("#linked-retry")
    assert page.is_visible("#pp-preview") and page.inner_text("#pp-preview").endswith(expected)


def retry_ratio_s1(page, base):
    # Keep lengths unchanged so each retry must reject a bad digest, including
    # a syntactically valid manifest. A failed download must never enter cache.
    for index, path in enumerate(pp["RATIO_FILES"]):
        data = bytearray((e2e.DOCS / path.lstrip("/")).read_bytes())
        if path.endswith(".json"):
            data[-1] = ord(" ")
        else:
            data[-1] ^= 1

        attempts = []

        def corrupt(route):
            attempts.append(route.request.url)
            route.fulfill(body=bytes(data))

        pattern = "**" + path + "*"
        page.route(pattern, corrupt)
        if index:
            page.click("#retry")
        else:
            page.goto(base + "/pp/")
        error = page.locator("#empty p").filter(has_text=path.rsplit("/", 1)[1])
        error.wait_for()
        assert len(attempts) == 3, attempts
        assert "SHA-256" in error.inner_text()
        assert not page.locator(pp["CARDS"]).count()
        page.unroute(pattern, corrupt)

    # A transiently truncated S1 payload should recover on its own. The
    # replacement worker should reuse the verified PP index and S1 manifest.
    requests = []
    page.on("request", lambda request: requests.append(urlsplit(request.url).path))
    manifest, packed = pp["RATIO_FILES"]
    page.route("**" + packed + "*", lambda route: route.fulfill(body="short"), times=1)
    page.click("#retry")
    results(page)
    assert sum(path.endswith(packed) for path in requests) == 2, requests
    assert not any(path.endswith((manifest, pp["PP_INDEX"])) for path in requests), requests


if __name__ == "__main__":
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), sync_playwright() as pw:
        with e2e.installed(pw, e2e.BROWSERS["Chrome"]) as browser, e2e.site("/osu-star-web") as site:
            for scenario in (preview_with_pending_score, retry_catalog, pp_index_offline, retry_rates_and_link):
                with browser.new_context() as ctx:
                    scenario(ctx.new_page(), site.base)
                    print("PASS", scenario.__name__)
            with pp["context"](browser, site) as ctx:
                retry_ratio_s1(ctx.new_page(), site.base)
                print("PASS", retry_ratio_s1.__name__)
