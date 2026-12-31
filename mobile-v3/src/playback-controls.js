export function supportsSeparatePlayback(group) {
  return group?.role === 2 || group?.role === 1 && group.coordinatorSoloV1 === true;
}

export function lampPlaybackView({ state, route, setupComplete, groupId, checkingReturn = false }) {
  const playback = state?.group;
  const ownGroup = (playback?.role === 1 || playback?.role === 2) && Boolean(groupId) && playback.leader === groupId;
  const following = ownGroup && playback.paused === false && (playback.role === 1 || playback.active === true);
  const waiting = ownGroup && playback.role === 2 && playback.active === false && playback.paused === false;
  const separate = ownGroup && supportsSeparatePlayback(playback) && playback.active === false && playback.paused === true;
  const participantControls = Boolean(route && setupComplete && ownGroup && supportsSeparatePlayback(playback) && !checkingReturn);
  return Object.freeze({
    following,
    ownGroup,
    waiting,
    separate,
    controls: Boolean(route && state && setupComplete && playback?.canControl === true && !checkingReturn),
    openGroup: ownGroup,
    useSeparately: participantControls && (following || waiting),
    returnToGroup: participantControls && separate
  });
}
