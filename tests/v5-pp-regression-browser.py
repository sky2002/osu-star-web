"""python -B tests/v5-pp-regression-browser.py — local Chrome, fresh storage."""
import asyncio
import json
import runpy
import subprocess
from functools import partial
from pathlib import Path
from unittest.mock import patch

from playwright.sync_api import sync_playwright


pp = runpy.run_path(str(Path(__file__).with_name("v5-pp-browser.py")))
e2e = pp["e2e"]
results = pp["results"]


def preview_with_pending_score(page, base):
    # A read failure prevents the journal checking the expected 454 judgements.
    e2e.load(page, base + "/tizhi/")
    page.route("**/catalog-metadata.json.gz*", lambda route: route.fulfill(status=503))
    row = dict(mode=3, player="Fixture", md5="2af9474cdc00229d9cbc30b7a5d9dd57",
               at=1735689600000, statistics={"great": 1})
    page.set_input_files("#local-files", dict(name="test.json", mimeType="application/json",
                                               buffer=json.dumps([row]).encode()))
    e2e.wait(page, "document.querySelector('#status').textContent.includes('0 / 1')")
    pending = pp["migration_snapshot"](page)["plays"][0]["play"]
    assert pending["ratioClient"] == "lazer" and not pending.get("verifiedTotal")
    page.unroute_all()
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
        assert not page.locator(pp["CARDS"]).count()
    page.click("#retry")
    results(page)
    page.route("**/by-md5/a.bin.gz*", lambda route: route.fulfill(status=503), times=1)
    page.click("#load-rates")
    page.locator("#retry").wait_for()
    page.click("#retry")
    results(page)
    assert page.get_attribute("#pp-estimate", "data-scope") == "all"


def retry_ratio_s1(page, base):
    # Keep lengths unchanged so each retry must reject a bad digest, including
    # a syntactically valid manifest. A failed download must never enter cache.
    for index, path in enumerate(pp["RATIO_FILES"]):
        data = bytearray((e2e.DOCS / path.lstrip("/")).read_bytes())
        if path.endswith(".json"):
            data[-1] = ord(" ")
        else:
            data[-1] ^= 1

        # A rejected digest terminates the worker. Let its parallel index
        # reads finish first so the injected failure cannot abort their sockets.
        pending = []
        page.route("**" + path + "*", lambda route: pending.append(route), times=1)
        with page.expect_event("requestfinished", predicate=lambda req: pp["PP_INDEX"] in req.url):
            if index:
                page.click("#retry")
            else:
                with page.expect_event("requestfinished", predicate=lambda req: "catalog-metadata.json.gz" in req.url):
                    page.goto(base + "/pp/")
        deadline = e2e.now() + 5
        while not pending and e2e.now() < deadline:
            page.wait_for_timeout(10)
        assert len(pending) == 1, path
        pending[0].fulfill(body=bytes(data))
        error = page.locator("#empty p").filter(has_text=path.rsplit("/", 1)[1])
        error.wait_for()
        assert "SHA-256" in error.inner_text()
        assert not page.locator(pp["CARDS"]).count()
    page.click("#retry")
    results(page)


if __name__ == "__main__":
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), sync_playwright() as pw:
        with e2e.installed(pw, e2e.BROWSERS["Chrome"]) as browser, e2e.site("/osu-star-web") as site:
            for scenario in (preview_with_pending_score, retry_catalog):
                with browser.new_context() as ctx:
                    scenario(ctx.new_page(), site.base)
                    print("PASS", scenario.__name__)
            with pp["context"](browser, site) as ctx:
                retry_ratio_s1(ctx.new_page(), site.base)
                print("PASS", retry_ratio_s1.__name__)
