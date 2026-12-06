(() => {
  if (globalThis.adLensContentInstalled) return;
  globalThis.adLensContentInstalled = true;

  const embedded = window.top !== window;
  const playerParts = 'video, audio, canvas, iframe, button, input, select, textarea, '
    + '[role="button"], [role="slider"], [role="menu"], [contenteditable]:not([contenteditable="false"])';
  const hidden = new Map();
  const roots = new Set();
  const pending = new Set();
  let walker = null;
  let scheduled = false;
  let config = null;
  let pendingSettings = {};
  let manualSelector = '';
  let picking = false;
  let pointed = null;
  let target = null;

  async function send(message) {
    const response = await chrome.runtime.sendMessage(message);
    if (!response || response.error) throw new Error(response?.error || 'Нет ответа AdLens.');
    return response.data;
  }

  function applyConfig(next) {
    config = next;
    manualSelector = config.selectors.join(',');
    if (!document.documentElement) return;
    document.documentElement.toggleAttribute('data-adlens-active', !config.paused);
    if (config.paused) stopPicker();
    for (const element of hidden.keys()) element.removeAttribute('data-adlens-hidden');
    hidden.clear();
    pending.clear();
    roots.clear();
    walker = null;
    if (!config.paused && (config.detector || manualSelector)) {
      roots.add(document.documentElement);
      schedule();
    }
  }

  function evaluate(element) {
    if (!element.isConnected || element.namespaceURI !== 'http://www.w3.org/1999/xhtml') return;
    const manual = Boolean(manualSelector && element.matches(manualSelector));
    const reason = manual ? 'manual' : config.detector ? AdLensDetector.inspect(element) : null;
    const canHide = reason && (!embedded || !(element.closest(playerParts) || element.querySelector(playerParts)));
    if (canHide) {
      hidden.set(element, reason);
      element.setAttribute('data-adlens-hidden', '');
    } else if (hidden.delete(element)) {
      element.removeAttribute('data-adlens-hidden');
    }
  }

  function schedule() {
    if (scheduled || config?.paused) return;
    scheduled = true;
    requestIdleCallback(runSlice, { timeout: 200 });
  }

  function runSlice(deadline) {
    scheduled = false;
    if (!config || config.paused) return;

    const start = performance.now();
    let steps = 0;
    while (steps++ < 160 && performance.now() - start < 5
      && (steps === 1 || deadline.didTimeout || deadline.timeRemaining() > 1)) {
      if (pending.size) {
        const element = pending.values().next().value;
        pending.delete(element);
        evaluate(element);
        continue;
      }

      if (!walker) {
        if (!roots.size) break;
        const root = roots.values().next().value;
        roots.delete(root);
        if (!root.isConnected) continue;
        evaluate(root);
        walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      }

      const element = walker.nextNode();
      if (element) evaluate(element);
      else walker = null;
    }

    if (pending.size || roots.size || walker) schedule();
  }

  function recordChanges(changes) {
    if (!config || config.paused || (!config.detector && !manualSelector)) return;
    let removed = false;

    for (const change of changes) {
      const element = change.target.nodeType === Node.ELEMENT_NODE
        ? change.target : change.target.parentElement;
      if (!element) continue;

      if (change.type === 'attributes' && (manualSelector || change.attributeName === 'role')) {
        roots.add(element);
      }
      pending.add(element);
      if (embedded) {
        // A player can mount controls inside a previously empty slot.
        for (let ancestor = element.closest('[data-adlens-hidden]'); ancestor;
          ancestor = ancestor.parentElement?.closest('[data-adlens-hidden]')) {
          pending.add(ancestor);
        }
      }
      if (config.detector) {
        let card = AdLensDetector.findCard(element);
        // A disclosure can sit inside a nested card or in a surrounding list entry.
        for (let depth = 0; card && depth < 4; depth++) {
          pending.add(card);
          card = card.parentElement && AdLensDetector.findCard(card.parentElement);
        }
      }

      for (const node of change.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE) roots.add(node);
      }
      if (manualSelector && change.type === 'childList') roots.add(element);
      if (change.removedNodes.length) {
        removed = true;
      }
    }

    if (removed) {
      for (const element of hidden.keys()) {
        if (!element.isConnected) {
          hidden.delete(element);
          element.removeAttribute('data-adlens-hidden');
        }
      }
    }
    if (roots.size + pending.size > 1200) {
      roots.clear();
      pending.clear();
      walker = null;
      roots.add(document.documentElement);
    }
    schedule();
  }

  function unique(selector, element) {
    const matches = document.querySelectorAll(selector);
    return matches.length === 1 && matches[0] === element;
  }

  function anchor(element) {
    const tag = CSS.escape(element.localName);
    if (element.id && /^[a-z][\w-]{1,90}$/i.test(element.id)) {
      const selector = '#' + CSS.escape(element.id);
      if (unique(selector, element)) return selector;
    }

    for (const name of ['data-testid', 'data-ad-slot', 'data-slot']) {
      const value = element.getAttribute(name);
      if (!value || value.length > 72) continue;
      const selector = tag + '[' + name + '="' + CSS.escape(value) + '"]';
      if (unique(selector, element)) return selector;
    }

    for (const name of element.classList) {
      if (!/^[a-z][a-z_-]{3,48}$/i.test(name)) continue;
      const selector = tag + '.' + CSS.escape(name);
      if (unique(selector, element)) return selector;
    }
    return '';
  }

  function selectorFor(element) {
    const path = [];
    for (let current = element; current && current !== document.body; current = current.parentElement) {
      const named = anchor(current);
      if (named) return [named, ...path].join(' > ');

      let index = 1;
      for (let sibling = current.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
        if (sibling.localName === current.localName) index++;
      }
      path.unshift(CSS.escape(current.localName) + ':nth-of-type(' + index + ')');
    }
    return path.length ? ['body', ...path].join(' > ') : '';
  }

  function setTarget(element) {
    target?.removeAttribute('data-adlens-target');
    target = element?.closest('svg')?.parentElement || element;
    if (!target || target.matches('html, body, main') || !document.body?.contains(target)) {
      target = null;
      return;
    }
    target.setAttribute('data-adlens-target', '');
  }

  function showPickerNote(text) {
    document.documentElement.setAttribute('data-adlens-picker-note', text);
  }

  function beginPicker() {
    if (embedded || !config || config.paused || !document.body) return false;
    picking = true;
    document.documentElement.setAttribute('data-adlens-picking', '');
    showPickerNote('Клик — скрыть · ↑ — выбрать контейнер · Esc — отменить');
    return true;
  }

  function stopPicker() {
    picking = false;
    pointed = null;
    setTarget(null);
    document.documentElement?.removeAttribute('data-adlens-picking');
    document.documentElement?.removeAttribute('data-adlens-picker-note');
  }

  function swallow(event) {
    if (!picking || !event.isTrusted) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
  }

  window.addEventListener('pointerover', (event) => {
    if (!picking || !event.isTrusted) return;
    pointed = event.target;
    setTarget(pointed);
  }, true);
  window.addEventListener('pointerdown', swallow, true);
  window.addEventListener('pointerup', swallow, true);
  window.addEventListener('keydown', (event) => {
    if (!picking || !event.isTrusted) return;
    if (event.key === 'Escape' && swallow(event)) stopPicker();
    if (event.key === 'ArrowUp' && swallow(event) && target?.parentElement) {
      if (!target.parentElement.matches('main, body, html')) setTarget(target.parentElement);
    }
    if (event.key === 'ArrowDown' && swallow(event) && pointed) setTarget(pointed);
  }, true);
  window.addEventListener('click', async (event) => {
    if (!swallow(event)) return;
    const element = target;
    if (!element) return;
    try {
      const selector = selectorFor(element);
      if (!selector || !unique(selector, element)) throw new Error('Выберите другой элемент.');
      await send({ type: 'save-selector', selector });
      stopPicker();
    } catch (error) {
      showPickerNote(error.message);
    }
  }, true);

  function status() {
    const counts = { slot: 0, 'paid-link': 0, 'ad-markup': 0, manual: 0 };
    for (const [element, reason] of hidden) {
      if (element.isConnected) counts[reason]++;
    }
    return counts;
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (!embedded && message.type === 'page-status') respond(config ? { counts: status() } : null);
    if (!embedded && message.type === 'pick-element' && message.host === location.hostname) {
      void initialized.then(() => respond(beginPicker()));
      return true;
    }
    if (message.type === 'refresh-settings') {
      if (embedded && !Object.hasOwn(message.config, 'detector')) return;
      const update = embedded ? { detector: message.config.detector } : message.config;
      if (config) applyConfig({ ...config, ...update });
      else pendingSettings = { ...pendingSettings, ...update };
      respond(true);
    }
  });

  async function initialize() {
    try {
      const state = await send({ type: 'initialize-page' });
      if (!document.documentElement) {
        await new Promise((resolve) => {
          const waitForRoot = new MutationObserver(() => {
            if (!document.documentElement) return;
            waitForRoot.disconnect();
            resolve();
          });
          waitForRoot.observe(document, { childList: true });
        });
      }
      applyConfig({ ...state, ...pendingSettings });
      new MutationObserver(recordChanges).observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['class', 'id', 'href', 'rel', 'role', 'aria-label', 'data-testid',
          'data-slot', 'data-ad-slot', 'data-google-query-id', 'contenteditable']
      });
    } catch (error) {
      console.warn('AdLens: запуск детектора', error);
    }
  }

  const initialized = initialize();
  if (!embedded) {
    globalThis.adLensPage = {
      status,
      async pick() {
        await initialized;
        if (!beginPicker()) throw new Error('Не удалось запустить выбор блока на этой странице.');
      }
    };
  }
})();
