// Count eligible plays, including repeated plays of the same chart and speed.
// A pending replay or manual entry cannot be resolved by scanning a folder.
export function pendingUnranked(plays) {
  let pending = 0;
  for (const play of plays) {
    if (!play.incomplete && !play.excluded && !play.needsReplay &&
        play.source !== 'manual' && !Number.isFinite(play.rating?.star_pub)) pending++;
  }
  return pending;
}

export function shouldRemindUnranked({demo, matched}, pending) {
  const total = matched + pending;
  return !demo && (pending >= 20 || (total > 0 && pending / total >= .15));
}
