// A narrow band selects a reference evaluation when two float32 implementations
// can straddle a published endpoint. The final comparisons use the exact limits.
const referenceBand = 0.001;

export async function supportValues(result, range, evaluate) {
  if (result.backend !== 'webgpu' && !result.fastRoot) return result;
  const near = (value, limit) => Math.abs(value - limit) <= referenceBand;
  const level = near(result.theta, range.th.min) || near(result.theta, range.th.max);
  const star = near(result.star, range.star.max);
  if (!level && !star) return result;
  const reference = await evaluate(star ? 'star' : 'theta');
  if (!Number.isFinite(reference.theta) || (star && !Number.isFinite(reference.star))) {
    throw new Error('读数异常');
  }
  return { theta: level ? reference.theta : result.theta, flag: level ? reference.flag : result.flag,
    star: star ? reference.star : result.star };
}

