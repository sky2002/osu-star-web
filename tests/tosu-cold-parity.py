"""Independent grouped KM product limit and prospective predictions. Times use Unix milliseconds."""
import bisect
import itertools
import json
import math
import statistics
from pathlib import Path

DAY_MS = 86_400_000
BASE = Path(__file__).resolve().parent


def slope(p, star, rate):
    c = p["curves"]["dt" if rate > 1.25 else "nomod"]
    x = min(c["u_hi"], max(c["u_lo"], star))
    if c["form"] == "quad":
        a, b, d = c["coef"]
        return math.exp(a + b*x + d*x*x)
    xs, ys = c["knots_x"], c["knots_y"]
    idx = bisect.bisect_left(xs, x)
    if idx == 0 or idx == len(xs):
        return math.exp(ys[0 if idx == 0 else -1])
    frac = (x - xs[idx-1]) / (xs[idx] - xs[idx-1])
    return math.exp(ys[idx-1] + frac*(ys[idx]-ys[idx-1]))


def read_level(p, star, acc, rate=1):
    return star + p["star_b"] * (math.log(1-.96+p["eps"]) - math.log(1-acc/100+p["eps"])) / slope(p, star, rate)


def forward(p, level, star, rate=1):
    y = math.log(1-.96+p["eps"]) - (level-star)*slope(p, star, rate)/p["star_b"]
    return min(100, max(0, 100*(1+p["eps"]-math.exp(y))))


def km(obs):
    """Group tied measurements before updating survival, independently of the JS implementation."""
    risk = len(obs)
    survival = 1.0
    q = [None, None, None]
    for level, rows in itertools.groupby(sorted(obs), key=lambda r: r[0]):
        values = list(rows)
        events = sum(not censored for _, censored in values)
        survival *= (risk-events)/risk
        for i, target in enumerate((.1, .5, .9)):
            if q[i] is None and survival <= 1-target+1e-12:
                q[i] = level
        risk -= len(values)
    return q


def valid(row):
    return (row.get("star") is not None and math.isfinite(row["star"])
            and isinstance(row.get("acc"), (int, float)) and 0 <= row["acc"] <= 100
            and row.get("reliable") is not False and isinstance(row.get("at"), (float, int))
            and math.isfinite(row["at"]))


def recent(plays):
    rows = sorted((p for p in plays if valid(p)), key=lambda r: -r["at"])
    if len(rows) <= 20:
        return rows
    cutoff = min(rows[0]["at"]-60*DAY_MS, rows[19]["at"])
    return [p for p in rows if p["at"] >= cutoff]


def observation(p, row):
    return row.get("reading", None) if "reading" in row else read_level(p, row["star"], row["acc"], row.get("rate", 1))


def estimate(p, plays, before=math.inf):
    second = before if math.isinf(before) else math.floor(before/1000)*1000
    rows = recent(r for r in plays if isinstance(r.get("at"), (float, int)) and r["at"] < second)
    if len(rows) < 10:
        return {"n": len(rows), "level": None}
    obs = [(observation(p, r), r["acc"] >= 99.8) for r in rows]
    low, center, high = km(obs)
    biggest = max(v for v, _ in obs)
    return {"n": len(rows), "level": center if center is not None else biggest, "lowerBound": center is None,
            "lo": low if low is not None else biggest, "hi": high}


def predict(p, est, star, rate=1):
    if est["level"] is None or not isinstance(star, (float, int)) or not math.isfinite(star):
        return None
    if star-est["level"] >= 1:
        return {"tooHard": True}
    return {"tooHard": False, "acc": forward(p, est["level"], star, rate),
            "lo": forward(p, est["lo"], star, rate), "hi": 100 if est["hi"] is None else forward(p, est["hi"], star, rate)}


def legacy(p, plays):
    """v0.4 logged accuracy to two decimal places, retained 50 results and averaged five usable ones."""
    old = []
    for row in plays[:50]:
        if not valid(row):
            continue
        acc = math.floor(row["acc"]*100+.5)/100
        if p["reverse"]["unreliable_below"] <= acc < p["reverse"]["unreliable_at_or_above"]:
            old.append(read_level(p, row["star"], acc, row.get("rate", 1)))
        if len(old) == 5:
            break
    if len(old) < 5:
        return {"n": len(old), "level": None}
    # The historical interval is computed separately. These endpoints use past information only.
    ordered = sorted(old)
    return {"n": len(old), "level": statistics.mean(old), "lo": ordered[0], "hi": ordered[-1]}

"""Prospective hybrid point and interval estimates. No fitted data or mutable calibration state."""
import math
from statistics import mean

import sys
old = sys.modules[__name__]


