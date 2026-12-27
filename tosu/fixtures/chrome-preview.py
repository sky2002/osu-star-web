"""After the V5 build, run python -B tosu/fixtures/chrome-preview.py [--check-only].

The game surface is a 460 x 124 iframe over the setup page's own illustration.
Use the same loopback WebSocket, clean Chrome profile and cleanup checks as chrome_smoke.
"""
import argparse
import asyncio
import base64
from hashlib import md5
import json
import os
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
from unittest.mock import patch

from playwright.async_api import expect
from chrome_smoke import CHARTS, PREFIX, SOURCE, MockTosu, chrome, serve

OUT = SOURCE.parent / "tests/out/v5-ui-preview/tosu"


class PreviewTosu(MockTosu):
    def __init__(self):
        super().__init__()
        self.js_mime = True
        self.maps = [(CHARTS / "18_sp33_ln_median.osu").read_bytes()]
        self.ids = [md5(self.maps[0]).hexdigest()]

    async def send(self, state=5, elapsed=0):
        first = 1373  # G18's first object, in unscaled beatmap time
        self.frame = {
            "client": "stable", "profile": {"name": "Kirin"}, "state": {"number": state},
            "beatmap": {"mode": {"number": 3}, "checksum": self.ids[0],
                        "time": {"firstObject": first, "live": first + elapsed}},
            "play": {"mods": {"array": ["DT"], "rate": 1.25}},
        }
        for ws in list(self.sockets):
            await ws.send_json(self.frame)


async def layout(body, card=False):
    issues = await body.evaluate("""(root, card) => {
        const issues = [], boxes = [], doc = root.ownerDocument.documentElement;
        if (doc.scrollWidth > doc.clientWidth || (card && doc.scrollHeight > 124)) issues.push('page overflow');
        const main = root.querySelector('main').getBoundingClientRect();
        if (card && (main.x !== 0 || main.y !== 0 || main.width !== 460 || main.height !== 124))
            issues.push(main.toJSON());
        const selector = card
            ? '.star-mark,#star,.version,.speed,#rate,#mods,#notes,#extra,#status,.badge,#dan,#tier,#reminder,#acc-label,#acc,#gap,#cause,#caution,#hint,#bars,#peak'
            : 'h1,h2,button,#drop,#source,#state,#axes > *,.option,.scene,#preview';
        for (const el of root.querySelectorAll(selector)) {
            const r = el.getBoundingClientRect(), name = el.id || el.className || el.textContent;
            if (r.width < 2 || r.height < 2 || getComputedStyle(el).visibility === 'hidden') continue;
            if (r.left < -.5 || r.right > doc.clientWidth + .5 || r.top < -.5 || (card && r.bottom > 124.5)
                || (el.clientWidth && el.scrollWidth > el.clientWidth + (el.id === 'tier' ? 0 : 1)))
                issues.push('clipped ' + name);
            for (const [other, b, key] of boxes) {
                if (!other.contains(el) && Math.min(b.right,r.right) - Math.max(b.left,r.left) > 1
                    && Math.min(b.bottom,r.bottom) - Math.max(b.top,r.top) > 1)
                    issues.push('overlap ' + key + ' / ' + name);
            }
            boxes.push([el, r, name]);
        }
        return issues;
    }""", card)
    assert not issues, issues


