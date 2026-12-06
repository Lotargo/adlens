globalThis.mountAdLensPanel = (root, { host, request, getCounts, pick, close }) => {
  const ui = Object.fromEntries([...root.querySelectorAll('[id]')].map((node) => [node.id, node]));
  const reasons = {
    slot: 'Разметка рекламных слотов',
    'paid-link': 'Маркировка и рекламная ссылка',
    'ad-markup': 'Маркировка и рекламный контейнер',
    manual: 'Правила для сайта'
  };

  let timer;
  let disposed = false;

  function showMessage(message, error = false) {
    ui.message.classList.toggle('error', error);
    ui.message.textContent = message;
    ui.message.hidden = !message;
  }

  async function showCounts() {
    const result = await getCounts();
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
      remove.addEventListener('click', (event) => perform(event, remove, async () => {
        showRules(await request('delete-selector', { selector }));
        await showCounts();
      }));
      row.append(code, remove);
      return row;
    }));
  }

  async function perform(event, control, task) {
    if (!event.isTrusted) return;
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
      ui.host.textContent = host;

      const state = await request('site-state');
      await showCounts();
      if (disposed) return;
      ui['site-status'].textContent = state.paused ? 'Пауза' : 'Блокировка включена';
      ui['site-detail'].textContent = state.paused
        ? 'Исключение для этого сайта' : 'Счётчик запросов на значке';
      ui.pause.textContent = state.paused ? 'Включить' : 'Пауза';
      ui.detector.checked = state.detector;
      ui.detector.disabled = state.paused;
      ui.pick.disabled = state.paused;
      ui.panel.toggleAttribute('data-paused', state.paused);
      ui.panel.hidden = false;
      showRules(state.selectors);
      showMessage('');

      ui.pause.addEventListener('click', (event) => perform(event, ui.pause, async () => {
        await request('toggle-pause', { paused: !state.paused });
        close();
      }));
      ui.detector.addEventListener('change', (event) => perform(event, ui.detector, async () => {
        try {
          await request('set-detector', { enabled: ui.detector.checked });
          state.detector = ui.detector.checked;
        } catch (error) {
          ui.detector.checked = state.detector;
          throw error;
        }
        await showCounts();
      }));
      ui.pick.addEventListener('click', (event) => perform(event, ui.pick, async () => {
        await pick();
        close();
      }));
      if (!state.paused) timer = setInterval(() => void showCounts(), 500);
    } catch (error) {
      showMessage(error.message, true);
    }
  }

  void initialize();
  return () => {
    disposed = true;
    clearInterval(timer);
  };
};
