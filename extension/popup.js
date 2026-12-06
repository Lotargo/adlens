import './panel.js';

async function initialize() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url && new URL(tab.url);
  if (!url || !['https:', 'http:'].includes(url.protocol)) {
    document.querySelector('#message').textContent = 'Откройте веб-сайт, чтобы настроить блокировку.';
    return;
  }

  const host = url.hostname;
  const send = (type, target = { frameId: 0 }) =>
    chrome.tabs.sendMessage(tab.id, { type, host }, target).catch(() => null);
  const dispose = mountAdLensPanel(document, {
    host,
    async request(type, fields) {
      const response = await chrome.runtime.sendMessage({ type, tabId: tab.id, host, ...fields });
      if (!response || response.error) throw new Error(response?.error || 'Нет ответа AdLens.');
      return response.data;
    },
    getCounts: () => send('page-status'),
    async pick() {
      if (await send('pick-element')) return;
      try {
        const [frame] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['detector.js', 'content.js'],
          injectImmediately: true
        });
        if (await send('pick-element', { documentId: frame.documentId })) return;
      } catch {
        // Chrome may forbid scripting on some pages.
      }
      throw new Error('Не удалось запустить выбор блока на этой странице.');
    },
    close: () => window.close()
  });
  window.addEventListener('pagehide', dispose, { once: true });
}

void initialize().catch((error) => {
  const message = document.querySelector('#message');
  message.classList.add('error');
  message.textContent = error.message;
});
