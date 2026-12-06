const ui = Object.fromEntries([...document.querySelectorAll('[id]')].map((node) => [node.id, node]));
const reasons = {
  slot: 'Разметка рекламных слотов',
  'paid-link': 'Маркировка и рекламная ссылка',
  'ad-markup': 'Маркировка и рекламный контейнер',
  manual: 'Правила для сайта'
};

let tab;
let host;
let timer;

async function request(type, fields = {}) {
  const response = await chrome.runtime.sendMessage({ type, tabId: tab.id, host, ...fields });
  if (!response || response.error) throw new Error(response?.error || 'Нет ответа AdLens.');
  return response.data;
}

async function page(type) {
  try {
    return await chrome.tabs.sendMessage(tab.id, { type }, { frameId: 0 });
  } catch {
    return null;
  }
}

function showMessage(message, error = false) {
  ui.message.classList.toggle('error', error);
  ui.message.textContent = message;
  ui.message.hidden = !message;
}

async function showCounts() {
  const result = await page('page-status');
  const rows = [];
  for (const [reason, count] of Object.entries(result?.counts || {})) {
    if (!count) continue;
    const row = document.createElement('div');
    const label = document.createElement('dt');
    const value = document.createElement('dd');
    label.textContent = reasons[reason];
    value.textContent = count;
    row.append(label, value);
    rows.push(row);
  }
  ui.counts.replaceChildren(...rows);
  return Boolean(result);
}

function showRules(selectors) {
  ui.manual.hidden = !selectors.length;
  ui['rule-count'].textContent = selectors.length;
  ui.rules.replaceChildren(...selectors.map((selector) => {
    const row = document.createElement('li');
    const code = document.createElement('code');
    const remove = document.createElement('button');
    code.textContent = selector;
    remove.type = 'button';
    remove.textContent = 'Удалить';
    remove.addEventListener('click', () => perform(remove, async () => {
      showRules(await request('delete-selector', { selector }));
      await showCounts();
    }));
    row.append(code, remove);
    return row;
  }));
}

async function perform(control, task) {
  control.disabled = true;
  showMessage('');
  try {
    await task();
  } catch (error) {
    showMessage(error.message, true);
  } finally {
    control.disabled = false;
  }
}

async function initialize() {
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url && new URL(tab.url);
    if (!url || !['https:', 'http:'].includes(url.protocol)) {
      showMessage('Откройте веб-сайт, чтобы настроить блокировку.');
      return;
    }
    host = url.hostname;
    ui.host.textContent = host;

    const state = await request('site-state');
    const ready = await showCounts();
    ui['site-status'].textContent = state.paused ? 'Пауза' : 'Блокировка включена';
    ui['site-detail'].textContent = state.paused
      ? 'Исключение для этого сайта' : 'Счётчик запросов на значке';
    ui.pause.textContent = state.paused ? 'Включить' : 'Пауза';
    ui.detector.checked = state.detector;
    ui.detector.disabled = state.paused;
    ui.pick.disabled = state.paused || !ready;
    ui.panel.toggleAttribute('data-paused', state.paused);
    ui.panel.hidden = false;
    showRules(state.selectors);
    if (!state.paused && !ready) {
      showMessage('Перезагрузите страницу, чтобы включить фильтрацию блоков.');
    } else {
      showMessage('');
    }

    ui.pause.addEventListener('click', () => perform(ui.pause, async () => {
      await request('toggle-pause', { paused: !state.paused });
      window.close();
    }));
    ui.detector.addEventListener('change', () => perform(ui.detector, async () => {
      try {
        await request('set-detector', { enabled: ui.detector.checked });
        state.detector = ui.detector.checked;
      } catch (error) {
        ui.detector.checked = state.detector;
        throw error;
      }
      await showCounts();
    }));
    ui.pick.addEventListener('click', () => perform(ui.pick, async () => {
      if (!await page('pick-element')) throw new Error('Перезагрузите страницу и повторите выбор.');
      window.close();
    }));
    if (!state.paused) timer = setInterval(showCounts, 500);
  } catch (error) {
    showMessage(error.message, true);
  }
}

window.addEventListener('pagehide', () => clearInterval(timer));
void initialize();
