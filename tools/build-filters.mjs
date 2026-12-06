import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { domainToASCII } from 'node:url';
import parseSelector from 'postcss-selector-parser';

const version = '5.0.20261130004406';
const integrity = 'mEaSZCC36IQegKbkKEOyykVVZhNOldiMqn3/64vcrHuw4vrVGH7SvlYSaOQvVTtXcpuHwea0OBaebHke5r6hgA==';
const sourceUrl = 'https://registry.npmjs.org/@adguard/dnr-rulesets/-/dnr-rulesets-' + version + '.tgz';
const directory = new URL('../extension/rules/', import.meta.url);
const upstreamPath = 'package/dist/filters/chromium-mv3/declarative/';
const sourceFiles = [1, 2].map((id) => upstreamPath + 'ruleset_' + id + '/ruleset_' + id + '.json');
const packageFile = process.argv[2]; // An optional local copy of the exact upstream archive.
const temporary = await mkdtemp(join(tmpdir(), 'adlens-filters-'));

async function getSources() {
  const data = packageFile ? await readFile(packageFile) : await fetch(sourceUrl, { signal: AbortSignal.timeout(120000) }).then(async (response) => {
    if (!response.ok) throw new Error('Filter snapshot download failed: ' + response.status);
    return Buffer.from(await response.arrayBuffer());
  });
  const sha512 = createHash('sha512').update(data).digest('base64');
  if (sha512 !== integrity) throw new Error('Unexpected ruleset archive checksum.');
  const archive = join(temporary, 'filters.tgz');
  await writeFile(archive, data);
  execFileSync('tar', ['-xf', archive, '-C', temporary, 'package/LICENSE', ...sourceFiles]);
  const dataSets = await Promise.all(sourceFiles.map(async (relative) =>
    JSON.parse(await readFile(join(temporary, relative), 'utf8'))));
  const license = await readFile(join(temporary, 'package/LICENSE'));
  return { dataSets, license };
}

function unpack(data) {
  const metadata = data.filter((rule) => rule.metadata).map((rule) => rule.metadata);
  const text = metadata[0]?.filterContent
    ?? JSON.parse(metadata.map(({ chunk }) => chunk).join('')).filterContent;
  if (typeof text !== 'string' || !text.startsWith('!')) throw new Error('Missing filter source text.');
  return { text, rules: data.filter((rule) => !rule.metadata) };
}

function compileNetwork(sources) {
  const deduplicated = new Map();
  const grouped = new Map();
  const safeActions = new Set(['block', 'allow', 'allowAllRequests']);
  for (const { rules } of sources) {
    for (const { priority = 1, action, condition } of rules) {
      if (!safeActions.has(action.type)) continue;
      const host = /^\|\|([a-z0-9-]+(?:\.[a-z0-9-]+)+)\^$/.exec(condition.urlFilter)?.[1];
      if (!host || condition.requestDomains || condition.isUrlFilterCaseSensitive) {
        const rule = { priority, action, condition };
        deduplicated.set(JSON.stringify(rule), rule);
        continue;
      }

      // These rules match the same host and subdomains in Chrome's requestDomains matcher.
      const { urlFilter, ...otherConditions } = condition;
      const key = JSON.stringify({ priority, action, condition: otherConditions });
      if (!grouped.has(key)) grouped.set(key, new Set());
      grouped.get(key).add(host);
    }
  }

  const result = [...deduplicated.values()];
  for (const [key, values] of grouped) {
    const rule = JSON.parse(key);
    const hosts = [...values];
    for (let offset = 0; offset < hosts.length; offset += 250) {
      result.push({ ...rule, condition: { ...rule.condition, requestDomains: hosts.slice(offset, offset + 250) } });
    }
  }

  if (result.length > 30000 || result.filter((rule) => rule.condition.regexFilter).length > 1000) {
    throw new Error('Rules no longer fit Chrome’s guaranteed static quota.');
  }
  if (result.some((rule) => rule.priority >= 2000000000)) {
    throw new Error('Upstream rules could override the site pause.');
  }
  return result.map((rule, index) => ({ id: index + 1, ...rule }));
}

const pseudos = new Set([
  ':active', ':any-link', ':checked', ':disabled', ':empty', ':enabled', ':first-child',
  ':first-of-type', ':focus', ':focus-visible', ':focus-within', ':has', ':hover', ':is',
  ':lang', ':last-child', ':last-of-type', ':link', ':not', ':nth-child', ':nth-last-child',
  ':nth-last-of-type', ':nth-of-type', ':only-child', ':only-of-type', ':optional',
  ':read-only', ':required', ':target', ':where'
]);

function normalizeSelector(selector) {
  if (/[{}\u0000]/.test(selector)) return null;
  try {
    const ast = parseSelector().astSync(selector);
    let supported = true;
    ast.walkPseudos((node) => {
      if (!pseudos.has(node.value.toLowerCase())) supported = false;
    });
    if (supported) return ast.toString();
  } catch {
    // Invalid selectors and procedural filter syntax do not belong in a CSS sheet.
  }
  return null;
}

function domainPart(value) {
  const excluded = value.startsWith('~');
  const domain = domainToASCII(excluded ? value.slice(1) : value).toLowerCase();
  if (!/^[\da-z-]+(?:\.[\da-z-]+)*$/.test(domain)) return null;
  return { domain, excluded };
}

function compileCosmetic(sources) {
  const generic = [];
  const domains = Object.create(null);
  const seen = new Set();
  for (const { text } of sources) {
    for (const line of text.split(/\r?\n/)) {
      if (seen.has(line)) continue;
      const match = /^([^#]*)(#@#|##)(.+)$/.exec(line);
      if (!match) continue;
      const [, scope, operator, raw] = match;
      const matches = scope ? scope.split(',').map(domainPart) : [];
      if (matches.includes(null)) continue;
      const selector = normalizeSelector(raw.trim());
      if (!selector) continue;
      seen.add(line);
      const entry = [operator === '#@#', selector,
        matches.filter(({ excluded }) => excluded).map(({ domain }) => domain)];
      const include = matches.filter(({ excluded }) => !excluded);
      if (!include.length) generic.push(entry);
      for (const { domain } of include) (domains[domain] ??= []).push(entry);
    }
  }
  return { generic, domains };
}

try {
  const { dataSets, license } = await getSources();
  const sources = dataSets.map(unpack);
  const network = compileNetwork(sources);
  const cosmetic = compileCosmetic(sources);
  const cosmeticCount = cosmetic.generic.length + Object.values(cosmetic.domains)
    .reduce((count, rules) => count + rules.length, 0);
  await mkdir(directory, { recursive: true });
  await Promise.all([
    writeFile(new URL('network.json', directory), '[\n' + network.map((rule) => JSON.stringify(rule)).join(',\n') + '\n]\n'),
    writeFile(new URL('cosmetic.json', directory), JSON.stringify(cosmetic) + '\n'),
    writeFile(new URL('LICENSE', directory), license),
    writeFile(new URL('sources.json', directory), JSON.stringify({
      version, sourceUrl, networkRules: network.length, cosmeticEntries: cosmeticCount,
      inputs: sources.map(({ text, rules }) => ({
        title: text.match(/^! Title: (.*)$/m)?.[1].trim(),
        version: text.match(/^! Version: (.*)$/m)?.[1].trim(),
        networkRules: rules.length
      }))
    }, null, 2) + '\n')
  ]);
  console.log('Network rules:', network.length, '| Cosmetic entries:', cosmeticCount);
} finally {
  await rm(temporary, { recursive: true, force: true });
}
