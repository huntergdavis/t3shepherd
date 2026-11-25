export function installDeskResize(handle, upper, workspace) {
  let drag;

  function bounds() {
    const height = upper.getBoundingClientRect().height;
    const total = height + workspace.getBoundingClientRect().height;
    const min = parseFloat(getComputedStyle(upper).minHeight);
    return { height, total, min, max: Math.max(min, total - parseFloat(getComputedStyle(workspace).minHeight)) };
  }

  function publish() {
    if (workspace.hidden) {
      const pointer = drag?.pointer;
      drag = null;
      if (pointer !== undefined && handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
      return;
    }
    const { height, total, min, max } = bounds();
    if (!total) return;
    for (const [name, size] of [["min", min], ["max", max], ["now", height]]) {
      handle.setAttribute("aria-value" + name, String(Math.round(100 * size / total)));
    }
  }

  function resize(height, { min, max }) {
    upper.style.setProperty("--desk-upper-height", Math.max(min, Math.min(max, height)) + "px");
    publish();
  }

  handle.addEventListener("pointerdown", event => {
    if (workspace.hidden || event.button !== 0 || drag) return;
    drag = { pointer: event.pointerId, y: event.clientY, height: bounds().height };
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener("pointermove", event => {
    if (!workspace.hidden && event.pointerId === drag?.pointer) resize(drag.height + event.clientY - drag.y, bounds());
  });
  function endDrag(event) {
    if (event.pointerId === drag?.pointer) drag = null;
  }
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) handle.addEventListener(type, endDrag);

  handle.addEventListener("keydown", event => {
    if (workspace.hidden || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const limits = bounds();
    const { height, min, max } = limits;
    const sizes = { ArrowUp: height - 24, ArrowDown: height + 24, Home: min, End: max };
    resize(sizes[event.key], limits);
  });

  const observer = new ResizeObserver(publish);
  observer.observe(upper);
  observer.observe(workspace);
}
