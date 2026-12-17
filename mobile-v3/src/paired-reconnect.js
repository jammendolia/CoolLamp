const retryDelays = [1000, 3000, 8000, 20000, 30000];

// A foreground device gets one reconnect attempt at a time. The caller marks
// outcomes that require pairing or another explicit decision as non-retryable.
export function pairedReconnect({ eligible, attempt, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let timer = null;
  let inFlight = false;
  let index = 0;

  function cancel() {
    if (timer !== null) clearTimer(timer);
    timer = null;
  }

  function schedule(delay = retryDelays[index]) {
    if (timer !== null || inFlight || !eligible()) return;
    timer = setTimer(async () => {
      timer = null;
      if (!eligible()) return;
      inFlight = true;
      let retry = false;
      try {
        retry = await attempt();
        if (retry) index = Math.min(index + 1, retryDelays.length - 1);
        else index = 0;
      } finally {
        inFlight = false;
        if (retry) schedule();
      }
    }, delay);
  }

  return {
    wake() { cancel(); index = 0; schedule(0); },
    lost() { schedule(); },
    suspend: cancel
  };
}
