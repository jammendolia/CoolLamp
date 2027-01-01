import { discoveryAddresses } from './home-directory.js';

export function mountRestoreLamp({ allowed, directory, inventory, authorization, setup, discover, onRestored }) {
  const $ = id => document.getElementById(id);
  const entry = $('restore-lamp-button');
  const dialog = $('restore-lamp-dialog');
  const status = $('restore-lamp-status');
  const list = $('restore-lamp-candidates');
  const wifi = $('restore-lamp-wifi');
  const bluetooth = $('restore-lamp-bluetooth');
  let controller;

  function close() {
    controller?.abort();
    controller = undefined;
    if (dialog.open) dialog.close();
  }

  function refresh() {
    entry.hidden = !allowed();
    if (entry.hidden) close();
  }

  function setBusy(busy) {
    wifi.disabled = bluetooth.disabled = busy;
    for (const button of list.querySelectorAll('button')) button.disabled = busy;
  }

  const active = signal => dialog.open && allowed() && !signal.aborted;

  async function restore(candidate, useBluetooth, signal) {
    if (!active(signal)) return;
    setBusy(true);
    status.textContent = useBluetooth
      ? 'Connecting. If iOS asks to pair, tap Cancel.'
      : 'Checking the lamp on Wi-Fi…';
    try {
      const { device } = useBluetooth ? await setup.restoreBluetooth(candidate, { signal })
        : await setup.restoreWifi(candidate, { signal });
      if (!active(signal)) return;
      close();
      onRestored(device);
    } catch (error) {
      if (!active(signal)) return;
      if (useBluetooth) status.textContent = 'Couldn’t use the existing Bluetooth connection. Try Wi-Fi.';
      else if (error?.code === 'lamp-in-group') status.textContent = 'This lamp belongs to a group. Open its group to recover it.';
      else if (error?.needsPassword) status.textContent = 'This lamp requires its access password on Wi-Fi. Try its existing Bluetooth connection.';
      else status.textContent = 'Couldn’t verify this lamp on Wi-Fi. Check that it’s powered and on the same network.';
    } finally {
      if (active(signal)) setBusy(false);
    }
  }

  async function scan(useBluetooth) {
    const signal = controller?.signal;
    if (!signal || !active(signal)) return;
    list.replaceChildren();
    setBusy(true);
    status.textContent = useBluetooth ? 'Checking existing Bluetooth access…' : 'Looking for lamps on Wi-Fi…';
    try {
      let candidates;
      if (useBluetooth) {
        const saved = new Set(inventory.items.map(device => device.accessoryId?.toLowerCase()));
        candidates = (await authorization.listAuthorized()).filter(device => !saved.has(device.deviceId));
      } else {
        const result = await discover();
        candidates = [...discoveryAddresses(result)].flatMap(([id, address]) => {
          if (directory.entry(id) || inventory.wasForgotten(id)) return [];
          const name = result.lamps.find(lamp => lamp?.id === id)?.name;
          return [{ id, address, name: typeof name === 'string' ? name.trim().slice(0, 64) : '' }];
        });
      }
      if (!active(signal)) return;
      for (const candidate of candidates) {
        const row = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary-button devices-entry';
        button.textContent = candidate.name || `Lamp ending ${(candidate.id ?? candidate.deviceId).slice(-6).toUpperCase()}`;
        button.onclick = () => restore(candidate, useBluetooth, signal);
        row.append(button);
        list.append(row);
      }
      status.textContent = candidates.length ? 'Choose the lamp to restore.' : useBluetooth
        ? 'CoolLamp has no other authorized Bluetooth lamps. Try Wi-Fi.'
        : 'No additional lamps found on this Wi-Fi network.';
    } catch {
      if (active(signal)) status.textContent = useBluetooth
        ? 'Couldn’t check existing Bluetooth access.' : 'Couldn’t look for lamps on Wi-Fi.';
    } finally {
      if (active(signal)) setBusy(false);
    }
  }

  entry.onclick = () => {
    if (!allowed() || dialog.open) return;
    controller = new AbortController();
    list.replaceChildren();
    status.textContent = '';
    bluetooth.hidden = typeof authorization?.listAuthorized !== 'function';
    setBusy(false);
    dialog.showModal();
  };
  wifi.onclick = () => scan(false);
  bluetooth.onclick = () => scan(true);
  $('restore-lamp-close').onclick = close;
  dialog.addEventListener('close', () => { if (!dialog.open) close(); });
  return { close, refresh };
}
