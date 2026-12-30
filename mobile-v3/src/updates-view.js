const firmwareVersion = /^(?:\d+\.){2}\d+(?:[-+][A-Za-z0-9.-]+)?$/;

function setText(element, value) {
  if (element.textContent !== value) element.textContent = value;
}

function element(tag, className) {
  const node = document.createElement(tag);
  node.className = className;
  return node;
}

function version(value) {
  return typeof value === 'string' && firmwareVersion.test(value) ? value : '';
}

export function mountUpdates({ manager, onBack }) {
  const get = id => document.getElementById(id);
  const list = get('updates-list');
  const checkAll = get('updates-check-all');
  const feedback = get('updates-feedback');
  const announcement = get('updates-announcement');
  const heading = get('updates-title');
  const backButton = get('updates-back');
  const rowViews = new Map();
  const pending = new Set();
  let visible = false;
  let back = 'home';
  let checkingAll = false;

  async function invoke(id, method) {
    const row = manager.rows.find(item => item.id === id);
    if (!visible || checkingAll || pending.has(id) || row?.busy ||
        (method === 'install' ? row?.canInstall !== true : row?.canCheck !== true)) return;
    pending.add(id);
    setText(feedback, '');
    render();
    try {
      await manager[method](id);
    } catch {
      setText(feedback, 'Couldn’t verify the request. Check the lamp’s status.');
    } finally {
      pending.delete(id);
      render();
    }
  }

  function makeRow(id) {
    const node = element('li', 'updates-row');
    node.dataset.deviceId = id;
    const info = element('div', 'updates-row-info');
    const name = element('h2', 'updates-device-name');
    const installed = element('p', 'updates-version secondary-copy');
    const state = element('p', 'updates-row-status');
    const detail = element('p', 'updates-row-detail secondary-copy');
    state.tabIndex = -1;
    info.append(name, installed, state, detail);

    const action = element('button', 'secondary-button updates-action');
    action.type = 'button';
    action.onclick = () => {
      const row = manager.rows.find(item => item.id === id);
      if (row) void invoke(id, row.canInstall ? 'install' : 'check');
    };

    const progressLine = element('div', 'updates-progress');
    const progress = element('progress', 'updates-progress-bar');
    progress.max = 100;
    const percentage = element('span', 'updates-percent');
    percentage.setAttribute('aria-hidden', 'true');
    progressLine.append(progress, percentage);
    node.append(info, action, progressLine);
    return { node, name, installed, state, detail, action, progressLine, progress, percentage, lastStatus: '', lastAction: '' };
  }

  function updateRow(view, row) {
    const available = version(row.availableVersion);
    const installed = version(row.version);
    const status = typeof row.status === 'string' && row.status ? row.status : 'Checking status…';
    const target = available && available !== installed && row.canInstall && !status.includes(available) ? available : '';
    setText(view.name, row.name);
    setText(view.installed, installed ? `Firmware ${installed}` : 'Firmware version unavailable');
    setText(view.state, target ? `${status} · ${target}` : status);
    const detail = typeof row.detail === 'string' && row.detail !== status ? row.detail : '';
    setText(view.detail, detail);
    view.detail.hidden = !detail;

    const allowedAction = row.canInstall ? 'Update' : row.canCheck ? 'Check' : '';
    if (allowedAction) view.lastAction = allowedAction;
    const busy = row.busy || pending.has(row.id);
    const action = busy ? (view.lastAction === 'Check' ? 'Check' : '') : allowedAction;
    const focused = document.activeElement === view.action;
    setText(view.action, action);
    view.action.setAttribute('aria-disabled', String(!allowedAction || checkingAll || busy));
    view.action.setAttribute('aria-label', `${action} ${row.name}`);
    view.action.hidden = !action;
    if (!action && focused) view.state.focus({ preventScroll: true });

    const determinate = typeof row.progress === 'number' && Number.isFinite(row.progress) &&
      row.progress >= 0 && row.progress <= 100;
    view.progressLine.hidden = !determinate && !row.busy;
    view.progress.setAttribute('aria-label', `Update progress for ${row.name}`);
    if (determinate) {
      if (view.progress.value !== row.progress || !view.progress.hasAttribute('value')) view.progress.value = row.progress;
      setText(view.percentage, `${Math.floor(row.progress)}%`);
    } else {
      view.progress.removeAttribute('value');
      setText(view.percentage, '');
    }
    const changed = view.lastStatus && view.lastStatus !== status;
    view.lastStatus = status;
    return changed ? `${row.name}. ${status}.` : '';
  }

  function render() {
    if (!visible) return;
    const rows = manager.rows;
    const currentIds = new Set();
    const announced = [];
    rows.forEach((row, index) => {
      currentIds.add(row.id);
      let view = rowViews.get(row.id);
      if (!view) {
        view = makeRow(row.id);
        rowViews.set(row.id, view);
      }
      const current = list.children.item(index);
      if (current !== view.node) list.insertBefore(view.node, current);
      const changed = updateRow(view, row);
      if (changed) announced.push(changed);
    });
    for (const [id, view] of rowViews) {
      if (currentIds.has(id)) continue;
      const focused = view.node.contains(document.activeElement);
      view.node.remove();
      rowViews.delete(id);
      if (focused) heading.focus({ preventScroll: true });
    }
    get('updates-empty').hidden = rows.length > 0;
    checkAll.hidden = !rows.length || typeof manager.checkAll !== 'function';
    checkAll.setAttribute('aria-disabled', String(checkingAll || pending.size > 0 || !rows.some(row => row.canCheck)));
    setText(checkAll, checkingAll ? 'Checking…' : 'Check all');
    if (announced.length) setText(announcement, announced.join(' '));
  }

  checkAll.onclick = async () => {
    if (!visible || checkingAll || pending.size || !manager.rows.some(row => row.canCheck) || typeof manager.checkAll !== 'function') return;
    checkingAll = true;
    setText(feedback, '');
    render();
    try {
      await manager.checkAll();
    } catch {
      setText(feedback, 'Couldn’t finish checking all devices.');
    } finally {
      checkingAll = false;
      render();
    }
  };
  backButton.onclick = () => onBack(back);
  manager.subscribe(render);

  return {
    show(from = 'home') {
      back = from;
      setText(backButton, from === 'devices' ? '‹ Devices' : '‹ Home');
      visible = true;
      setText(announcement, '');
      setText(feedback, '');
      render();
      heading.focus({ preventScroll: true });
      Promise.resolve().then(() => manager.refresh()).catch(() => {
        if (visible) setText(feedback, 'Couldn’t refresh update status.');
      });
    },
    hide() { visible = false; },
    render
  };
}
