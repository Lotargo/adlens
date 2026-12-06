const dnr = chrome.declarativeNetRequest;
const pausedPriority = 2000000000;
let operations = Promise.resolve();
let cosmetics;
let panelAssets;

function serialize(task) {
  const result = operations.then(task);
  operations = result.catch(() => {});
  return result;
}

function hostname(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.hostname;
  } catch {
    // Chrome also has tabs that do not represent web documents.
  }
  return null;
}

function loadPanelAssets() {
  const load = (file) => fetch(chrome.runtime.getURL(file));
  const text = async (file) => (await load(file)).text();
  const base64 = async (file) => btoa(String.fromCharCode(...new Uint8Array(await (await load(file)).arrayBuffer())));
  panelAssets ??= Promise.all([
    text('popup.html'),
    text('popup.css'),
    base64('fonts/golos-text-latin.woff2'),
    base64('fonts/golos-text-cyrillic.woff2'),
    base64('icon-48.png')
  ]).then(([html, css, latin, cyrillic, icon]) => ({
    html: html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>')).replace(' src="icon-48.png"', ''),
    css, latin, cyrillic, icon
  })).catch((error) => {
    panelAssets = undefined;
    throw error;
  });
  return panelAssets;
}

async function openFallback(tab) {
  const current = await chrome.tabs.get(tab.id);
  if (!current.active || !hostname(current.url)) return;
  await chrome.action.setPopup({ tabId: tab.id, popup: 'popup.html' });
  try {
    await chrome.action.openPopup({ windowId: current.windowId });
  } finally {
    await chrome.action.setPopup({ tabId: tab.id, popup: '' }).catch(() => {});
  }
}

async function togglePanel(clickedTab) {
  const tab = await chrome.tabs.get(clickedTab.id);
  if (!tab.active) return;
  if (!hostname(tab.url)) {
    await chrome.action.setTitle({ tabId: tab.id, title: 'AdLens. Откройте веб-сайт, чтобы настроить блокировку.' });
    return;
  }
  await chrome.action.setTitle({ tabId: tab.id, title: 'AdLens' });

  try {
    const message = { type: 'toggle-page-panel', assets: await loadPanelAssets() };
    const send = () => chrome.tabs.sendMessage(tab.id, message, { frameId: 0 }).catch(() => null);
    let response = await send();
    if (!response) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['detector.js', 'content.js', 'panel.js', 'page-panel.js'],
        injectImmediately: true
      });
      response = await send();
    }
    if (response?.ok) return;
    throw new Error(response?.error || 'Панель не ответила.');
  } catch (error) {
    console.warn('AdLens: панель на странице', error);
    await openFallback(tab);
  }
}

chrome.action.onClicked.addListener((tab) => {
  void serialize(() => togglePanel(tab)).catch((error) => console.warn('AdLens: панель', error));
});

function pausePattern(host) {
  return '^https?://' + host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?::[0-9]+)?/';
}

async function pauseRule(host) {
  const rules = await dnr.getDynamicRules();
  return rules.find((rule) => rule.priority === pausedPriority
    && rule.condition.regexFilter === pausePattern(host));
}

async function setPaused(host, paused) {
  const rules = await dnr.getDynamicRules();
  const pattern = pausePattern(host);
  const existing = rules.find((rule) => rule.priority === pausedPriority
    && rule.condition.regexFilter === pattern);
  if (Boolean(existing) === paused) return;
  if (existing) {
    await dnr.updateDynamicRules({ removeRuleIds: [existing.id] });
    return;
  }

  const used = new Set(rules.map(({ id }) => id));
  let id = 1;
  while (used.has(id)) id++;
  await dnr.updateDynamicRules({
    addRules: [{
      id,
      priority: pausedPriority,
      action: { type: 'allowAllRequests' },
      condition: { regexFilter: pattern, resourceTypes: ['main_frame'] }
    }]
  });
}

function manualKey(host) { return 'manual:' + host; }
function detectorKey(host) { return 'detector:' + host; }

async function state(host) {
  const [paused, items] = await Promise.all([
    pauseRule(host),
    chrome.storage.local.get([manualKey(host), detectorKey(host)])
  ]);
  return {
    paused: Boolean(paused),
    detector: items[detectorKey(host)] !== false,
    selectors: items[manualKey(host)] || []
  };
}

function cosmeticIndex() {
  cosmetics ??= fetch(chrome.runtime.getURL('rules/cosmetic.json')).then((response) => {
    if (!response.ok) throw new Error('Не удалось прочитать косметические фильтры.');
    return response.json();
  }).catch((error) => {
    cosmetics = undefined;
    throw error;
  });
  return cosmetics;
}

function styleTarget(sender) {
  return sender.documentId
    ? { tabId: sender.tab.id, documentIds: [sender.documentId] }
    : { tabId: sender.tab.id, frameIds: [sender.frameId] };
}

