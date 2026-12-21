export const OVERLAY_COLOR = '#E9C503';

const SHARED_STYLE = `
  :host { all: initial; pointer-events: none; }
  *, *::before, *::after { box-sizing: border-box; pointer-events: none; }
  .hv-frame {
    position: fixed;
    inset: 3px;
    border: 2px solid rgba(233, 197, 3, 0.72);
    border-radius: 4px;
    box-shadow:
      inset 0 0 18px 2px rgba(233, 197, 3, 0.28),
      inset 0 0 56px 10px rgba(233, 197, 3, 0.12),
      0 0 12px 1px rgba(233, 197, 3, 0.2);
    opacity: 0;
    transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1);
  }
  .hv-frame.hv-active { opacity: 1; }
  .hv-particles {
    position: fixed;
    inset: 0;
    overflow: hidden;
    opacity: 0;
    transition: opacity 220ms cubic-bezier(0.16, 1, 0.3, 1);
  }
  .hv-frame.hv-active ~ .hv-particles { opacity: 1; }
  .hv-particle {
    position: absolute;
    width: var(--hv-s, 3px);
    height: var(--hv-s, 3px);
    border-radius: 50%;
    background: #E9C503;
    box-shadow: 0 0 6px 1px rgba(233, 197, 3, 0.85), 0 0 14px 3px rgba(233, 197, 3, 0.35);
    opacity: 0;
    animation: hv-particle-drift var(--hv-dur, 3.2s) ease-in-out var(--hv-delay, 0s) infinite alternate;
    animation-play-state: paused;
  }
  .hv-frame.hv-active ~ .hv-particles .hv-particle {
    opacity: var(--hv-rest-opacity, 0.24);
    animation-play-state: running;
  }
  :host([data-hv-capture-hidden]) .hv-particle { animation-play-state: paused; }
  @keyframes hv-particle-drift {
    0%, 100% { opacity: var(--hv-rest-opacity, 0.24); transform: translate3d(0, 0, 0) scale(0.82); }
    50% { opacity: var(--hv-o, 0.6); transform: translate3d(var(--hv-dx, 0px), var(--hv-dy, 0px), 0) scale(1.05); }
  }
  .hv-target {
    position: fixed;
    left: 0;
    top: 0;
    width: 0;
    height: 0;
    border: 1px solid rgba(233, 197, 3, 0.6);
    border-radius: 8px;
    background: rgba(233, 197, 3, 0.035);
    box-shadow: 0 0 0 2px rgba(233, 197, 3, 0.12), 0 0 22px rgba(233, 197, 3, 0.32);
    opacity: 0;
    transition: left 110ms ease-out, top 110ms ease-out, width 110ms ease-out, height 110ms ease-out,
      opacity 100ms ease-out, box-shadow 120ms ease-out;
  }
  .hv-target.hv-active { opacity: 1; }
  .hv-target.hv-focus {
    border-color: rgba(233, 197, 3, 0.92);
    background: rgba(233, 197, 3, 0.07);
    box-shadow: 0 0 0 3px rgba(233, 197, 3, 0.24), 0 0 28px rgba(233, 197, 3, 0.48);
  }
  .hv-cursor {
    position: fixed;
    left: 0;
    top: 0;
    width: 28px;
    height: 36px;
    opacity: 0;
    transform: translate3d(var(--hv-cx, 0px), var(--hv-cy, 0px), 0);
    transition: transform 125ms cubic-bezier(0.22, 0.82, 0.25, 1), opacity 90ms ease-out;
  }
  .hv-cursor.hv-active { opacity: 1; }
  .hv-cursor.hv-idle { transition: transform 380ms cubic-bezier(0.16, 1, 0.3, 1), opacity 120ms ease-out; }
  .hv-cursor.hv-instant { transition: none !important; }
  .hv-cursor svg {
    display: block;
    width: 28px;
    height: 36px;
    overflow: visible;
    transform-origin: 0 0;
    filter: drop-shadow(0 2px 3px rgba(0, 0, 0, 0.5)) drop-shadow(0 0 5px rgba(233, 197, 3, 0.5));
  }
  .hv-cursor.hv-entering svg { animation: hv-cursor-arrive 260ms cubic-bezier(0.16, 1, 0.3, 1) 1 both; }
  @keyframes hv-cursor-arrive {
    0% { opacity: 0; transform: translate3d(7px, 3px, 0) scale(0.9); }
    100% { opacity: 1; transform: translate3d(0, 0, 0) scale(1); }
  }
  .hv-cursor.hv-click svg { animation: hv-cursor-press 170ms ease-out 1; }
  @keyframes hv-cursor-press {
    0% { transform: scale(1); }
    40% { transform: scale(0.86); }
    100% { transform: scale(1); }
  }
  .hv-ring {
    position: absolute;
    left: 1px;
    top: 1px;
    width: 22px;
    height: 22px;
    border: 1.5px solid rgba(233, 197, 3, 0.8);
    border-radius: 50%;
    opacity: 0;
  }
  .hv-cursor.hv-click .hv-ring { animation: hv-ring-click 230ms ease-out 1 both; }
  @keyframes hv-ring-click {
    0% { transform: scale(0.45); opacity: 0.7; }
    100% { transform: scale(1.25); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .hv-frame, .hv-particles { transition-duration: 100ms; }
    .hv-particle { animation: none !important; opacity: var(--hv-rest-opacity, 0.24); }
    .hv-cursor, .hv-cursor.hv-idle { transition-duration: 150ms, 100ms; }
    .hv-cursor.hv-entering svg { animation: none; }
  }
`;