async def exercise(mock, origin, context):
    errors, passed, shots = [], [], {}
    base = origin + PREFIX

    def ok(label):
        passed.append(label)
        print("PASS", label)

    async def route(r):
        if r.request.url == base + "stage.html":
            await r.fulfill(content_type="text/html", body=f"""<!doctype html>
                <meta charset="utf-8"><link rel="icon" href="data:,"><link rel="stylesheet" href="./sky.css">
                <style>body.scene {{margin:0;display:grid;place-items:center;height:100vh}}
                iframe {{position:relative;z-index:1;border:0}}</style>
                <body class="scene" data-sky="dark">{art}<iframe width="460" height="124" src="./index.html"></iframe>""")
        elif r.request.url.startswith(origin + "/"):
            await r.continue_()
        else:
            errors.append("External request " + r.request.url)
            await r.abort()

    context.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    context.on("weberror", lambda e: errors.append(str(e.error)))
    context.on("requestfailed", lambda r: errors.append(f"{r.failure} {r.url}"))
    context.on("response", lambda r: errors.append(f"HTTP {r.status} {r.url}") if r.status >= 400 else None)
    await context.route("**/*", route)
    setup, game = await context.new_page(), await context.new_page()
    s = setup.locator
    c = game.frame_locator("iframe").locator
    preview = setup.frame_locator("#preview").locator
    await setup.goto(base + "setup.html")
    await expect(s("#state")).to_contain_text("Kirin")
    await expect(s("#preview-mode")).to_have_text("示例谱面")
    await expect(preview("#dan")).to_have_text("6.08")
    await expect(preview("#tier")).to_have_text("REFORM Alpha 低")
    await layout(preview("body"), True)
    ok("standalone 460 x 124 preview, 6.08 REFORM Alpha 低")
    art = await s(".scene > svg").evaluate("svg => svg.outerHTML")
    await game.set_viewport_size({"width": 700, "height": 300})
    await game.goto(base + "stage.html")
    await expect(c("#star")).to_have_text("6.40", timeout=15000)
    await expect(c("#dan")).to_have_text("6.08")
    await expect(c("#tier")).to_have_text("REFORM Alpha 低")
    await expect(c("#rate")).to_have_text("1.25×")
    await expect(c("#mods")).to_contain_text("DT")
    await expect(c("#hint")).to_be_visible()
    await expect(c("#curve")).to_be_hidden()
    assert len(game.workers) == 1 and any(p.endswith(".wasm") for p in mock.paths)
    await layout(c("body"), True)
    ok("G18, real worker and WASM, DT at 1.25x, 6.40 public / 6.08 REFORM, cold start")

    # Build a synthetic anonymous file with the shipped solver and valid covariance.
    history = json.loads((SOURCE / "fixtures/future-plugin-r1.json").read_text(encoding="utf8"))["history"]
    profile = await setup.evaluate("""async history => {
        const {downloadText} = await import('./profiles.js');
        const {DEFAULT_PARAMS, solvePlayer} = await import('./predictor.js');
        return JSON.parse(downloadText({...solvePlayer(DEFAULT_PARAMS, history),
            theta: 5.777537335216462, u: [.158, -.068, .124, -.083]}));
    }""", history)

    async def select(data):
        await s("#file").set_input_files({"name": "profile.json", "mimeType": "application/json",
                                          "buffer": json.dumps(data).encode()})

    await select({**profile, "player": {**profile["player"], "theta": 2}})
    await expect(c("#caution")).to_be_visible()
    assert float((await c("#acc").text_content()).strip("%")) < 88
    await layout(c("body"), True)
    ok("low-accuracy caution, no clipping or overlap")
    await select(profile)
    await expect(c("#acc")).to_have_text("96.96%")
    await expect(c("#gap")).to_contain_text("0.96")
    await expect(c("#cause")).to_contain_text("0.49")
    await expect(c("#cause")).to_contain_text("个百分点")
    await expect(c("#star")).to_have_text("6.40")
    await expect(s("#axes > *")).to_have_count(4)
    ok("anonymous import, four axes, 96.96% ACC, gap and strongest contribution")
    await s("#showPrediction").uncheck()
    for find in (c, preview):
        await expect(find("#prediction")).to_be_hidden()
    await s("#showPrediction").check()
    await s("#showCurve").check()
    for find in (c, preview):
        await expect(find("#prediction")).to_be_visible()
        await expect(find("#curve")).to_be_visible(timeout=15000)
    await expect(c("#peak")).to_contain_text("7.74")
    await expect(preview("#acc")).to_have_text("96.96%")
    await expect(preview("#peak")).to_contain_text("7.74")
    await expect(s("#preview-mode")).to_have_text("当前选歌")
    await expect(preview("#tier")).to_have_text("REFORM Alpha 低")
    assert (await s("#address").input_value()) == base + "index.html?curve=1"
    assert await c("#bars").evaluate("el => el.getContext('2d').getImageData(0,0,el.width,el.height).data.some(v=>v)")
    ok("live settings sync, real canvas and peak")

    for sky in ("bright", "dark"):
        await s("#" + sky).click()
        await expect(s(".scene")).to_have_attribute("data-sky", sky)
        await expect(s("#" + sky)).to_have_attribute("aria-pressed", "true")
    await s("#theme").click()
    await expect(s("html")).to_have_attribute("data-theme", "light")
    await layout(s("body"))
    await s("#theme").click()
    await expect(s("html")).to_have_attribute("data-theme", "dark")
    ok("independent light and dark settings themes and scene buttons")
    await setup.mouse.move(0, 0)
    await setup.reload()
    await setup.bring_to_front()
    await expect(s("#state")).to_contain_text("Kirin")
    await expect(s("#showCurve")).to_be_checked()
    await expect(preview("#curve")).to_be_visible()
    await setup.wait_for_timeout(500)
    await layout(s("body"))
    await layout(preview("body"), True)
    shots["setup-page"] = await setup.screenshot(full_page=True, timeout=15000)
    ok("dark and bright selector, persistence and full desktop setup")
    for width in (320, 390, 760, 960):
        await setup.set_viewport_size({"width": width, "height": 850})
        await layout(s("body"))
        assert await s(".scene").evaluate("""el => {
            const frame = el.querySelector('iframe').getBoundingClientRect(), box = el.getBoundingClientRect();
            return frame.left >= box.left && frame.right <= box.right && frame.top >= box.top && frame.bottom <= box.bottom;
        }""")
    ok("responsive preview and setup at 320, 390, 760 and 960 CSS pixels")

    await game.bring_to_front()
    for elapsed in (0, 236505):
        await mock.send(state=2, elapsed=elapsed)
        await expect(c("#playhead")).to_be_visible()
        await game.wait_for_function("""p => Math.abs(parseFloat(document.querySelector('iframe')
            .contentDocument.querySelector('#playhead').style.left) - p) < .1""", arg=100 * elapsed / 622382)
    await expect(c("#acc")).to_have_text("96.96%")
    assert mock.fetches == [(5, mock.ids[0])] * 2, mock.fetches
    ok("live playhead at 0% and 38%, frozen ACC, no in-game fetch")
    for sky in ("dark", "bright"):
        await game.locator(".scene").evaluate("(el, sky) => el.dataset.sky = sky", sky)
        await game.wait_for_timeout(500)
        await layout(c("body"), True)
        png = await game.screenshot(timeout=15000)
        assert struct.unpack(">II", png[16:24]) == (1400, 600)
        shots[f"overlay-{sky}-bg"] = png
        ok(f"{sky} scene, overlay 460 x 124, no clipping or overlap")
    assert shots["overlay-dark-bg"] != shots["overlay-bright-bg"]
    # Test both extremes on the game surface. Only the host backdrop changes.
    await game.locator(".scene > svg").evaluate("el => el.style.display = 'none'")
    for bg, value in (("black", 0), ("white", 255)):
        await game.locator(".scene").evaluate("(el, bg) => el.style.background = bg", bg)
        await layout(c("body"), True)
        await expect(c("#acc")).to_have_text("96.96%")
        assert await c("#card").evaluate("""el => {
            const css = getComputedStyle(el);
            return css.fontVariantNumeric.includes('tabular-nums') && css.backgroundImage.includes('rgba');
        }""")
        png = await game.screenshot(timeout=15000)
        # Sample the actual composite, including the alpha of the iframe.
        # The free strip between the star label and the speed badge has no text.
        metrics = await game.evaluate("""async encoded => {
            const img = new Image();
            img.src = 'data:image/png;base64,' + encoded;
            await img.decode();
            const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
            ctx.drawImage(img, 0, 0);
            const luma = (r,g,b) => [r,g,b].reduce((sum,x,i) => {
                x /= 255;
                return sum + [.2126,.7152,.0722][i] * (x <= .04045 ? x/12.92 : ((x+.055)/1.055)**2.4);
            },0);
            const iframe = document.querySelector('iframe'), box = iframe.getBoundingClientRect();
            const sample = (x,y,w,h) => ctx.getImageData(2*(box.x+x),2*(box.y+y),2*w,2*h).data;
            const bg = luma(...sample(273,20,1,1));
            const ratios = ['star','dan','acc','gap','cause','tier','peak'].map(id => {
                const r = iframe.contentDocument.getElementById(id).getBoundingClientRect();
                const pixels = sample(r.x,r.y,r.width,r.height);
                let ink = 0;
                for (let i=0; i<pixels.length; i+=4) ink=Math.max(ink,luma(pixels[i],pixels[i+1],pixels[i+2]));
                return (ink+.05)/(bg+.05);
            });
            return [ctx.getImageData(0,0,1,1).data[0], Math.min(...ratios)];
        }""", base64.b64encode(png).decode("ascii"))
        assert metrics[0] == value and metrics[1] > 4.5, (bg, metrics)
        print(f"  {bg} background, minimum sampled contrast {metrics[1]:.2f}:1")
    ok("solid black and white surfaces, tabular numbers and three intact rows")
    # Stress the shared second row after capturing the unmodified live scenes.
    for reminder in ("", "校准 2/3"):
        for z, expected in [(1, "低于 REFORM 1st（外推）"), (2.48, "REFORM 1st 低（外推）"),
                            (3.1, "REFORM 2nd–REFORM 3rd 高"), (11.5, "REFORM Eta 高（外推）"),
                            (13, "高于 REFORM Eta（外推）")]:
            await preview("#card").evaluate("""async (card, [z_dan_pub, reminder]) => {
                const {cardView, renderCard} = await import('./card.js');
                const {loadDanScale} = await import('./counter.js');
                const current = {mods: {ok: true, rate: 1.25, speedMod: 'DT', notes: []}};
                const entry = {result: {star_pub: 6.4, z_dan_pub}};
                renderCard(cardView({current, entry}, {danScale: await loadDanScale(), reminder}));
                card.querySelector('#peak').textContent = '最难 1140:59 · 15.55★';
            }""", [z, reminder])
            await expect(preview("#tier")).to_have_text(expected)
            await expect(preview("#peak")).to_be_visible()
            await layout(preview("body"), True)
    ok("460 x 124 merged and extrapolated ranks with long peak times and calibration reminders")
    assert not errors, errors
    ok("no console, uncaught, external or HTTP errors")
    return shots, len(passed)


async def main(check_only):
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    mock = PreviewTosu()
    with TemporaryDirectory(prefix=".chrome-preview-", dir=SOURCE) as folder:
        with patch.dict(os.environ, {k: folder for k in ("TEMP", "TMP", "TMPDIR")}):
            async with serve(mock) as origin, chrome(Path(folder)) as browser:
                async with await browser.new_context(viewport={"width": 1360, "height": 920}, device_scale_factor=2,
                                                     color_scheme="dark", locale="zh-CN") as context:
                    shots, count = await exercise(mock, origin, context)
    if not check_only:
        OUT.mkdir(parents=True, exist_ok=True)
        for key, data in shots.items():
            (OUT / f"tosu-{key}.png").write_bytes(data)
    print(f"Chrome preview {count}/{count} PASS")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check-only", action="store_true", help="validate without saving PNGs")
    asyncio.run(main(parser.parse_args().check_only))