def t90(df):
    # One-sided .90 quantile. Tabulate small df; for df > 10 use the fourth-order
    # Cornish-Fisher expansion at z=.90 to avoid a runtime statistics dependency in the counter.
    table = (0,3.0776835372,1.8856180832,1.6377443537,1.5332062741,1.4758840489,
             1.4397557473,1.4149239276,1.3968153097,1.3830287384,1.3721836411)
    if df < len(table):
        return table[df]
    z = 1.2815515655446004
    return (z+(z**3+z)/(4*df)+(5*z**5+16*z**3+3*z)/(96*df**2)
            +(3*z**7+19*z**5+17*z**3-15*z)/(384*df**3)
            +(79*z**9+776*z**7+1482*z**5-1920*z**3-945*z)/(92160*df**4))


def arms(P, rows):
    """Use this player's dated, readable results, latest first."""
    n = len(rows)
    result = {k:{'level':None,'n':n} for k in ('default','C1','C2','C3')}
    if n<3:
        return result
    obs = [(old.observation(P,r), r['acc']>=99.8) for r in rows]
    low, mid, upper = old.km(obs)
    bound = mid is None
    biggest = max(level for level,_ in obs)
    mid = biggest if mid is None else mid
    low = biggest if low is None else low
    if n>=4:
        w = n/(n+4)
        result['C1'] = dict(n=n,level=mid,lo=mid-(w*(mid-low)+(1-w)*.62),
                            hi=None if upper is None else mid+w*(upper-mid)+(1-w)*.64,lowerBound=bound)
    fraction99 = sum(r['acc']>=99 for r in rows)/n
    high = n>=10 and fraction99>=.5
    center = mid
    if not high and not bound:
        usable = []
        for r in rows:
            acc = math.floor(r['acc']*100+.5)/100
            if P['reverse']['unreliable_below']<=acc<P['reverse']['unreliable_at_or_above']:
                usable.append(old.read_level(P,r['star'],acc,r.get('rate',1)))
            if len(usable)==5:
                break
        if usable:
            center = fraction99*mid+(1-fraction99)*mean(usable)
    effective = sum(not cens for _,cens in obs)
    left = max(.62, center-low)
    right = max(.64, upper-center) if upper is not None else left
    wider = max(left,right)
    multiplier = .818881095012091 if high else .9503836804621866
    def side_width(raw):
        return multiplier * math.sqrt(1+2/(effective+1)) * (effective*raw+4*wider)/(effective+4)
    result['default'] = dict(n=n,level=center,lo=center-side_width(left),
                             hi=None if upper is None else center+side_width(right),lowerBound=bound)
    df = max(1,effective-1)
    radius = max(.64,abs(center-low),0 if upper is None else abs(upper-center))
    radius *= math.sqrt((max(2,effective)+1)/max(1,effective-1))
    for name,factor in [('C2',1),('C3',t90(df)/1.2815515655446004)]:
        width = radius*factor
        result[name] = dict(n=n,level=center,lo=center-width,hi=None if upper is None else center+width,lowerBound=bound)
    return result

import math
import random




def evaluate_case(params, c):
    cutoff=math.floor(c['before']/1000)*1000
    rows=old.recent(r for r in c['rows'] if r.get('at',math.inf)<cutoff)
    out={}
    for name,e in arms(params,rows).items():
        v=old.predict(params,e,c['star'],c['rate'])
        out[name]={'estimate':e,'view':v}
    return out


def fixture(params):
    rng=random.Random(20261201)
    cases=[]
    for i in range(96):
        n=i if i<25 else 50+i%37
        high=i%6==1
        partial=i%6==2
        rows=[dict(star=rng.choice([2,4,6,8]),rate=rng.choice([.75,1,1.5]),
                   acc=(100 if high else rng.choice([99.8,99.9,100,96]) if partial else rng.choice([0,85,96,99,99.7999,99.8,100])),
                   at=(j if i%2==0 else rng.randrange(110))*86400000) for j in range(n)]
        before=(90 if n>30 else n+1)*86400000+567
        cases.append(dict(rows=rows,before=before,star=(3+i%6),rate=(.75,1,1.5)[i%3]))
    for c in cases:
        c['expected']=evaluate_case(params,c)
    return cases


def compare(a,b):
    if isinstance(b,dict):
        assert set(a)==set(b),(a,b)
        return max((compare(a[k],v) for k,v in b.items()),default=0)
    if isinstance(b,(float,int)) and not isinstance(b,bool):
        assert type(a) in (float,int) and math.isfinite(a) and abs(a-b)<1e-9,(a,b)
        return abs(a-b)
    assert type(a)==type(b) and a==b,(a,b)
    return 0

if __spec__ is None:
    p=json.loads((BASE.parent/'docs/model/acc-ladder.json').read_text('utf8'))
    path=Path(sys.argv[2]); mode=sys.argv[1]
    if mode=='emit':
        path.write_text(json.dumps(fixture(p),allow_nan=False),encoding='utf8')
    elif mode=='check':
        errors = [compare(evaluate_case(p,case),case['expected']) for case in json.loads(path.read_text('utf8'))]
        print(json.dumps(dict(from_node=len(errors), max_abs_difference=max(errors))))
    else:
        raise ValueError('expected emit or check')
