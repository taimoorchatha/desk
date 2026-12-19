// Drives a ModelPicker on the fake DOM as the owner would: find its button,
// open it, click a row by the model's name.
import { act } from "react";

const reactProps = (node: any) => node[Object.keys(node).find((key) => key.startsWith("__reactProps"))!];

function find(match: (node: any) => boolean, at: any): any {
  if (match(at)) return at;
  for (const child of at.childNodes ?? []) {
    const found = find(match, child);
    if (found) return found;
  }
}

export function modelButton(container: any, label = "Model"): any {
  return find((node) => node.attributes?.["aria-haspopup"] === "listbox" && node.attributes["aria-label"]?.startsWith(`${label}:`), container);
}

// The rows of the open picker, as [name, disabled].
export function modelRows(container: any): [string, boolean][] {
  const rows: [string, boolean][] = [];
  const walk = (node: any) => {
    if (node.attributes?.role === "option") rows.push([node.childNodes[0].textContent, node.attributes["aria-disabled"] === "true"]);
    node.childNodes?.forEach(walk);
  };
  walk(container);
  return rows;
}

// The fake DOM has no layout, so the popover is placed against a made-up one.
export async function openModels(container: any, label = "Model"): Promise<void> {
  const button = modelButton(container, label);
  const element = Object.getPrototypeOf(button);
  const hadRect = "getBoundingClientRect" in element;
  if (!hadRect) element.getBoundingClientRect = () => ({ top: 0, bottom: 0, left: 0 });
  await act(async () => reactProps(button).onClick());
  if (!hadRect) delete element.getBoundingClientRect;
}

export async function pickModel(container: any, name: string, label = "Model"): Promise<void> {
  await openModels(container, label);
  const row = find((node) => node.attributes?.role === "option" && node.childNodes[0].textContent === name, modelButton(container, label).parentNode);
  await act(async () => reactProps(row).onClick());
}
