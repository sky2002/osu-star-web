"""Regenerate reference-v5-l2.json using a dense NumPy Fisher solver.

Run python -B tests/generate-v5-l2.py [path/to/frozen_v5_plugin_params.json].
"""
import argparse
import base64
import json
import math
import os
from pathlib import Path
import re

os.environ["OPENBLAS_NUM_THREADS"] = "1"
import numpy as np

HERE = Path(__file__).resolve().parent
PARAMS = HERE.parent / "docs/js/v5/model/frozen_v5_plugin_params.json"


def decode(m1):
    x, y, coef = (np.frombuffer(base64.b64decode(m1[k]), "<f8") for k in ("x", "y", "coef"))
    return x, y, coef.reshape(4, len(x) - 1), m1["tail"]


def link(eta, curve):
    x, y, coef, tail = curve
    if eta < x[0]:
        p = y[0] * math.exp(tail[0] * (eta - x[0]))
        return p, p * tail[0]
    if eta > x[-1]:
        q = (1 - y[-1]) * math.exp(tail[1] * (x[-1] - eta))
        return 1 - q, q * tail[1]
    j = min(np.searchsorted(x, eta, side="right") - 1, len(x) - 2)
    t = eta - x[j]
    a, b, c, d = coef[:, j]
    return ((a * t + b) * t + c) * t + d, (3 * a * t + 2 * b) * t + c


def chart(h, v, s):
    return [max(0., 1.539439 * h - 2.184606), h, 0, 0, 0, *v, s, 0]


TARGET = chart(5.25, [.32, -.27, .8, -.5], 1.17)


