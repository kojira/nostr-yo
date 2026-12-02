// Small inline SVG icons (built with DOM APIs; no external assets, CSP-safe).
// Icons are decorative: the owning button always carries an aria-label.
export type IconName = "inbox" | "sent" | "reply" | "again" | "menu";

const PATHS: Record<IconName, string> = {
  // tray with arrow down
  inbox: "M12 3v10m0 0-4-4m4 4 4-4M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5h-4.5a3.5 3.5 0 0 1-7 0H4",
  // paper plane
  sent: "M21 3 10 14M21 3l-7 18-4-7-7-4 18-7",
  // curved arrow back
  reply: "M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3",
  // circular arrow
  again: "M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5",
  menu: "M4 6h16M4 12h16M4 18h16",
};

export function icon(name: IconName, size = 20): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", `icon icon-${name}`);
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", PATHS[name]);
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "2");
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  svg.append(p);
  return svg;
}

/** Replace a button's visible content with an icon (+ optional short text); label goes to aria-label/title. */
export function iconButton(b: HTMLElement, name: IconName, label: string, text?: string) {
  b.replaceChildren(icon(name));
  if (text) { const s = document.createElement("span"); s.className = "btn-text"; s.textContent = text; b.append(s); }
  b.setAttribute("aria-label", label);
  b.title = label;
}
