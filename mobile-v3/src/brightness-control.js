export function mountBrightness(id, change) {
  const range = document.getElementById(id);
  const field = document.getElementById(`${id}-control`);
  const value = document.getElementById(`${id}-value`);

  function showValue() {
    const percent = `${range.value}%`;
    value.textContent = percent;
    range.setAttribute('aria-valuetext', percent);
  }

  range.oninput = showValue;
  range.onchange = () => change(Math.round(Number(range.value) * 255 / 100));

  return {
    render(level, disabled) {
      field.hidden = !Number.isInteger(level) || level < 1 || level > 255;
      range.disabled = disabled;
      if (!field.hidden) {
        range.value = String(Math.max(1, Math.round(level * 100 / 255)));
        showValue();
      }
    },
    setDisabled(disabled) { range.disabled = disabled; }
  };
}
