import { element } from "../view/dom";
import { mainRows, mobilePages, mobileTools, modifiers, navigation, numpad } from "./layouts";
import type { GridKey, Key } from "./layouts";

function keyButton([label, usage, units = 1, shifted]: Key): HTMLButtonElement {
  if (label === null || typeof usage !== "number") throw new Error("Invalid physical keyboard key");
  const button = document.createElement("button");
  if (shifted) {
    const upper = document.createElement("small");
    upper.textContent = shifted;
    button.append(upper);
  }
  const legend = document.createElement("span");
  legend.textContent = label;
  const special: Record<number, readonly [string, string]> = {
    40: ["回车", "M20 5v8H4m5-5-5 5 5 5"],
    88: ["数字键盘回车", "M20 5v8H4m5-5-5 5 5 5"],
    42: ["退格", "M10 5a2 2 0 0 0-1.34.52L2.33 11.26a1 1 0 0 0 0 1.48l6.33 5.74A2 2 0 0 0 10 19h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2ZM12.5 9.5l5 5m0-5-5 5"],
    225: ["Shift", "m3 12 9-9 9 9h-5v9H8v-9H3Z"],
    229: ["右 Shift", "m3 12 9-9 9 9h-5v9H8v-9H3Z"],
  };
  const glyph = special[usage];
  if (glyph) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", glyph[1]);
    svg.append(path);
    button.append(svg);
  } else button.append(legend);
  button.setAttribute("aria-label", glyph?.[0] || label);
  button.dataset[usage >= 224 ? "modifier" : "key"] = String(usage);
  button.dataset.units = String(units);
  button.style.gridColumn = `span ${units * 4}`;
  return button;
}

function mobileRow(keys: readonly Key[]): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "mobile-row";
  for (const [label, key, units = 1, shifted] of keys) {
    let child: HTMLElement;
    if (label === null) child = document.createElement("span");
    else if (typeof key === "string") {
      child = document.createElement("button");
      child.textContent = label;
      if (key === "undo") child.dataset.shortcut = key;
      else child.dataset.keyLayer = key;
      if (key === "functions") child.setAttribute("aria-pressed", "false");
    } else {
      child = keyButton([label, key, units, shifted]);
      if (label === "⇧") child.setAttribute("aria-label", "Shift");
    }
    child.style.gridColumn = `span ${units * 4}`;
    row.append(child);
  }
  return row;
}

function cluster(className: string, keys: readonly GridKey[]): HTMLDivElement {
  const container = document.createElement("div");
  container.className = className;
  for (const [label, usage, column, row] of keys) {
    const button = keyButton([label, usage]);
    button.style.gridColumn = String(column);
    button.style.gridRow = String(row);
    container.append(button);
  }
  return container;
}

export interface KeyboardElements { mobile: HTMLDivElement; tools: HTMLDivElement }
export function renderKeyboard(): KeyboardElements {
  for (const [label, usage] of modifiers) {
    const button = document.createElement("button");
    button.textContent = label;
    button.dataset.modifier = String(usage);
    element("modifiers", HTMLElement).append(button);
  }
  for (const name of ["main", "aux"] as const) {
    const page = document.createElement("div");
    page.id = `keys-${name}`;
    page.dataset.page = name;
    page.className = "keyboard-page";
    page.setAttribute("role", "group");
    page.setAttribute("aria-label", name === "main" ? "主键盘" : "导航和数字键盘");
    if (name === "main") {
      for (const keys of mainRows) {
        const row = document.createElement("div");
        row.className = "physical-row";
        for (const key of keys) {
          if (key[0] !== null) row.append(keyButton(key));
          else {
            const spacer = document.createElement("span");
            spacer.style.gridColumn = `span ${(key[2] ?? 1) * 4}`;
            row.append(spacer);
          }
        }
        page.append(row);
      }
    } else page.append(cluster("navigation-cluster", navigation), cluster("numpad", numpad));
    element(name === "main" ? "full-keyboard" : "aux-keyboard", HTMLElement).append(page);
  }
  const mobile = document.createElement("div");
  mobile.id = "mobile-keyboard";
  mobile.dataset.layer = "letters";
  mobile.setAttribute("role", "group");
  mobile.setAttribute("aria-label", "手机键盘");
  const tools = mobileRow(mobileTools);
  tools.classList.add("mobile-tools");
  mobile.append(tools);
  for (const [layer, label, rows] of mobilePages) {
    const page = document.createElement("div");
    page.className = "mobile-key-page";
    page.dataset.mobileLayer = layer;
    page.setAttribute("role", "group");
    page.setAttribute("aria-label", label);
    page.hidden = layer !== "letters";
    for (const keys of rows) page.append(mobileRow(keys));
    mobile.append(page);
  }
  element("full-keyboard", HTMLElement).append(mobile);
  return { mobile, tools };
}
