import assert from 'node:assert/strict';
import { once } from 'node:events';
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extension = fileURLToPath(new URL('../extension/', import.meta.url));
const cssData = JSON.parse(await readFile(join(extension, 'rules/cosmetic.json'), 'utf8'));
const staticClass = cssData.generic.find(([except, selector, exclude]) =>
  !except && !exclude.length && /^\.[a-z][a-z-]{14,35}$/.test(selector))[1].slice(1);
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAen63NgAAAAASUVORK5CYII=', 'base64');

function fixture(port) {
  return [
    '<!doctype html><meta charset="utf-8"><title>AdLens test</title><main>',
    '<article id="native"><small>Реклама</small><a rel="sponsored" href="/offer">Купить</a></article>',
    '<article id="ordinary"><small>Реклама</small><a href="/news">Новости об индустрии рекламы</a></article>',
    '<article id="article-with-form"><small>Реклама</small><a rel="sponsored" href="/offer">Переход</a>',
    '<form><input type="search" aria-label="Поиск"></form></article>',
    '<div id="slot" data-ad-slot="alpha" style="display:block!important">Рекламный слот</div>',
    '<div id="cosmetic" class="' + staticClass + '" style="display:block!important">Блок из списка</div>',
    '<div id="manual-target">Блок без маркировки</div>',
    '<div id="feed"></div>',
    '<img id="blocked" alt="" src="http://popads.net:' + port + '/ad.png">',
    '<img id="blocked-ru" alt="" src="http://adfox.ru:' + port + '/ad-ru.png">',
    '<img id="control" alt="" src="/allow.png">',
    '<iframe id="kodik" src="http://kodikplayer.com:' + port + '/embed/widget"></iframe>',
    '<iframe id="aniboom" src="http://aniboom.one:' + port + '/embed/widget"></iframe>',
    '<iframe id="other-frame" src="http://child.publisher.test:' + port + '/embed/widget"></iframe>',
    '</main>'
  ].join('');
}

function videoFixture() {
  return [
    '<!doctype html><meta charset="utf-8"><title>Embedded player test</title>',
    '<div id="frame-ad" data-ad-slot="banner">Ad banner</div>',
    '<div id="manual-target">Ordinary widget</div>',
    '<div id="late-shell" data-ad-slot="placeholder"><span id="late-content">Empty slot</span></div>',
    '<div id="player-shell" data-ad-slot="player" class="' + staticClass + '">',
    '<video id="video" controls></video><button id="play"><span id="play-label" data-ad-slot="control">Play</span></button>',
    '</div>'
  ].join('');
}

async function visible(page, selector) {
  await page.locator(selector).waitFor({ state: 'visible', timeout: 5000 });
}

async function hidden(page, selector) {
  await page.locator(selector).waitFor({ state: 'hidden', timeout: 5000 });
}

