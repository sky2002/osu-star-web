export const AXES = ["jack_chord_mid", "jack_vibro_110", "jack_anchor_long", "stream_total",
    "chordstream_all", "ln_inverse_or_hold", "ln_release_open", "ln_lock_shield"];

// All inputs describe the current speed and the fixed original-clock action memberships.
export function displayAxes(model, row) {
    const {mass, theta, n, publicStar, thetaTotal} = row;
    const valid = mass.map((v,i) => v >= model.minimumMass && Number.isFinite(theta[i]));
    if (!valid.some(Boolean)) return AXES.map(() => null);
    const share = mass.map(v => v/n);
    const z = share.map((x,i) => (x-model.meanShare[i])/model.sdShare[i]);
    let dom = -1;
    for (let i=0; i<AXES.length; i++) {
        if (valid[i] && (dom < 0 || z[i] > z[dom] || (z[i] === z[dom] && AXES[i] < AXES[dom]))) dom=i;
    }
    const knots = model.knots;
    let kappa = knots[0][1];
    for (let i=1; i<knots.length && thetaTotal>knots[i-1][0]; i++) {
        const f=Math.min(1, (thetaTotal-knots[i-1][0])/(knots[i][0]-knots[i-1][0]));
        kappa=knots[i-1][1]+f*(knots[i][1]-knots[i-1][1]);
    }
    const raw = theta.map(x => kappa*(x-thetaTotal));
    const d = raw.map((x,i) => x-model.bias[i]);
    const spec=model.spec;
    return AXES.map((_,i) => {
        if (!valid[i]) return null;
        const delta=spec.anchorCap*Math.tanh(d[dom]/spec.anchorCap)
            +spec.width*Math.tanh(spec.gain*(raw[i]-raw[dom])/spec.width);
        return publicStar+delta;
    });
}
