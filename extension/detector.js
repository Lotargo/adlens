(() => {
  const SLOT = 'ins.adsbygoogle, [data-ad-slot]:not([data-ad-slot=""]), [data-google-query-id]';
  const CARD = 'article, li, [role="article"], [role="listitem"], div[class], section[class]';
  const PROTECTED = 'header, footer, nav, [role="navigation"], [role="dialog"], form';
  const DISCLOSURES = /^(?:ad(?:vertisement)?|sponsored(?: content)?|promoted|paid partnership|реклама|спонсорский материал|промо|партн[её]рский материал|на правах рекламы)[.!:\s]*$/iu;
  const AD_TOKEN = /(?:^|[\s_:-])(?:sponsored|promoted|advertisement|ad[-_]?(?:card|unit|slot|banner))(?:$|[\s_:-])/iu;
  const CARD_TOKEN = /(?:^|[\s_:-])(?:card|item|entry|story|tile|post|sponsored|promoted|advertisement)(?:$|[\s_:-])/iu;

  function findCard(element) {
    for (let card = element.closest(CARD); card; card = card.parentElement?.closest(CARD)) {
      if (isCard(card)) return card;
    }
    return null;
  }

  function isCard(element) {
    if (!element.matches(CARD)) return false;
    return !element.matches('div, section')
      || CARD_TOKEN.test(element.getAttribute('class') || '');
  }

  function disclosure(element) {
    const aria = element.getAttribute('aria-label')?.trim() || '';
    if (aria.length <= 48 && DISCLOSURES.test(aria)) return true;

    if (!element.matches('span, small, strong, b, div, p, a, abbr') || element.childElementCount) {
      return false;
    }
    const label = element.textContent.trim();
    return label.length <= 48 && DISCLOSURES.test(label);
  }

  function paidLink(anchor) {
    if (anchor.relList.contains('sponsored')) return true;
    try {
      const url = new URL(anchor.getAttribute('href'), anchor.baseURI);
      return ['http:', 'https:'].includes(url.protocol)
        && ['cpc', 'ppc', 'paid', 'paid_social', 'display', 'sponsored']
          .includes(url.searchParams.get('utm_medium')?.toLowerCase());
    } catch {
      return false;
    }
  }

  function inspect(element) {
    const slot = element.matches(SLOT);
    if ((!slot && !isCard(element))
      || element.matches('html, body, main')
      || element.closest(PROTECTED)) return null;

    if (slot) return 'slot';
    if (disclosure(element)) return null;

    let hasDisclosure = false;
    let hasPaidLink = false;
    let hasDestination = false;
    let visited = 0;
    const nodes = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
    for (let child = nodes.nextNode(); child; child = nodes.nextNode()) {
      if (++visited > 96 || child.matches('form, input, select, textarea')) return null;
      if (!hasDisclosure) hasDisclosure = disclosure(child);
      if (child.matches('a[href]') && !disclosure(child)) {
        const href = child.getAttribute('href').trim();
        if (href && !/^(?:#|javascript:|mailto:|tel:)/i.test(href)) {
          hasDestination = true;
          if (!hasPaidLink) hasPaidLink = paidLink(child);
        }
      }
    }

    if (!hasDisclosure || !hasDestination) return null;
    if (hasPaidLink) return 'paid-link';
    if (AD_TOKEN.test(element.id + ' ' + (element.getAttribute('class') || ''))) {
      return 'ad-markup';
    }
    return null;
  }

  globalThis.AdLensDetector = { inspect, findCard };
})();