test('Chromium filters pages and player frames, and supports picking, undo and site pause', { timeout: 60000 }, async () => {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    if (request.url.endsWith('.png')) {
      response.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      response.end(pixel);
      return;
    }
    response.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; img-src http:; frame-src http:; style-src 'none'"
    });
    response.end(request.url === '/embed/widget' ? videoFixture() : fixture(server.address().port));
  });
  const temp = await mkdtemp(join(tmpdir(), 'adlens-browser-'));
  let context;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const installed = join(temp, 'extension');
    await cp(extension, installed, {
      recursive: true,
      filter: (path) => basename(path) !== '_metadata'
    });
    const manifestPath = join(installed, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    // Simulate a tab that was already open when AdLens was enabled.
    manifest.content_scripts[0].exclude_matches.push('*://picker.test/*');
    await writeFile(manifestPath, JSON.stringify(manifest));
    await appendFile(join(installed, 'worker.js'), '\nglobalThis.togglePanelForTest = togglePanel;\n');
    context = await chromium.launchPersistentContext(join(temp, 'profile'), {
      channel: 'chromium',
      headless: true,
      args: [
        '--disable-extensions-except=' + installed,
        '--load-extension=' + installed,
        '--no-proxy-server',
        '--host-resolver-rules=MAP publisher.test 127.0.0.1, MAP child.publisher.test 127.0.0.1, MAP picker.test 127.0.0.1, MAP kodikplayer.com 127.0.0.1, MAP aniboom.one 127.0.0.1, MAP popads.net 127.0.0.1, MAP adfox.ru 127.0.0.1, MAP * ~NOTFOUND'
      ]
    });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const extensionUrl = worker.url().slice(0, worker.url().lastIndexOf('/'));
    const target = context.pages()[0] || await context.newPage();
    await target.goto('http://publisher.test:' + port + '/');
    assert.ok(requests.includes('/allow.png'), 'unfiltered image request reached the server');
    assert.ok(!requests.includes('/ad.png'), 'DNR dropped the advertising request');
    assert.ok(!requests.includes('/ad-ru.png'), 'the Russian filter dropped its advertising request');

    await hidden(target, '#native');
    await hidden(target, '#slot');
    await hidden(target, '#cosmetic');
    await visible(target, '#ordinary');
    await visible(target, '#article-with-form');
    await visible(target, '#manual-target');

    const players = [target.frameLocator('#kodik'), target.frameLocator('#aniboom')];
    for (const player of players) {
      await player.locator('#frame-ad').waitFor({ state: 'attached' });
      await hidden(player, '#frame-ad');
      await visible(player, '#video');
      await visible(player, '#play-label');
      await hidden(player, '#late-shell');
      await player.locator('#late-content').evaluate((element) => {
        element.replaceChildren(document.createElement('video'));
      });
      await visible(player, '#late-shell');
    }
    await visible(target.frameLocator('#other-frame'), '#frame-ad');

    // A feed can add a paid card and later recycle that node for an ordinary article.
    await target.locator('#feed').evaluate((feed) => {
      feed.innerHTML = '<article id="recycled"><span>Sponsored</span><a href="/out?utm_medium=cpc">Offer</a></article>';
    });
    await hidden(target, '#recycled');
    await target.locator('#recycled').evaluate((card) => {
      card.querySelector('span').firstChild.data = 'News';
      card.querySelector('a').href = '/story';
    });
    await visible(target, '#recycled');

    async function openPopup() {
      const opening = context.waitForEvent('page');
      await worker.evaluate(async (url) => {
        await chrome.tabs.create({ url, active: false });
      }, extensionUrl + '/popup.html');
      const popup = await opening;
      try {
        await popup.locator('#panel').waitFor({ timeout: 5000 });
      } catch (error) {
        throw new Error('Popup startup: ' + await popup.locator('#message').textContent(), { cause: error });
      }
      return popup;
    }

    let popup = await openPopup();
    const viewport = popup.viewportSize();
    await popup.setViewportSize({ width: 66, height: viewport.height });
    assert.equal((await popup.locator('body').boundingBox()).width, 360,
      'the panel supplies its own width when Chrome starts with a narrow viewport');
    await popup.setViewportSize(viewport);
    assert.match(await popup.locator('#counts').innerText(), /Маркировка и рекламная ссылка/);
    await popup.locator('#detector').uncheck();
    await visible(target, '#native');
    await hidden(target, '#cosmetic');
    for (const player of players) await visible(player, '#frame-ad');
    await popup.locator('#detector').check();
    await hidden(target, '#native');
    for (const player of players) await hidden(player, '#frame-ad');

    await popup.locator('#pick').click();
    await target.locator('html[data-adlens-picking]').waitFor({ state: 'attached' });
    await target.locator('#manual-target').click();
    await hidden(target, '#manual-target');
    for (const player of players) await visible(player, '#manual-target');
    await target.reload();
    await hidden(target, '#manual-target');

    popup = await openPopup();
    await popup.locator('#manual summary').click();
    await popup.locator('#rules button').click();
    await visible(target, '#manual-target');
    await popup.locator('#manual').waitFor({ state: 'hidden' });

    await Promise.all([target.waitForNavigation(), popup.locator('#pause').click()]);
    assert.ok(requests.includes('/ad.png'), 'pausing the site permitted its advertising request');
    assert.ok(requests.includes('/ad-ru.png'), 'pausing the site permitted the Russian advertising request');
    await visible(target, '#native');
    await visible(target, '#cosmetic');
    for (const player of players) await visible(player, '#frame-ad');

    const before = requests.filter((path) => path === '/ad.png').length;
    await target.goto('http://child.publisher.test:' + port + '/');
    assert.equal(requests.filter((path) => path === '/ad.png').length, before,
      'the exact hostname pause did not allow the same ad on a subdomain');
    await hidden(target, '#native');
    await target.goto('http://publisher.test:' + port + '/');
    await visible(target, '#native');

    popup = await openPopup();
    const allowed = requests.filter((path) => path === '/ad.png').length;
    await Promise.all([target.waitForNavigation(), popup.locator('#pause').click()]);
    await target.reload();
    assert.equal(requests.filter((path) => path === '/ad.png').length, allowed);
    await hidden(target, '#cosmetic');
    for (const player of players) await hidden(player, '#frame-ad');

    await target.goto('http://picker.test:' + port + '/');
    assert.equal(await target.locator('html').getAttribute('data-adlens-active'), null);
    const openPanel = () => worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await togglePanelForTest(tab);
    });
    await openPanel();
    await visible(target, '#adlens-page-panel');
    const [viewportWidth, panelRight] = await target.locator('#adlens-page-panel').evaluate((host) =>
      [innerWidth, host.getBoundingClientRect().right]);
    assert.equal(viewportWidth - panelRight, 12, 'the panel floats over the top-right of the site');
    await openPanel();
    await hidden(target, '#adlens-page-panel');
    await openPanel();
    const getPickButton = () => worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const host = document.querySelector('#adlens-page-panel');
          const root = chrome.dom.openOrClosedShadowRoot(host);
          const button = root.querySelector('#pick');
          if (root.querySelector('#panel').hidden || button.disabled) return null;
          const bounds = button.getBoundingClientRect();
          return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
        }
      });
      return frame.result;
    });
    let button;
    for (let attempt = 0; attempt < 50 && !button; attempt++) {
      button = await getPickButton();
      if (!button) await delay(50);
    }
    assert.ok(button, 'the picker became available in the floating panel');
    await target.mouse.click(button.x, button.y);
    await hidden(target, '#adlens-page-panel');
    await target.locator('html[data-adlens-picking]').waitFor({ state: 'attached' });
    await target.locator('#manual-target').click();
    await hidden(target, '#manual-target');
    assert.deepEqual(await worker.evaluate(async () =>
      (await chrome.storage.local.get('manual:picker.test'))['manual:picker.test']), ['#manual-target']);

    await target.goto('chrome://extensions/');
    await openPanel();
    const restrictedAction = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      return {
        title: await chrome.action.getTitle({ tabId: tab.id }),
        popups: await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })
      };
    });
    assert.deepEqual(restrictedAction, {
      title: 'AdLens. Откройте веб-сайт, чтобы настроить блокировку.',
      popups: []
    });
    await target.goto('http://publisher.test:' + port + '/');
    await openPanel();
    await visible(target, '#adlens-page-panel');
  } finally {
    await context?.close();
    server.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