const SHARED_MARKUP = `
  <div class="hv-frame"></div>
  <div class="hv-particles"></div>
  <div class="hv-target"></div>
  <div class="hv-cursor">
    <svg viewBox="0 0 28 36" aria-hidden="true">
      <path d="M0 0 L0 25.6 L6.4 19.8 L10.9 30.2 L15.6 28.2 L11.0 17.8 L19.4 17.8 Z" fill="#E9C503" stroke="#141414" stroke-width="1.6" stroke-linejoin="round"/>
      <path d="M3 5 L3 19" fill="none" stroke="rgba(255,255,255,0.55)" stroke-width="1" stroke-linecap="round"/>
    </svg>
    <i class="hv-ring"></i>
  </div>
`;

export function visualOverlayFactory() {
  const HOST_ID = 'hermes-visual-overlay';
  const OVERLAY_VERSION = '14';
  let host = null;
  let lastPoint = null;
  let hideTimer = null;
  let hasEntered = false;
  let captureHideCount = 0;
  let savedDisplay = { value: '', priority: '' };

  const addParticles = (shadow) => {
    const layer = shadow?.querySelector('.hv-particles');
    if (!layer) return;
    const random = Math.random;
    const add = (left, top, dx, dy, size, duration, delay, opacity, restOpacity) => {
      const particle = document.createElement('span');
      particle.className = 'hv-particle';
      particle.style.left = left;
      particle.style.top = top;
      particle.style.setProperty('--hv-s', `${size.toFixed(2)}px`);
      particle.style.setProperty('--hv-dx', `${dx.toFixed(1)}px`);
      particle.style.setProperty('--hv-dy', `${dy.toFixed(1)}px`);
      particle.style.setProperty('--hv-dur', `${duration.toFixed(2)}s`);
      particle.style.setProperty('--hv-delay', `${delay.toFixed(2)}s`);
      particle.style.setProperty('--hv-o', opacity.toFixed(2));
      particle.style.setProperty('--hv-rest-opacity', restOpacity.toFixed(2));
      layer.appendChild(particle);
    };
    for (let i = 0; i < 18; i += 1) {
      const size = 2.5 + random() * 3;
      const duration = 2.8 + random() * 2.2;
      const delay = random() * 1.8;
      const opacity = 0.38 + random() * 0.16;
      const restOpacity = 0.14 + random() * 0.1;
      const offset = 6 + random() * 16;
      const span = random() * 100;
      add(`${span.toFixed(2)}%`, `${offset.toFixed(1)}px`, (random() - 0.5) * 22, 14 + random() * 20, size, duration, delay, opacity, restOpacity);
      add(`${span.toFixed(2)}%`, `calc(100% - ${offset.toFixed(1)}px)`, (random() - 0.5) * 22, -(14 + random() * 20), size, duration, delay + 0.25, opacity, restOpacity);
      add(`${offset.toFixed(1)}px`, `${span.toFixed(2)}%`, 14 + random() * 20, (random() - 0.5) * 22, size, duration, delay + 0.5, opacity, restOpacity);
      add(`calc(100% - ${offset.toFixed(1)}px)`, `${span.toFixed(2)}%`, -(14 + random() * 20), (random() - 0.5) * 22, size, duration, delay + 0.75, opacity, restOpacity);
    }
  };

  const ensure = () => {
    const existing = document.getElementById(HOST_ID);
    if (existing && existing.isConnected && existing.getAttribute?.('data-hv-version') === OVERLAY_VERSION) {
      host = existing;
      return host;
    }
    if (existing && existing.isConnected) existing.remove?.();
    const element = document.createElement('div');
    element.id = HOST_ID;
    element.setAttribute('data-hv-version', OVERLAY_VERSION);
    element.setAttribute('aria-hidden', 'true');
    element.style.cssText = 'position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:2147483647;';
    const shadow = element.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${SHARED_STYLE}</style>${SHARED_MARKUP}`;
    addParticles(shadow);
    document.documentElement.appendChild(element);
    host = element;
    return host;
  };

  const root = () => ensure()?.shadowRoot ?? null;
  const query = (selector) => root()?.querySelector(selector) ?? null;
  const asRect = (value) => {
    if (!value || !Number.isFinite(value.x) || !Number.isFinite(value.y)
      || !Number.isFinite(value.width) || !Number.isFinite(value.height)
      || value.width <= 0 || value.height <= 0) return null;
    return { x: value.x, y: value.y, width: value.width, height: value.height };
  };
  const centerOf = (rect) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
  const setCursorPoint = (cursor, point) => {
    cursor.style.setProperty('--hv-cx', `${point.x}px`);
    cursor.style.setProperty('--hv-cy', `${point.y}px`);
  };
  const idlePoint = (point = null) => {
    const width = Math.max(1, Number(window.innerWidth) || 1);
    const height = Math.max(1, Number(window.innerHeight) || 1);
    const left = point && point.x < width / 2;
    return {
      x: left ? 16 : Math.max(16, width - 44),
      y: Math.round(Math.min(Math.max(16, height - 52), Math.max(16, (point?.y ?? height * 0.68) + (point ? 12 : 0)))),
    };
  };
  const clearEntryAnimation = (cursor = null) => {
    cursor?.classList.remove('hv-entering');
  };

  const show = (params = {}) => {
    try {
      const frame = query('.hv-frame');
      if (!frame) return false;
      frame.classList.add('hv-active');
      const action = String(params.action ?? '');
      const target = query('.hv-target');
      const cursor = query('.hv-cursor');
      if (!target || !cursor) return false;
      if (!action) {
        if (!lastPoint) lastPoint = idlePoint();
        cursor.classList.add('hv-instant', 'hv-active', 'hv-idle');
        setCursorPoint(cursor, lastPoint);
        void cursor.getBoundingClientRect();
        cursor.classList.remove('hv-instant');
        if (!hasEntered) {
          hasEntered = true;
          if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            cursor.classList.add('hv-entering');
            cursor.querySelector?.('svg')?.addEventListener?.('animationend', () => clearEntryAnimation(cursor), { once: true });
          }
        }
        return true;
      }

      if (hideTimer !== null) window.clearTimeout(hideTimer);
      hideTimer = null;
      clearEntryAnimation(cursor);
      hasEntered = true;
      target.classList.remove('hv-active', 'hv-focus');
      cursor.classList.remove('hv-click', 'hv-idle');

      const from = asRect(params.from);
      const to = asRect(params.to);
      const rect = asRect(params.rect) ?? asRect(params.target);
      const targetRect = action === 'drag' ? to ?? rect : rect;
      if (targetRect) {
        target.style.left = `${targetRect.x}px`;
        target.style.top = `${targetRect.y}px`;
        target.style.width = `${targetRect.width}px`;
        target.style.height = `${targetRect.height}px`;
        target.classList.add('hv-active');
        if (['type', 'select', 'check'].includes(action)) target.classList.add('hv-focus');
      } else {
        target.classList.remove('hv-active', 'hv-focus');
      }

      let point = targetRect ? centerOf(targetRect) : {
        x: Number.isFinite(params.x) ? params.x : window.innerWidth / 2,
        y: Number.isFinite(params.y) ? params.y : window.innerHeight / 2,
      };
      if (action === 'type' && targetRect) {
        point = { x: targetRect.x + Math.max(10, targetRect.width - 18), y: targetRect.y + targetRect.height / 2 };
      }

      if (action === 'drag' && from && targetRect) {
        cursor.classList.add('hv-instant', 'hv-active');
        setCursorPoint(cursor, centerOf(from));
        void cursor.getBoundingClientRect();
        cursor.classList.remove('hv-instant');
        setCursorPoint(cursor, point);
      } else if (lastPoint) {
        setCursorPoint(cursor, point);
        cursor.classList.add('hv-active');
      } else {
        cursor.classList.add('hv-instant', 'hv-active');
        setCursorPoint(cursor, point);
        void cursor.getBoundingClientRect();
        cursor.classList.remove('hv-instant');
      }
      lastPoint = point;
      return true;
    } catch {
      return false;
    }
  };

  const end = (params = {}) => {
    try {
      const target = query('.hv-target');
      const cursor = query('.hv-cursor');
      if (!target || !cursor) return false;
      if (hideTimer !== null) window.clearTimeout(hideTimer);
      const action = String(params.action ?? '');
      if (action === 'click') {
        cursor.classList.remove('hv-click');
        void cursor.getBoundingClientRect();
        cursor.classList.add('hv-click');
      }
      hideTimer = window.setTimeout(() => {
        target.classList.remove('hv-active', 'hv-focus');
        cursor.classList.remove('hv-click', 'hv-instant');
        const parked = idlePoint(lastPoint);
        cursor.classList.add('hv-idle');
        void cursor.getBoundingClientRect();
        setCursorPoint(cursor, parked);
        lastPoint = parked;
        hideTimer = null;
      }, action === 'click' ? 270 : ['type', 'select', 'check'].includes(action) ? 420 : action === 'drag' ? 230 : 190);
      return true;
    } catch {
      return false;
    }
  };

  const hideForCapture = () => {
    try {
      const current = document.getElementById(HOST_ID) ?? host;
      if (!current?.isConnected) return false;
      if (captureHideCount === 0) {
        savedDisplay = {
          value: current.style.getPropertyValue('display'),
          priority: current.style.getPropertyPriority('display'),
        };
      }
      captureHideCount += 1;
      current.style.setProperty('display', 'none', 'important');
      current.setAttribute('data-hv-capture-hidden', 'true');
      return true;
    } catch {
      return false;
    }
  };

  const restoreAfterCapture = () => {
    try {
      if (captureHideCount === 0) return false;
      captureHideCount -= 1;
      if (captureHideCount === 0) {
        const current = document.getElementById(HOST_ID) ?? host;
        if (current?.isConnected) {
          current.style.removeProperty('display');
          if (savedDisplay.value) current.style.setProperty('display', savedDisplay.value, savedDisplay.priority);
          current.removeAttribute('data-hv-capture-hidden');
        }
        savedDisplay = { value: '', priority: '' };
      }
      return true;
    } catch {
      return false;
    }
  };

  const cleanup = () => {
    try {
      if (hideTimer !== null) window.clearTimeout(hideTimer);
      hideTimer = null;
      clearEntryAnimation();
      hasEntered = false;
      lastPoint = null;
      captureHideCount = 0;
      savedVisibility = '';
      const current = document.getElementById(HOST_ID) ?? host;
      if (!current?.isConnected) {
        host = null;
        return false;
      }
      current.remove();
      host = null;
      return true;
    } catch {
      return false;
    }
  };

  window.__hermesVisualOverlay = { show, end, hideForCapture, restoreAfterCapture, cleanup, isVisible: () => Boolean(host?.isConnected) };
  return true;
}

export function visualSetupExpression() {
  // Keep declarations inside a function scope: this expression is evaluated in
  // the same persistent isolated world for every action.
  return `(() => { const SHARED_STYLE = ${JSON.stringify(SHARED_STYLE)}; const SHARED_MARKUP = ${JSON.stringify(SHARED_MARKUP)}; return (${visualOverlayFactory.toString()})(); })()`;
}

export function visualShowExpression(params = {}) {
  return `window.__hermesVisualOverlay ? window.__hermesVisualOverlay.show(${JSON.stringify(params)}) : false`;
}

export function visualEndExpression(params = {}) {
  return `window.__hermesVisualOverlay ? window.__hermesVisualOverlay.end(${JSON.stringify(params)}) : false`;
}

export function visualCaptureHideExpression() {
  return 'window.__hermesVisualOverlay ? window.__hermesVisualOverlay.hideForCapture() : false';
}

export function visualCaptureRestoreExpression() {
  return 'window.__hermesVisualOverlay ? window.__hermesVisualOverlay.restoreAfterCapture() : false';
}

export function visualCleanupExpression() {
  return `window.__hermesVisualOverlay ? window.__hermesVisualOverlay.cleanup() : false`;
}
