(() => {
  if (globalThis.adLensPanelInstalled) return;
  globalThis.adLensPanelInstalled = true;

  const panelId = 'adlens-page-panel';
  const layout = `
    :host {
      all: initial !important;
      position: fixed !important;
      display: block !important;
      direction: ltr !important;
      inset: 12px 12px auto auto !important;
      width: min(360px, calc(100vw - 24px)) !important;
      z-index: 2147483647 !important;
    }
    .popup-shell {
      max-height: calc(100dvh - 24px);
      overflow: auto;
      box-shadow: 0 12px 38px #0007;
    }
  `;
  let close;
  let fonts;

  const bytes = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

  function loadFont(data, unicodeRange) {
    const font = new FontFace('AdLens Golos Text', bytes(data), { weight: '400 900', unicodeRange });
    document.fonts.add(font);
    return font.load().catch(() => document.fonts.delete(font));
  }

  function toggle(assets) {
    if (close && document.getElementById(panelId)) {
      close();
      return;
    }
    close?.();
    document.querySelector('adlens-panel#' + panelId)?.remove();
    const previousFocus = document.activeElement;
    const host = document.createElement('adlens-panel');
    host.id = panelId;
    host.tabIndex = -1;
    host.setAttribute('role', 'region');
    host.setAttribute('aria-label', 'AdLens');
    const shadow = host.attachShadow({ mode: 'closed' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(assets.css + layout);
    shadow.adoptedStyleSheets = [sheet];

    const doc = new DOMParser().parseFromString(assets.html, 'text/html');
    const shell = doc.querySelector('.popup-shell');
    const canvas = doc.createElement('canvas');
    canvas.width = canvas.height = 36;
    canvas.setAttribute('aria-hidden', 'true');
    shell.querySelector('img').replaceWith(canvas);
    shadow.append(shell);
    document.documentElement.append(host);
    host.focus({ preventScroll: true });

    fonts ??= Promise.all([
      loadFont(assets.latin, 'U+0-024F, U+2000-206F'),
      loadFont(assets.cyrillic, 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116')
    ]);
    void createImageBitmap(new Blob([bytes(assets.icon)], { type: 'image/png' })).then((icon) => {
      canvas.getContext('2d').drawImage(icon, 0, 0, 36, 36);
      icon.close();
    }).catch(() => {});

    const listeners = new AbortController();
    const dispose = mountAdLensPanel(shadow, {
      host: location.hostname,
      async request(type, fields) {
        const response = await chrome.runtime.sendMessage({ type, ...fields });
        if (!response || response.error) throw new Error(response?.error || 'Нет ответа AdLens.');
        return response.data;
      },
      getCounts: () => ({ counts: adLensPage.status() }),
      pick: () => adLensPage.pick(),
      close: () => close?.()
    });
    close = () => {
      const hadFocus = document.activeElement === host;
      dispose();
      listeners.abort();
      host.remove();
      if (hadFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
      close = undefined;
    };
    document.addEventListener('pointerdown', (event) => {
      if (event.isTrusted && !event.composedPath().includes(host)) close?.();
    }, { capture: true, signal: listeners.signal });
    document.addEventListener('keydown', (event) => {
      if (!event.isTrusted || event.key !== 'Escape') return;
      event.stopPropagation();
      close?.();
    }, { capture: true, signal: listeners.signal });
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message.type !== 'toggle-page-panel' || sender.id !== chrome.runtime.id || sender.tab) return;
    try {
      toggle(message.assets);
      respond({ ok: true });
    } catch (error) {
      close?.();
      document.querySelector('adlens-panel#' + panelId)?.remove();
      respond({ error: error.message });
    }
  });
})();
