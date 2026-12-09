// Cost & ROI panel (#403): GoModel's own Usage/Costs dashboard, embedded
// read-only through the Desk's owner-authenticated relay to the sidecar that
// holds the gateway credential. The browser never holds a key.
export const DASHBOARD_ENTRY = "/desk/gomodel/admin/dashboard/usage/costs";
export const PRICE_CAPTION = "Dollar figures are API list-price equivalents, not subscription charges.";
export const UNAVAILABLE = "GoModel dashboard unavailable.";

function tag(name, text = "", className = "") {
  return Object.assign(document.createElement(name), { textContent: text, className });
}

export function mountRoiPanel(panel) {
  const heading = tag("div", "", "roi-heading");
  heading.append(tag("h2", "Cost & ROI"));
  const caption = tag("p", PRICE_CAPTION, "roi-caption");
  const status = tag("p", "", "roi-status");
  status.setAttribute("role", "status");
  const frameSlot = tag("div", "", "roi-frame");
  panel.replaceChildren(heading, caption, status, frameSlot);

  function setStatus(text, degraded = false) {
    status.dataset.degraded = String(degraded);
    status.hidden = !text;
    if (status.textContent !== text) status.textContent = text;
  }
  // Dropping the frame also ends its pending requests.
  const clear = () => frameSlot.replaceChildren();
  return {
    loading() {
      clear();
      setStatus("Checking the GoModel dashboard…");
    },
    unavailable() {
      clear();
      setStatus(UNAVAILABLE, true);
    },
    clear,
    ready() {
      setStatus("");
      if (frameSlot.querySelector("iframe")) return;
      const frame = tag("iframe");
      frame.title = "GoModel usage and costs";
      frame.setAttribute("referrerpolicy", "same-origin");
      frame.src = DASHBOARD_ENTRY;
      frameSlot.replaceChildren(frame);
    },
  };
}
