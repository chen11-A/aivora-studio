// The focused widget owns its shortcuts, even when it contains an SVG icon.
// Window-level shortcuts remain available on the background and transport bar.
export function keyFocus(event: KeyboardEvent): Element | null {
  return event.target instanceof Element ? event.target : document.activeElement;
}

export function stageKeyBlocked(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat || event.keyCode === 229) return true;
  if (document.querySelector('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')) return true;
  const target = keyFocus(event);
  if (!target) return false;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return !!target.closest([
    "input", "textarea", "select", "summary", "[contenteditable]:not([contenteditable=false])",
    '[role="textbox"]', '[role="searchbox"]', '[role="spinbutton"]', '[role="combobox"]',
    '[role="menu"]', '[role="tree"]', '[role="listbox"]', '[role="grid"]', '[inert]', '[data-local-keys]',
  ].join(","));
}

export function focusedControl(event: KeyboardEvent) {
  return keyFocus(event)?.closest([
    "a", "button", "audio", "video", '[role="button"]', '[role="slider"]', '[role="tab"]',
    '[role="checkbox"]', '[role="switch"]', '[role="separator"]', '[role="radio"]',
  ].join(","));
}
