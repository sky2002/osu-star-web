// The argument of log1p is a nonnegative float32 and the logarithm feeds another float32 rounding.
// A table of centers and a short Taylor expansion preserve much more than single precision.
export const centers = Float64Array.from({ length: 256 }, (_, j) => 1 + (j + 0.5) / 256);
export const logCenters = centers.map(Math.log);
export const invCenters = centers.map(v => 1 / v);
export const expGrid = Float64Array.from({ length: 1665 }, (_, i) => Math.exp(-i / 16));
