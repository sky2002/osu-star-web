"""Run python -B tests/v5-rates-browser.py with the V5 browser test dependencies."""
import asyncio
import importlib.util
import os
import subprocess
from functools import partial
from pathlib import Path
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("pp", Path(__file__).with_name("v5-pp-browser.py"))
pp = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pp)
e2e = pp.e2e


def stable_peak_curve(page, server):
    page.goto(server.base + "/pp/")
    pp.results(page)
    pp.journal(page, server.base, False)
    for mod, rate in (("ht", .75), ("dt", 1.5), ("nm", 1)):
        pp.pp_link(page)
        page.click("button[data-basis=peak]")
        if mod != "nm":
            page.click(f"button[data-mod={mod}]")
        assert pp.results(page, mod)["basis"] == "peak"
        card = page.locator(pp.CARDS).first
        expected = card.locator(".expected b").inner_text()
        card.locator(".curve").click()
        e2e.ready(page, rate, "离线目录")
        actual = page.inner_text("#prediction")
        assert actual == expected, (page.url, expected, actual)
        assert page.get_attribute("#acc-peak", "aria-pressed") == "true"
        assert page.get_attribute("#acc-stable", "aria-pressed") == "true"
        page.click("#acc-current")
        assert page.inner_text("#prediction") != expected
        page.click("#acc-peak")
        assert page.inner_text("#prediction") == expected


if __name__ == "__main__":
    os.environ.setdefault("V5_PLAYWRIGHT_LAUNCH", "1")
    driver = partial(asyncio.create_subprocess_exec, creationflags=subprocess.CREATE_NO_WINDOW)
    with patch("asyncio.create_subprocess_exec", driver), pp.sync_playwright() as pw:
        with (e2e.installed(pw, e2e.BROWSERS["Chrome"]) as browser,
              e2e.site("/osu-star-web") as server, pp.context(browser, server) as ctx):
            stable_peak_curve(ctx.new_page(), server)
    print("PASS stable peak curves HT DT NM")
