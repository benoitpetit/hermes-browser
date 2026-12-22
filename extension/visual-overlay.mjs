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
  .hv-bubble {
    position: absolute;
    left: 50%;
    bottom: calc(100% + 8px);
    transform: translate(-50%, 4px);
    padding: 4px 8px;
    border-radius: 999px;
    background: #E9C503;
    color: #141414;
    font: 600 11px/1.2 system-ui, sans-serif;
    white-space: nowrap;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    opacity: 0;
    transition: opacity 140ms ease-out, transform 140ms cubic-bezier(0.16, 1, 0.3, 1);
    pointer-events: none;
  }
  .hv-cursor.hv-label .hv-bubble { opacity: 1; transform: translate(-50%, 0); }
  .hv-cursor[hv-below="true"] .hv-bubble { bottom: auto; top: calc(100% + 8px); transform: translate(-50%, -4px); }
  .hv-cursor[hv-below="true"].hv-label .hv-bubble { transform: translate(-50%, 0); }
  .hv-caret {
    position: absolute;
    left: 0;
    top: 0;
    width: 2px;
    height: 0;
    background: #E9C503;
    border-radius: 2px;
    box-shadow: 0 0 8px rgba(233, 197, 3, 0.8);
    opacity: 0;
    transition: height 140ms ease-out, opacity 120ms ease-out;
  }
  .hv-caret.hv-active { opacity: 1; animation: hv-caret-blink 620ms steps(2, end) infinite; }
  @keyframes hv-caret-blink { 0%, 45% { opacity: 1; } 50%, 100% { opacity: 0.12; } }
  .hv-bracket {
    position: fixed;
    left: 0;
    top: 0;
    width: 0;
    height: 0;
    border: 1.5px dashed rgba(233, 197, 3, 0.9);
    border-radius: 10px;
    box-shadow: 0 0 18px rgba(233, 197, 3, 0.25);
    opacity: 0;
    transition: left 140ms ease-out, top 140ms ease-out, width 140ms ease-out, height 140ms ease-out, opacity 140ms ease-out;
  }
  .hv-bracket.hv-active { opacity: 1; }
  .hv-track {
    position: fixed;
    right: 22px;
    bottom: 118px;
    width: 6px;
    height: 120px;
    border-radius: 999px;
    background: rgba(233, 197, 3, 0.22);
    box-shadow: 0 0 12px rgba(233, 197, 3, 0.25);
    opacity: 0;
    transition: opacity 160ms ease-out;
  }
  .hv-track.hv-active { opacity: 1; }
  .hv-knob {
    position: absolute;
    left: 50%;
    width: 6px;
    height: 34px;
    border-radius: 999px;
    background: #E9C503;
    transform: translate(-50%, 0);
    transition: top 220ms cubic-bezier(0.16, 1, 0.3, 1);
  }
  .hv-shutter {
    position: fixed;
    inset: 0;
    background: #FFF6D6;
    opacity: 0;
    pointer-events: none;
  }
  .hv-shutter.hv-on { animation: hv-shutter-flash 220ms ease-out 1; }
  @keyframes hv-shutter-flash { 0% { opacity: 0; } 18% { opacity: 0.55; } 100% { opacity: 0; } }
  @media (prefers-reduced-motion: reduce) {
    .hv-frame, .hv-particles { transition-duration: 100ms; }
    .hv-particle { animation: none !important; opacity: var(--hv-rest-opacity, 0.24); }
    .hv-cursor, .hv-cursor.hv-idle { transition-duration: 150ms, 100ms; }
    .hv-cursor.hv-entering svg { animation: none; }
    .hv-bracket, .hv-track, .hv-caret { transition-duration: 100ms; }
    .hv-caret.hv-active { animation: none; opacity: 0.9; }
    .hv-shutter.hv-on { animation: none; opacity: 0.25; }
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
    <span class="hv-bubble"></span>
  </div>
  <div class="hv-bracket"></div>
  <div class="hv-track"><div class="hv-knob"></div></div>
  <div class="hv-caret"></div>
  <div class="hv-shutter"></div>
`;

export function visualOverlayFactory() {
  const HOST_ID = 'hermes-visual-overlay';
  const OVERLAY_VERSION = '16';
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

  let currentPoint = null;
  let cursorRaf = 0;
  let readyResolve = null;
  let readyPromise = Promise.resolve();
  let bubbleTimer = null;
  let transientTimer = null;

  const armReady = () => {
    if (readyResolve) readyResolve(false);
    readyPromise = new Promise((resolve) => { readyResolve = resolve; });
    return readyPromise;
  };

  const resolveReady = () => {
    if (readyResolve) {
      const resolve = readyResolve;
      readyResolve = null;
      resolve(true);
    }
  };

  const placeBubble = (cursor, point) => {
    cursor.setAttribute('hv-below', point.y < 96 ? 'true' : 'false');
    const bubble = cursor.querySelector('.hv-bubble');
    if (!bubble) return;
    const vw = window.innerWidth || 0;
    const margin = 24;
    const nearLeft = point.x < 140;
    const nearRight = point.x > vw - 140;
    const dy = point.y < 96 ? '-4px' : '4px';
    if (nearLeft && !nearRight) {
      bubble.style.left = `${margin}px`;
      bubble.style.right = 'auto';
      bubble.style.transform = `translate(0, ${dy})`;
    } else if (nearRight && !nearLeft) {
      bubble.style.left = 'auto';
      bubble.style.right = `${margin}px`;
      bubble.style.transform = `translate(0, ${dy})`;
    } else {
      bubble.style.left = '50%';
      bubble.style.right = 'auto';
      bubble.style.transform = `translate(-50%, ${dy})`;
    }
  };

  const labelFor = (action, params = {}) => {
    const direction = String(params.direction ?? '');
    const amount = Math.round(Number(params.amount) || 0);
    switch (action) {
      case 'click':
        return Number(params.count) > 1 ? 'Double clic' : 'Clic';
      case 'hover':
        return 'Survol';
      case 'drag':
        return 'Glisser';
      case 'type':
      case 'fill': {
        const length = String(params.text ?? '').length || Number(params.textLength) || 0;
        return length > 0 ? `Saisie (${length} car.)` : 'Effacer';
      }
      case 'select':
        return 'Sélection';
      case 'check':
        return (params.checked ?? params.desired) === false ? 'Décocher' : 'Cocher';
      case 'scroll':
        return direction === 'up' ? `Défilement ↑ ${amount}` : `Défilement ↓ ${amount}`;
      case 'scroll_to':
        return 'Défilement vers l’élément';
      case 'press': {
        const key = String(params.key ?? '').trim().toLowerCase();
        const keyLabels = {
          enter: 'Entrée',
          escape: 'Échap',
          esc: 'Échap',
          tab: 'Tabulation',
          backspace: 'Retour arrière',
          delete: 'Suppr',
          arrowup: 'Flèche haut',
          arrowdown: 'Flèche bas',
          arrowleft: 'Flèche gauche',
          arrowright: 'Flèche droite',
          home: 'Début',
          end: 'Fin',
          pageup: 'Page précédente',
          pagedown: 'Page suivante',
          space: 'Espace',
        };
        const label = keyLabels[key] ?? (/^f(?:[1-9]|1[0-2])$/.test(key) ? key.toUpperCase() : null);
        return label ? `Touche : ${label}` : 'Touche clavier masquée';
      }
      case 'upload':
        return 'Envoi de fichier';
      case 'screenshot':
        return 'Capture d’écran';
      default:
        return action ? `${action[0].toUpperCase()}${action.slice(1)}` : '';
    }
  };

  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

  const moveCursorTo = (cursor, to, duration = 320) => {
    window.cancelAnimationFrame(cursorRaf);
    const from = currentPoint ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.hypot(dx, dy) || 1;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      currentPoint = to;
      setCursorPoint(cursor, to);
      resolveReady();
      return Promise.resolve(true);
    }
    const dur = Math.max(220, Math.min(720, duration + dist * 0.35));
    const offset = Math.min(80, dist * 0.16) * (dx >= 0 ? 1 : -1);
    const cx = (from.x + to.x) / 2 - (dy / dist) * offset;
    const cy = (from.y + to.y) / 2 + (dx / dist) * offset;
    armReady();
    cursor.classList.add('hv-instant');
    const start = window.performance.now();
    return new Promise((resolve) => {
      const step = (now) => {
        const t = Math.min(1, (now - start) / dur);
        const e = easeInOutCubic(t);
        const x = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * cx + e * e * to.x;
        const y = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * cy + e * e * to.y;
        currentPoint = { x, y };
        setCursorPoint(cursor, currentPoint);
        if (t < 1) {
          cursorRaf = window.requestAnimationFrame(step);
        } else {
          window.cancelAnimationFrame(cursorRaf);
          cursor.classList.remove('hv-instant');
          resolveReady();
          resolve(true);
        }
      };
      cursorRaf = window.requestAnimationFrame(step);
    });
  };

  const show = (params = {}) => {
    try {
      const frame = query('.hv-frame');
      if (!frame) return false;
      frame.classList.add('hv-active');
      const action = String(params.action ?? '');
      const target = query('.hv-target');
      const cursor = query('.hv-cursor');
      const bubble = query('.hv-bubble');
      const bracket = query('.hv-bracket');
      const track = query('.hv-track');
      const caret = query('.hv-caret');
      const shutter = query('.hv-shutter');
      if (!target || !cursor || !bubble) {
        console.log('GUARD', { target: Boolean(target), cursor: Boolean(cursor), bubble: Boolean(bubble) });
        return false;
      }

      if (hideTimer !== null) window.clearTimeout(hideTimer);
      hideTimer = null;
      if (transientTimer !== null) window.clearTimeout(transientTimer);
      transientTimer = null;
      if (bubbleTimer !== null) window.clearTimeout(bubbleTimer);
      bubbleTimer = null;
      clearEntryAnimation(cursor);
      target.classList.remove('hv-active', 'hv-focus');
      bracket?.classList.remove('hv-active');
      track?.classList.remove('hv-active');
      caret?.classList.remove('hv-active');
      cursor.classList.remove('hv-click', 'hv-idle', 'hv-label');

      if (!action) {
        const parked = lastPoint ?? idlePoint();
        cursor.classList.add('hv-instant', 'hv-active', 'hv-idle');
        setCursorPoint(cursor, parked);
        currentPoint = parked;
        void cursor.getBoundingClientRect();
        cursor.classList.remove('hv-instant');
        if (!hasEntered) {
          hasEntered = true;
          if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
            cursor.classList.add('hv-entering');
            cursor.querySelector?.('svg')?.addEventListener?.('animationend', () => clearEntryAnimation(cursor), { once: true });
          }
        }
        resolveReady();
        return true;
      }

      const from = asRect(params.from);
      const to = asRect(params.to);
      const rect = asRect(params.rect) ?? asRect(params.target);
      const isDrag = action === 'drag';
      const isTyping = action === 'type' || action === 'fill';
      const isToggle = action === 'select' || action === 'check';
      const targetRect = isDrag ? (to ?? rect) : rect;

      if (targetRect && !isDrag) {
        target.style.left = `${targetRect.x}px`;
        target.style.top = `${targetRect.y}px`;
        target.style.width = `${targetRect.width}px`;
        target.style.height = `${targetRect.height}px`;
        target.classList.add('hv-active');
        if (isTyping || isToggle) target.classList.add('hv-focus');
      } else if (!isDrag) {
        target.classList.remove('hv-active', 'hv-focus');
      }

      let point;
      if (isDrag && from && targetRect) {
        point = centerOf(targetRect);
        currentPoint = centerOf(from);
        cursor.classList.add('hv-instant', 'hv-active');
        setCursorPoint(cursor, currentPoint);
        void cursor.getBoundingClientRect();
        cursor.classList.remove('hv-instant');
      } else if (action === 'scroll') {
        point = { x: Math.round(window.innerWidth * 0.8), y: Math.round(window.innerHeight * 0.72) };
      } else if (rect) {
        point = isTyping
          ? { x: rect.x + Math.max(10, rect.width - 18), y: rect.y + rect.height / 2 }
          : centerOf(rect);
      } else {
        point = {
          x: Number.isFinite(params.x) ? params.x : window.innerWidth / 2,
          y: Number.isFinite(params.y) ? params.y : window.innerHeight / 2,
        };
      }

      if (bracket && (isToggle || isDrag || action === 'scroll_to')) {
        const box = isDrag && from && to
          ? {
              x: Math.min(from.x, to.x) - 6,
              y: Math.min(from.y, to.y) - 6,
              width: Math.max(from.x + from.width, to.x + to.width) - Math.min(from.x, to.x) + 12,
              height: Math.max(from.y + from.height, to.y + to.height) - Math.min(from.y, to.y) + 12,
            }
          : targetRect
            ? { x: targetRect.x - 6, y: targetRect.y - 6, width: targetRect.width + 12, height: targetRect.height + 12 }
            : null;
        if (box) {
          bracket.style.left = `${box.x}px`;
          bracket.style.top = `${box.y}px`;
          bracket.style.width = `${box.width}px`;
          bracket.style.height = `${box.height}px`;
          bracket.classList.add('hv-active');
        }
      }

      if (caret && isTyping && rect) {
        caret.style.left = `${rect.x + rect.width - 14}px`;
        caret.style.top = `${rect.y + 8}px`;
        caret.style.height = `${Math.max(12, rect.height - 16)}px`;
        caret.classList.add('hv-active');
      }

      if (track && action === 'scroll') {
        track.classList.add('hv-active');
        const knob = query('.hv-knob');
        if (knob) knob.style.top = params.direction === 'up' ? '86px' : '0px';
      }

      if (shutter && action === 'screenshot') {
        shutter.classList.remove('hv-on');
        void shutter.getBoundingClientRect();
        shutter.classList.add('hv-on');
      }

      const label = labelFor(action, params);
      if (label) {
        bubble.textContent = label;
        cursor.classList.add('hv-label');
        placeBubble(cursor, point);
      }

      if (isDrag && from) {
        void moveCursorTo(cursor, point, 420);
      } else {
        void moveCursorTo(cursor, point, action === 'scroll' ? 380 : 320);
      }
      cursor.classList.add('hv-active');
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
      const hold = action === 'click' ? 1800
        : action === 'scroll' || action === 'type' || action === 'fill' ? 2600
          : action === 'check' || action === 'select' ? 2200
            : action === 'drag' ? 2400 : 1800;
      const lingering = action === 'click' || action === 'scroll' || action === 'type' || action === 'fill'
        || action === 'check' || action === 'select' || action === 'drag';
      if (lingering) {
        transientTimer = window.setTimeout(() => {
          query('.hv-bracket')?.classList.remove('hv-active');
          query('.hv-track')?.classList.remove('hv-active');
          query('.hv-caret')?.classList.remove('hv-active');
          query('.hv-cursor')?.classList.remove('hv-label');
          transientTimer = null;
        }, hold);
      } else {
        cursor.classList.remove('hv-label');
        query('.hv-bracket')?.classList.remove('hv-active');
        query('.hv-track')?.classList.remove('hv-active');
        query('.hv-caret')?.classList.remove('hv-active');
      }
      hideTimer = window.setTimeout(() => {
        target.classList.remove('hv-active', 'hv-focus');
        cursor.classList.remove('hv-click', 'hv-instant', 'hv-label');
        const parked = idlePoint(lastPoint);
        cursor.classList.add('hv-idle');
        void cursor.getBoundingClientRect();
        setCursorPoint(cursor, parked);
        currentPoint = parked;
        lastPoint = parked;
        hideTimer = null;
      }, hold);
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
      if (transientTimer !== null) window.clearTimeout(transientTimer);
      transientTimer = null;
      if (bubbleTimer !== null) window.clearTimeout(bubbleTimer);
      bubbleTimer = null;
      window.cancelAnimationFrame(cursorRaf);
      resolveReady();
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

  const flash = (kind = 'start') => {
    try {
      const shutter = query('.hv-shutter');
      const cursor = query('.hv-cursor');
      const bubble = query('.hv-bubble');
      if (!shutter || !cursor || !bubble) return false;
      shutter.classList.remove('hv-on');
      void shutter.getBoundingClientRect();
      shutter.classList.add('hv-on');
      bubble.textContent = kind === 'start' ? 'Capture d’écran' : 'Capture terminée';
      cursor.classList.add('hv-label');
      return true;
    } catch {
      return false;
    }
  };

  window.__hermesVisualOverlay = {
    show,
    end,
    flash,
    ready: () => readyPromise,
    hideForCapture,
    restoreAfterCapture,
    cleanup,
    isVisible: () => Boolean(host?.isConnected),
  };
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

export function visualReadyExpression() {
  return 'window.__hermesVisualOverlay ? window.__hermesVisualOverlay.ready() : false';
}

export function visualFlashExpression(kind = 'start') {
  return `window.__hermesVisualOverlay ? window.__hermesVisualOverlay.flash(${JSON.stringify(kind)}) : false`;
}

export function visualCleanupExpression() {
  return `window.__hermesVisualOverlay ? window.__hermesVisualOverlay.cleanup() : false`;
}
