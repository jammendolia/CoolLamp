export function lampPlaybackView({ state, route, setupComplete, groupId, checkingReturn = false }) {
  const playback = state?.group;
  const following = playback?.role === 2 && playback.active === true && playback.paused === false;
  const ownGroup = playback?.role === 2 && Boolean(groupId) && playback.leader === groupId;
  const waiting = ownGroup && playback.active === false && playback.paused === false;
  const separate = ownGroup && playback.active === false && playback.paused === true;
  const participantControls = Boolean(route && setupComplete && ownGroup && !checkingReturn);
  return Object.freeze({
    following,
    ownGroup,
    waiting,
    separate,
    controls: Boolean(route && state && setupComplete && playback?.canControl === true && !checkingReturn),
    openGroup: ownGroup && following,
    useSeparately: participantControls && (following || waiting),
    returnToGroup: participantControls && separate
  });
}
