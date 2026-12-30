export function mountUpdateBadge({ manager }) {
  const badge = document.getElementById('home-update-count');
  const activity = document.getElementById('home-update-activity');
  const description = document.getElementById('home-update-description');
  let shownCount = -1;
  let shownActive = -1;
  let shownPending = -1;

  function render() {
    const rows = manager.rows;
    const count = rows.filter(row => row.updateAvailable === true).length;
    const active = rows.filter(row => row.updating === true).length;
    const pending = rows.filter(row => row.updatePending === true && row.updating !== true).length;
    if (count === shownCount && active === shownActive && pending === shownPending) return;
    shownCount = count;
    shownActive = active;
    shownPending = pending;
    badge.hidden = count === 0;
    badge.textContent = count ? String(count) : '';
    activity.hidden = active === 0 && pending === 0;
    activity.textContent = active ? 'Updating' : 'Check status';
    const labels = [];
    if (active) labels.push(active === 1 ? '1 device is updating.' : `${active} devices are updating.`);
    if (pending) labels.push(pending === 1 ? '1 update awaiting confirmation.' : `${pending} updates awaiting confirmation.`);
    if (count) labels.push(count === 1 ? '1 device has an update available.' : `${count} devices have updates available.`);
    description.textContent = labels.join(' ');
  }

  render();
  return manager.subscribe(render);
}
