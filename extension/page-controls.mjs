export function collectPage(full, maxControls, targetIndex = null, maxChars = 0, scrollTarget = false, includeValue = false) {
  const selector = 'a[href],button,input,textarea,select,[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[tabindex]:not([tabindex="-1"])';
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0';
  };
  const label = (element) => {
    const labelled = element.getAttribute('aria-labelledby')
      ?.split(/\s+/).map((id) => document.getElementById(id)?.innerText ?? '').join(' ');
    const labels = element.labels ? Array.from(element.labels).map((item) => item.innerText ?? item.textContent ?? '').join(' ') : '';
    return String(element.getAttribute('aria-label') || labelled || labels || element.innerText || element.textContent || element.getAttribute('placeholder') || element.getAttribute('title') || '')
      .replace(/\s+/g, ' ').trim().slice(0, 180);
  };
  const describe = (element) => ({
    tag: element.tagName.toLowerCase(),
    role: element.getAttribute('role') ?? '',
    type: element.getAttribute('type') ?? '',
    name: element.getAttribute('name') ?? '',
    id: element.id ?? '',
    placeholder: element.getAttribute('placeholder') ?? '',
    autocomplete: element.getAttribute('autocomplete') ?? '',
    editable: element.isContentEditable || element.getAttribute('role') === 'textbox' || element.tagName.toLowerCase() === 'textarea' || (element.tagName.toLowerCase() === 'input' && ['text', 'search', 'email', 'url', 'tel', 'number', 'date', 'month', 'week', 'time', 'datetime-local'].includes((element.getAttribute('type') || 'text').toLowerCase())),
    label: label(element),
  });
  const elements = Array.from(document.querySelectorAll(selector)).filter(visible).slice(0, maxControls);
  const itemFor = (element, index) => {
    const meta = describe(element);
    return {
      ref: `e${index + 1}`,
      index,
      fingerprint: JSON.stringify(meta),
      meta,
      label: meta.label || meta.placeholder || `${meta.tag} ${index + 1}`,
      disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
      sensitive: meta.type.toLowerCase() === 'password' || /(?:password|secret|token|auth|otp|credit|card|cvv|cvc|(?:^|[^a-z])pin(?:[-_]?code|[-_]?number)?(?:$|[^a-z]))/i.test(`${meta.name} ${meta.id} ${meta.placeholder} ${meta.label} ${meta.autocomplete}`),
    };
  };
  if (Number.isInteger(targetIndex)) {
    const element = elements[targetIndex];
    if (!element) return null;
    const item = itemFor(element, targetIndex);
    if (scrollTarget) element.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
    const rect = element.getBoundingClientRect();
    const viewportWidth = typeof window === 'undefined' ? 0 : Number(window.innerWidth);
    const viewportHeight = typeof window === 'undefined' ? 0 : Number(window.innerHeight);
    const inViewport = rect.width > 0 && rect.height > 0
      && rect.x < viewportWidth && rect.x + rect.width > 0
      && rect.y < viewportHeight && rect.y + rect.height > 0;
    return {
      ...item,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      inViewport,
      ...(includeValue ? { value: 'value' in element ? String(element.value) : (element.innerText ?? null) } : {}),
    };
  }
  const controls = elements.map((element, index) => {
    const item = itemFor(element, index);
    return { ref: item.ref, label: item.label, tag: item.meta.tag, role: item.meta.role, type: item.meta.type, placeholder: item.meta.placeholder, disabled: item.disabled, sensitive: item.sensitive };
  });
  return {
    title: String(document.title ?? '').slice(0, 300),
    url: String(location.href ?? '').slice(0, 2000),
    text: String(document.body?.innerText ?? '').slice(0, Math.min(100000, maxChars > 0 ? maxChars : full ? 30_000 : 8_000)),
    elements: controls,
    refs: elements.map((element, index) => itemFor(element, index)),
  };
}