async function insertCosmetics(host, sender) {
  const entries = await cosmeticIndex();
  const selected = new Set();
  const exceptions = new Set();
  const parts = host.replace(/\.$/, '').split('.');
  const domains = new Set(parts.map((_, offset) => parts.slice(offset).join('.')));

  function collect(items) {
    for (const [exception, selector, exclude] of items) {
      if (!exclude.some((domain) => domains.has(domain))) {
        (exception ? exceptions : selected).add(selector);
      }
    }
  }

  collect(entries.generic);
  for (const domain of domains) {
    if (Object.hasOwn(entries.domains, domain)) collect(entries.domains[domain]);
  }
  for (const selector of exceptions) selected.delete(selector);

  // The attribute lets the page turn cosmetic filtering on after startup.
  const gate = ':where(html[data-adlens-active]) ';
  const css = [...selected].map((selector) => gate + ':is(' + selector
    + '){display:none!important}').join('\n');

  if (css) {
    await chrome.scripting.insertCSS({ css, target: styleTarget(sender), origin: 'USER' });
  }
}

async function publishSettings(host, config) {
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(tabs.filter((tab) => hostname(tab.url) === host).map((tab) =>
    chrome.tabs.sendMessage(tab.id, { type: 'refresh-settings', config },
      Object.hasOwn(config, 'detector') ? undefined : { frameId: 0 })));
}

async function startPicker(tabId, host) {
  if (await pauseRule(host)) throw new Error('Включите блокировку на этом сайте, чтобы выбрать блок.');
  const pick = (target) => chrome.tabs.sendMessage(tabId, { type: 'pick-element', host }, target)
    .catch(() => false);
  if (await pick({ frameId: 0 })) return;

  try {
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId },
      files: ['detector.js', 'content.js'],
      injectImmediately: true
    });
    if (await pick({ documentId: frame.documentId })) return;
  } catch {
    // Chrome can forbid scripting on some pages or close the tab during setup.
  }
  throw new Error('Не удалось запустить выбор блока на этой странице.');
}

async function changeManual(host, selector, remove) {
  if (typeof selector !== 'string' || selector.length < 1 || selector.length > 1200) {
    throw new Error('Не удалось сохранить правило для элемента.');
  }

  const key = manualKey(host);
  const saved = (await chrome.storage.local.get(key))[key] || [];
  const updated = remove ? saved.filter((rule) => rule !== selector)
    : [...new Set([...saved, selector])];
  if (updated.length > 128) throw new Error('Удалите одно из существующих правил этого сайта.');
  await chrome.storage.local.set({ [key]: updated });
  await publishSettings(host, { selectors: updated });
  return updated;
}

function initialize() {
  void dnr.setExtensionActionOptions({ displayActionCountAsBadgeText: true });
  void chrome.action.setBadgeBackgroundColor({ color: '#854638' });
  void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

chrome.runtime.onInstalled.addListener(initialize);
chrome.runtime.onStartup.addListener(initialize);

async function onRequest(message, sender) {
  if (sender.tab && message.type === 'initialize-page') {
    const host = hostname(sender.url);
    const embedded = sender.frameId !== 0;
    const site = embedded ? hostname(sender.tab.url) : host;
    if (!host || !site) throw new Error('Страница недоступна.');

    const config = await state(site);
    if (!config.paused) {
      try {
        const styles = chrome.scripting.insertCSS({
          files: ['content.css'], target: styleTarget(sender), origin: 'USER'
        });
        if (embedded) await styles;
        else await Promise.all([styles, insertCosmetics(host, sender)]);
      } catch (error) {
        console.warn('AdLens: косметические фильтры', error);
      }
    }
    return embedded ? { ...config, selectors: [] } : config;
  }

  if (sender.tab && sender.frameId === 0 && message.type === 'save-selector') {
    const host = hostname(sender.url);
    if (!host) throw new Error('Страница недоступна.');
    return serialize(() => changeManual(host, message.selector, false));
  }

  const pageHost = sender.tab && sender.frameId === 0 && hostname(sender.url);
  if (!pageHost && sender.url !== chrome.runtime.getURL('popup.html')) {
    throw new Error('Команда недоступна в этой вкладке.');
  }

  const tab = await chrome.tabs.get(pageHost ? sender.tab.id : message.tabId);
  const host = hostname(tab.url);
  if (!host || host !== (pageHost || message.host)) throw new Error('Адрес вкладки изменился.');
  if (message.type === 'site-state') return state(host);
  // An open popup from v0.1.2 can still send this command after an update.
  if (!pageHost && message.type === 'start-picker') return startPicker(tab.id, host);

  return serialize(async () => {
    if (message.type === 'toggle-pause') {
      await setPaused(host, message.paused === true);
      await chrome.tabs.reload(tab.id);
    } else if (message.type === 'set-detector') {
      const detector = message.enabled === true;
      await chrome.storage.local.set({ [detectorKey(host)]: detector });
      await publishSettings(host, { detector });
    } else if (message.type === 'delete-selector') {
      return changeManual(host, message.selector, true);
    } else {
      throw new Error('Неизвестная команда.');
    }
    return null;
  });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  onRequest(message, sender).then(
    (data) => respond({ data }),
    (error) => respond({ error: error.message })
  );
  return true;
});
