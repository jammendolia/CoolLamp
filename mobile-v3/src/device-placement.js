// The coordinator keeps a subscription briefly after a follower pauses.
const subscriptionLifetime = 3000;

export function groupPlacement(id, group, observation) {
  if (id === group.id) return true;
  if (observation && group.checkedAt <= observation.at + subscriptionLifetime) {
    const { role, leader, active, paused } = observation.state;
    if (role === 0) return false;
    if (role === 2 && leader && (typeof active === 'boolean' || paused === true)) {
      return leader === group.id && active === true && paused === false;
    }
  }
  return group.members.some(member => member.id === id && member.online);
}

export function arrangeLamps(saved, group, observations, candidate) {
  const rows = new Map(saved.map(device => [device.id, device]));
  if (candidate && !rows.has(candidate.id)) rows.set(candidate.id, candidate);
  const individual = [...rows.values()].filter(device => !groupPlacement(device.id, group, observations.get(device.id)));
  const members = new Map(group.members.map(({ id, name }) => [id, { id, name }]));
  for (const [id, observation] of observations) {
    if (rows.has(id) && groupPlacement(id, group, observation)) members.set(id, rows.get(id));
  }
  const playing = [...members.values()].filter(member => groupPlacement(member.id, group, observations.get(member.id)));
  return { individual, playing };
}
