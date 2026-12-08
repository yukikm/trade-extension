// Read only an explicit direction selector that belongs to the picked order input's ticket.
(() => {
  const ticket = 'form,[role="form"]';
  const group = 'fieldset,[role="group"],[role="radiogroup"],[role="tablist"]';
  const native = 'input[type="radio"]';
  const semantic = '[role="radio"],[role="tab"],button[type="button"][aria-pressed]';

  function labelText(element) {
    const root = element.getRootNode();
    const ids = element.getAttribute('aria-labelledby')?.trim().split(/\s+/);
    if (ids?.length) return ids.map((id) => root.getElementById(id)?.textContent ?? '').join(' ');
    return element.getAttribute('aria-label')?.trim() || '';
  }

  function side(label) {
    const parts = label
      .trim()
      .toLowerCase()
      .split(/[\s/／・()（）]+/)
      .filter(Boolean);
    if (parts.length && parts.every((p) => ['buy', 'long', '買い', 'ロング'].includes(p))) return 'long';
    if (parts.length && parts.every((p) => ['sell', 'short', '売り', 'ショート'].includes(p))) return 'short';
    return null;
  }

  function usable(element) {
    return (
      !element.closest('[hidden],[inert],[aria-hidden="true"],[aria-disabled="true"]') &&
      !element.matches(':disabled') &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      element.getClientRects().length > 0
    );
  }

  function directionGroup(element) {
    const label =
      labelText(element) ||
      (element.matches('fieldset') ? element.querySelector(':scope > legend')?.textContent : '');
    if (!label?.trim()) return true;
    const name = label.trim().toLowerCase().replace(/\s+/g, ' ');
    return (
      /^(?:(?:order|trade|trading) )?(?:side|direction)$/.test(name) ||
      /^(?:long\s*[/／]\s*short|buy\s*[/／]\s*sell|売買方向|注文方向|売買|方向|ロング\s*[/／]\s*ショート)$/.test(
        name
      )
    );
  }

  function separateLabelledSection(control, input, scope) {
    // Position lists and charts can expose their own Long/Short tablist inside a ticket.
    let node = control.parentElement;
    while (node && node !== scope && !node.contains(input)) {
      if (node.matches(group + ',section,[role="region"]') && !directionGroup(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  function read(input) {
    if (!(input instanceof HTMLInputElement) || !input.isConnected) return null;
    const scope = input.closest(ticket) ?? input.closest(group);
    if (!scope || !usable(scope)) return null;
    const owner = input.closest(ticket);
    const groups = new Map();

    for (const control of scope.querySelectorAll(native + ',' + semantic)) {
      // A dialog, nested form or externally associated control may be a different ticket.
      if (
        control.closest(ticket) !== owner ||
        control.closest('dialog,[role="dialog"]') !== input.closest('dialog,[role="dialog"]')
      )
        continue;
      if (!usable(control) || separateLabelledSection(control, input, scope)) continue;
      let key, state, label;
      if (control.matches(native)) {
        if (!control.name || control.form !== input.form) continue;
        const closestGroup = control.closest(group);
        if (closestGroup && scope.contains(closestGroup) && !directionGroup(closestGroup)) continue;
        key = 'radio:' + control.name;
        state = control.checked;
        label = labelText(control) || Array.from(control.labels, (el) => el.textContent).join(' ');
      } else {
        const role = control.getAttribute('role');
        const groupRole = role === 'tab' ? 'tablist' : role === 'radio' ? 'radiogroup' : 'group';
        key = control.closest('[role="' + groupRole + '"]');
        if (!key || !scope.contains(key) || !directionGroup(key)) continue;
        const flag = control.getAttribute(
          role === 'tab' ? 'aria-selected' : role === 'radio' ? 'aria-checked' : 'aria-pressed'
        );
        state = flag === 'true' ? true : flag === 'false' ? false : null;
        label = labelText(control) || control.textContent;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ side: side(label), state });
    }
    // Two plausible switches are ambiguous even when both currently agree.
    const plausible = [...groups.values()].filter((options) => options.some((o) => o.side));
    if (plausible.length !== 1) return null;
    const [options] = plausible;
    if (
      options.length !== 2 ||
      new Set(options.map((o) => o.side)).size !== 2 ||
      options.some((o) => !o.side || o.state === null)
    )
      return null;
    const selected = options.filter((o) => o.state);
    return selected.length === 1 ? selected[0].side : null;
  }
  globalThis.PerpAtlasDirection = Object.freeze({ read });
})();
