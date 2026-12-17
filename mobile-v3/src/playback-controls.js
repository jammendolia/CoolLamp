const preferredEffectNames = Object.freeze(['VU Meter', 'Fire', 'Pacifica', 'Aurora']);

export function quickEffects(catalog, limit = 4) {
  if (!Array.isArray(catalog) || !Number.isInteger(limit) || limit < 1) return [];
  const preferred = preferredEffectNames.map(name => catalog.find(effect => effect?.name === name)).filter(Boolean);
  return (preferred.length ? preferred : catalog).slice(0, limit);
}

export function lampPlaybackView({ state, route, setupComplete, groupId, checkingReturn = false }) {
  const playback = state?.group;
  const following = playback?.role === 2 && playback.active === true && playback.paused === false;
  const ownGroup = playback?.role === 2 && playback.leader === groupId;
  const waiting = ownGroup && playback.active === false && playback.paused === false;
  const separate = ownGroup && playback.active === false && playback.paused === true;
  return Object.freeze({
    following,
    ownGroup,
    waiting,
    separate,
    controls: Boolean(route && state && setupComplete && playback?.canControl === true && !checkingReturn),
    openGroup: ownGroup && following,
    useSeparately: waiting && !checkingReturn,
    returnToGroup: separate && !checkingReturn
  });
}