def history(n, clean):
    for i in range(n):
        if n <= 3:
            day, prior = 0, 0
            rating = chart([1.5, 4.5, 5.0][i], [.5, -.4, .9, -.32], 1.03)
            acc = [.86, .995, .99][i]
        else:
            if n == 120:  # Eight unoccupied bins in the middle.
                day = 90 * (i // 10 + (8 if i >= 60 else 0)) + i % 10
            elif n == 30:  # A 14-day node straddles the OU boundary.
                day = 89 + i // 15
            else:
                day = 2 * i
            j, prior = i % 11, i // 11
            v = [(j - 5) / 5, (j * 7 % 13 - 6) / 5, (j * 5 % 9 - 4) / 5, (j * 3 % 7 - 3) / 5]
            h = 1.65 if j == 0 else 4 + j / 5
            rating = chart(h, v, .9 + j / 20)
            acc = (10000 - 7 * j * j) / 10000
            if j == 0:
                acc = .998 if clean else .8 + .02 * (prior % 6)
        yield dict(ts=(18000 + day) * 86400 + i, acc=acc, prior_cnt=prior, out11=rating)


def nodes(day, width):
    _, index, count = np.unique(day // width, return_inverse=True, return_counts=True)
    return index, np.bincount(index, day) / count


def solve(rows, day, params, curve):
    n = len(rows)
    phi, lam = params["phi"], np.array(params["lam_v5"])
    if not n:
        cov = np.diag([phi / params["d0_prior"], *(1 / lam)])
        return np.array([params["prior_mean"], 0., 0., 0., 0., 0.]), cov, 0

    out = np.array([r["out11"] for r in rows])
    y = np.array([r["acc"] for r in rows], dtype=np.float32).astype(float)
    f = np.log1p([r["prior_cnt"] for r in rows])
    fam = (f - f.mean()).astype(np.float32).astype(float)
    idx, avg = nodes(day, 14)
    style, centers = nodes(day, 90) if n >= 30 else (np.zeros(n, int), [0.])
    rho = np.r_[0., 2. ** (-np.maximum(1., np.diff(centers)) / 730.)]

    # Joint coordinates: one level per occupied fortnight, four style
    # coefficients per occupied OU bin (one for static fits), then beta.
    t = len(avg)
    eye = np.eye(t + 4 * len(rho) + 1)
    prior = params["d0_prior"] * np.outer(eye[0], eye[0])
    for j, gap in enumerate(np.diff(avg)):
        delta = eye[j + 1] - eye[j]
        prior += params["rw_scale"] / max(1., gap) * np.outer(delta, delta)
    prior[-1, -1] = phi * lam[-1]
    for m, a in enumerate(rho):
        for u in range(4):
            i = t + 4 * m + u
            delta = eye[i] - a * eye[i - 4] if m else eye[i]
            prior += phi * lam[u] / (1 - a * a) * np.outer(delta, delta)

    design = eye[idx]
    for r, m in enumerate(style):
        start = t + 4 * m
        design[r, start:start + 4] = out[r, 5:9]
    origin = np.zeros(len(eye))
    origin[:t] = params["prior_mean"]
    state = origin.copy()
    limits = np.r_[np.full(t, 2.), np.full(4 * len(rho), .4), .3]

    # Four scalar warmups, thirteen joint updates, then Fisher information
    # at the fitted point. L2 scales the score and information together.
    for sweep in range(-4, 14):
        dim = t if sweep < 0 else len(state)
        z = design @ state - out[:, 1]
        scale = out[:, 9] * math.exp(state[-1])
        eta = scale * z + params["gamma_prior"] * fam
        mu, deriv = np.array([link(e, curve) for e in eta]).T
        ratio = deriv / np.maximum(1e-15, mu * (1 - mu))
        weights = np.ones(n)
        if sweep >= 0 and n >= 3:
            mask = (out[:, 0] < 6.) & (y < .98) & (mu > .99)
            p, actual = mu[mask], y[mask]
            # Bernoulli cross-entropy relative to the .99 threshold.
            excess = (actual * np.log(.99 / p)
                      + (1 - actual) * np.log((1 - .99) / np.maximum(1e-15, 1 - p)))
            weights[mask] = 1 / (1 + (excess / .005) ** 2)
        jac = design[:, :dim].copy()
        if sweep >= 0:
            jac[:, -1] = z
        jac *= scale[:, None]
        precision = prior[:dim, :dim].copy()
        for row, info in zip(jac, deriv * ratio * weights):
            precision += info * np.outer(row, row)
        if sweep == 13:
            break
        score = prior[:dim] @ (origin - state) + jac.T @ ((y - mu) * ratio * weights)
        step = np.linalg.solve(precision, score)
        state[:dim] += (.70 if sweep < 0 else .55) * np.clip(step, -limits[:dim], limits[:dim])
        state[-1] = np.clip(state[-1], -1., 1.)

    ids = [t - 1, -5, -4, -3, -2, -1]
    cov = phi * np.linalg.inv(precision)[np.ix_(ids, ids)]
    assert np.all((weights > 0) & (weights <= 1))
    return state[ids], cov, int((weights < 1.).sum())


def case(n, params, curve, clean=False):
    rows = list(history(n, clean))
    day = np.array([r["ts"] // 86400 for r in rows], int)
    buckets = len(np.unique(day // 90))
    state, cov, count = solve(rows, day, params, curve)
    np.linalg.cholesky(cov)
    level, u, beta = state[0], state[1:5], state[5]
    v = np.array(TARGET[5:9])
    scale = TARGET[9] * math.exp(beta)
    eta = scale * (level - TARGET[1] + v @ u)
    jac = np.r_[scale, scale * v, eta]
    sigma = math.sqrt(params["p2_alpha_cov"] * (jac @ cov @ jac))
    p1 = link(eta, curve)[0]
    p2 = sum(w * link(eta + sigma * z, curve)[0] for w, z in zip(params["gh_w"], params["gh_z"]))
    expected = dict(level=level, u=u.tolist(), beta=beta, cov6=cov.ravel().tolist(), P1=p1, P2=p2)
    assert (count > 0) == (n >= 3 and not clean)
    name = f"n{n}" + ("_clean" if clean else "")
    return dict(name=name, n=n, buckets=buckets, downweighted=count, rows=rows, expected=expected)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("params", nargs="?", type=Path, default=PARAMS)
    params = json.loads(parser.parse_args().params.read_text("utf-8"))
    curve = decode(params["M1_v5"])
    cases = [case(n, params, curve) for n in (0, 1, 2, 3, 20, 30, 120)]
    cases.extend(case(n, params, curve, clean=True) for n in (20, 30))
    fixture = HERE / "fixtures/reference-v5-l2.json"
    data = json.dumps(dict(target=TARGET, cases=cases), allow_nan=False, indent=2)
    # Keep each observation on a single line for review.
    data = re.sub(r'\{\s*"ts":[^{}]*\}', lambda m: json.dumps(json.loads(m[0])), data)
    fixture.write_text(data + "\n", encoding="utf-8", newline="\n")
