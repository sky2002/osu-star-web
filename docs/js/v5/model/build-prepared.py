"""Build W3 + W1 + W5, adding W11 to SIMD128 only, with a read-only SDK."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile

sys.dont_write_bytecode = True
if sys.argv[1:2] == ["--em++"]:
    # em++ launches clang, wasm-ld, Binaryen and Node in turn.
    class SilentProcess(subprocess.Popen):
        def __init__(self, *args, **kwargs):
            kwargs["creationflags"] = kwargs.get("creationflags", 0) | subprocess.CREATE_NO_WINDOW
            super().__init__(*args, **kwargs)

    subprocess.Popen = SilentProcess
    sys.argv = sys.argv[2:]
    sys.path.insert(0, str(Path(sys.argv[0]).parent))
    runpy.run_path(sys.argv[0], run_name="__main__")
    sys.exit()

here = Path(__file__).resolve().parent
research = Path(sys.argv[1]).resolve(strict=True)
w3 = Path("analysis/v5-wasm-build-r1")
w1 = research / "analysis/v5-local-diff-r1/ssm_infer_detail.patch"
w11 = research / "analysis/v5-wasm-speed-r1/speed_opt.patch"
cpp = Path("analysis/ssm-cpu-simd-r1/cpp")


def verify(path, digest):
    if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"V5 input changed. Review the upstream API before rebuilding: {path}")


manifest = research / "data/v5-wasm-build-r1/dist/build_manifest.json"
verify(manifest, "64923a6e39da7bcf6aae289e8faa88b97fc3a608da738aad30c1cd857721bf59")
verify(w1, "d29a9ab7d465da644b8a3759b87165a2ae0cc484712b42e34a76d19521e5fccf")
verify(w11, "82efaccd468e68ead149c5fe4931e797322ff3cbbef657c7cdb58eb4054560ce")
for src, sha256 in json.loads(manifest.read_bytes())["input_sha256"].items():
    verify(research / src, sha256)

sys.path.insert(0, str(research / w3))
import local
import build
import audit

work = Path(tempfile.mkdtemp(prefix="v5-web-"))
print("Temporary build:", work, flush=True)
for key in ("TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME"):
    os.environ[key] = str(work)
os.environ.update(EMSDK=str(local.SDK), EM_CONFIG=str(local.SDK / ".emscripten"),
                  EM_FROZEN_CACHE="1", EM_CACHE=str(local.EM / "cache"),
                  PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1", NODE_DISABLE_COMPILE_CACHE="1",
                  GIT_CEILING_DIRECTORIES=str(work.parent), GIT_OPTIONAL_LOCKS="0",
                  EMCC_CORES="4", BINARYEN_CORES="4", OMP_NUM_THREADS="1",
                  PATH=os.pathsep.join([str(local.EM), str(local.UP / "bin"), os.environ["PATH"]]))
for key in ("EMCC_CFLAGS", "EMCC_FORCE_STDLIBS", "EMCC_DEBUG", "EMCC_DEBUG_SAVE", "EMCC_TEMP_DIR"):
    os.environ.pop(key, None)

# W3's runner uses CREATE_NO_WINDOW. Also propagate it through em++.
def run(*args, **kwargs):
    if args[:2] == (sys.executable, local.EM / "em++.py"):
        args = (sys.executable, "-B", Path(__file__).resolve(), "--em++", *args[1:])
    return local.run(*args, cwd=work, **kwargs)


build.run = audit.run = run
build.ROOT = audit.ROOT = work
build.OUT = audit.OUT = work / "output"
build.DIST = audit.DIST = work / "output/dist"
build.DIST.mkdir(parents=True)
build.GUARD = audit.GUARD = (w3 / "prepared.cpp").as_posix()
build.ABI.extend(["_ssm_infer_detail", "_ssm_prepare_chart", "_ssm_destroy_chart",
                  "_ssm_infer_prepared", "_ssm_infer_prepared_detail"])
build.RT.append("HEAP32")

(work / cpp / "wasm").mkdir(parents=True)
(work / w3).mkdir(parents=True)
for src in [*(research / cpp).glob("*.hpp"), research / cpp / "wasm/wasm_api.cpp"]:
    (work / src.relative_to(research)).write_bytes(src.read_bytes().replace(b"\r\n", b"\n"))
shutil.copyfile(research / w3 / "guard.cpp", work / w3 / "guard.cpp")
shutil.copyfile(here / "prepared.cpp", work / w3 / "prepared.cpp")
for patch in (w1, here / "prepared.patch"):
    run("git", "apply", patch)
build.deploy("scalar")
# W11 paths are relative to cpp/. Keep the W3 flags, in particular -msimd128.
run("git", "apply", "--directory=" + cpp.as_posix(), w11)
build.deploy("simd")

# W3's independent JS audit imports Acorn from its SDK and probes both paths.
js = (research / w3 / "audit_js.mjs").read_text(encoding="utf-8")
js = js.replace("../../data/cache/", (research / "data/cache").as_uri() + "/")
js = js.replace("../../data/v5-wasm-build-r1/dist/", "./output/dist/")
(work / "audit_js.mjs").write_text(js, encoding="utf-8")
shutil.copyfile(research / w3 / "load_v5.mjs", work / "load_v5.mjs")
stats = json.loads(build.run("node", "audit_js.mjs", capture_output=True).stdout)

# W3 compares the lowered ISA with the original, non-lowered reference build.
(build.OUT / "exact").mkdir()
for variant in ("simd", "scalar"):
    name = build.STEM + variant + ".wasm"
    shutil.copyfile(local.OUT / "exact" / name, build.OUT / "exact" / name)
    report = audit.audit(variant, stats[variant])
    assert report["passed"]
    print(variant, report["isa"], report["simd_instructions"], report["memory"])
for path in sorted(build.DIST.iterdir()):
    print(path.name, audit.metadata(path))
