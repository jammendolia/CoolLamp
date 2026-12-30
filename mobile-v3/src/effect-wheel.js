const settleDelay = 180;
const touchSettleDelay = 550;
let nextWheelId = 0;

function midpoint(element) {
  const rect = element.getBoundingClientRect();
  return rect.top + rect.height / 2;
}

export function mountEffectWheel(element, choose) {
  const wheelId = `lamp-effect-wheel-${++nextWheelId}`;
  let signature;
  let selectedId;
  let requestAnchor;
  let disabled = false;
  let options = [];
  let byId = new Map();
  let centered;
  let pending;
  let gesture;
  let timer;

  element.setAttribute('role', 'listbox');
  element.tabIndex = 0;

  const blocked = () => disabled || Boolean(pending) || !options.length;
  const windowCenter = () => element.getBoundingClientRect().top + element.clientTop + element.clientHeight / 2;

  function nearest() {
    if (!element.clientHeight || !options.length) return undefined;
    const first = midpoint(options[0].node);
    const stride = options.length > 1 ? midpoint(options[1].node) - first : 0;
    const index = stride > 0 ? Math.round((windowCenter() - first) / stride) : 0;
    return options[Math.max(0, Math.min(index, options.length - 1))];
  }

  function highlight(option) {
    if (centered === option) return;
    if (centered) delete centered.node.dataset.centered;
    centered = option;
    if (centered) centered.node.dataset.centered = 'true';
  }

  function center(option = byId.get(pending?.id ?? requestAnchor ?? selectedId) ?? options[0]) {
    highlight(option);
    if (!option || !element.clientHeight) return;
    const distance = midpoint(option.node) - windowCenter();
    if (Math.abs(distance) > 0.5) element.scrollTop += distance;
  }

  function updateStatus() {
    element.setAttribute('aria-disabled', String(blocked()));
    element.setAttribute('aria-busy', String(Boolean(pending)));
  }

  function clearGesture() {
    clearTimeout(timer);
    timer = undefined;
    gesture = undefined;
  }

  async function commit(option) {
    clearGesture();
    if (blocked() || !option || option.id === selectedId) { center(); return; }
    const request = { id: option.id };
    pending = request;
    updateStatus();
    center(option);
    try {
      await choose(option.id);
    } catch {
      // The caller reports the connection outcome. Keep the last confirmed value.
    } finally {
      if (pending === request) {
        pending = undefined;
        updateStatus();
        center();
      }
    }
  }

  function settleAfterMotion() {
    clearTimeout(timer);
    const active = gesture;
    if (!active || active.touching || blocked()) return;
    timer = setTimeout(() => {
      if (gesture !== active || active.touching || blocked()) return;
      const top = element.scrollTop;
      // Check the final measured position even if a scroll event was coalesced.
      const moved = active.moved || Math.abs(top - active.start) > 0.5;
      if (Math.abs(top - active.last) > 0.5) {
        active.last = top;
        active.moved = moved;
        settleAfterMotion();
        return;
      }
      if (moved && element.isConnected) void commit(nearest());
      else { clearGesture(); center(); }
    }, active.touch ? touchSettleDelay : settleDelay);
  }

  function beginGesture(touching) {
    if (blocked() || !element.clientHeight) return;
    clearTimeout(timer);
    if (touching && gesture?.touch) {
      // Let the finger return to the wheel without ending the scroll session.
      gesture.touching = true;
      return;
    }
    const start = element.scrollTop;
    gesture = { start, last: start, touch: touching, touching, moved: false };
  }

  element.addEventListener('touchstart', event => {
    if (event.touches.length !== 1) { clearGesture(); center(); return; }
    beginGesture(true);
  }, { passive: true });

  element.addEventListener('touchend', event => {
    if (!gesture?.touching || event.touches.length) return;
    gesture.touching = false;
    settleAfterMotion();
  }, { passive: true });

  element.addEventListener('touchcancel', () => {
    clearGesture();
    center();
  }, { passive: true });

  element.addEventListener('wheel', event => {
    if (blocked() || !event.deltaY || event.ctrlKey) return;
    if (!gesture) beginGesture(false);
    settleAfterMotion();
  }, { passive: true });

  element.addEventListener('scroll', () => {
    if (!gesture || blocked()) return;
    const top = element.scrollTop;
    if (Math.abs(top - gesture.start) > 0.5) gesture.moved = true;
    gesture.last = top;
    highlight(nearest());
    settleAfterMotion();
  }, { passive: true });

  element.addEventListener('click', event => {
    const target = event.target?.closest?.('.effect-wheel-option');
    if (target?.parentElement !== element || blocked()) return;
    // A synthetic click at the end of a swipe must not choose the tapped row.
    if (gesture?.touching || gesture?.moved) return;
    void commit(byId.get(Number(target.dataset.effect)));
  });

  element.addEventListener('keydown', event => {
    const offset = { ArrowUp: -1, ArrowDown: 1, PageUp: -3, PageDown: 3 }[event.key];
    if (!Number.isInteger(offset) && event.key !== 'Home' && event.key !== 'End') return;
    event.preventDefault();
    if (blocked() || gesture?.touching || event.repeat) return;
    const current = byId.get(selectedId)?.index ?? 0;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : current + offset;
    void commit(options[Math.max(0, Math.min(index, options.length - 1))]);
  });

  if (typeof ResizeObserver === 'function') {
    const resize = new ResizeObserver(() => { if (!gesture) center(); });
    resize.observe(element);
  }

  function setDisabled(value) {
    const next = Boolean(value);
    if (disabled === next) return;
    disabled = next;
    if (disabled) { clearGesture(); center(); }
    updateStatus();
  }

  function render(entries, confirmedId, disable = false, anchorId = null) {
    requestAnchor = anchorId;
    const selectable = [];
    const ids = new Set();
    for (const entry of entries ?? []) {
      if (entry?.available === false || !Number.isInteger(entry?.id) || typeof entry.name !== 'string' || ids.has(entry.id)) continue;
      ids.add(entry.id);
      selectable.push([entry.id, entry.name]);
    }
    const catalog = JSON.stringify(selectable);
    const changedCatalog = catalog !== signature;
    const changedSelection = confirmedId !== selectedId;
    if (changedCatalog) {
      clearGesture();
      signature = catalog;
      options = selectable.map(([id, name], index) => {
        const node = element.ownerDocument.createElement('div');
        node.className = 'effect-wheel-option';
        node.setAttribute('role', 'option');
        node.id = `${wheelId}-${id}`;
        node.textContent = name;
        node.dataset.effect = String(id);
        return { id, index, node };
      });
      centered = undefined;
      byId = new Map(options.map(option => [option.id, option]));
      element.replaceChildren(...options.map(option => option.node));
    }
    if (changedSelection) { clearGesture(); selectedId = confirmedId; }
    if (changedCatalog || changedSelection) {
      for (const option of options) option.node.setAttribute('aria-selected', String(option.id === selectedId));
      const current = byId.get(selectedId);
      if (current) element.setAttribute('aria-activedescendant', current.node.id);
      else element.removeAttribute('aria-activedescendant');
    }
    setDisabled(disable);
    updateStatus();
    if (!gesture) center();
  }

  return {
    render,
    setDisabled,
    cancel() {
      clearGesture();
      pending = undefined;
      updateStatus();
      center();
    }
  };
}
