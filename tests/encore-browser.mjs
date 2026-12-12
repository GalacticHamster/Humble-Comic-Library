// Installs the source extension in a disposable profile. Only loopback pages stand in for Humble.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp, readFile, writeFile, mkdir, copyFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as pause} from 'node:timers/promises';
import {openSession} from './live-guard/session.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const browser = process.argv.includes('--firefox') ? 'firefox' : 'chrome';
const categoryNames = {books: 'Stories on the Moon', games: 'Independent Strategies', software: 'Make Music, Change Lives'};
const kind = {books: 'book', games: 'game', software: 'software'};
const title = category => `Holiday Encore 2026: ${categoryNames[category]}`;
const seeded = Object.entries(categoryNames).map(([category, sourceBundle]) => ({purchaseKey: `earlier-${category}`, sourceBundle, purchasedAt: '2025-09-05', pricePaid: 10}));
const exact = {...seeded[1], purchaseKey: 'direct', sourceBundle: 'Holiday Encore 2026: Exact Collection'};
const owned = Object.keys(categoryNames).map(category => ({title: `Zebra ${kind[category]} item`, kind: kind[category], source: 'humble', sourceBundle: 'Different purchase', purchaseKey: 'unrelated-item'}));

function card(category, slug, name, days) {
  return `<article data-testid="product-card" id="${slug}"><a href="/${category}/${slug}"><img alt="${name}"><h2>${name}</h2><span class="js-simple-countdown-timer">${days} Days Left</span></a></article>`;
}
function offerContent(category) {
  const names = [`Zebra ${kind[category]} item`, `Alpha ${kind[category]} item`];
  const tiers = [{price: {amount: 5, currencyCode: 'USD'}, bundleItems: [{title: names[0]}]},
    {price: {amount: 20, currencyCode: 'USD'}, bundleItems: names.map(title => ({title}))}];
  const flight = 'e:' + JSON.stringify(['$', 'Component', null, {bundlePage: {slug: 'returning', title: title(category), tiers}}]);
  const image = category === 'games' ? 'product-thumbnail' : 'bundle-item-native-image';
  return `<h1 tabindex="-1">${title(category)}</h1><section data-bundle-section="${category}"><ul>${names.map(name =>
    `<li><button type="button" aria-haspopup="dialog"><div data-testid="bundle-item-card" data-bundle-type="${category}"><div data-testid="${image}"><img alt="${name}"></div><span>${name}</span></div></button></li>`).join('')}</ul></section><script type="application/json">self.__next_f.push(${JSON.stringify([1, flight])})</script>`;
}
const server = createServer((req, res) => {
  if (req.url.startsWith('/_next/')) { res.writeHead(200, {'Content-Type':'text/javascript'}); res.end(''); return; }
  const category = req.url.split('/')[1];
  const catalogue = req.url === '/bundles';
  const content = catalogue ? `<div id="catalogue">${Object.keys(categoryNames).map(category => card(category, category + '-card', title(category), 4)).join('')}${card('games', 'verified', exact.sourceBundle, 1)}${card('software','unrelated','Winter Sale: Make Music, Change Lives',2)}</div>` : offerContent(category in categoryNames ? category : 'books');
  res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
  res.end(`<!doctype html><meta charset="utf-8"><title>${catalogue ? 'Catalogue' : title(category)} | Humble Bundle</title><script src="/_next/synthetic.js"></script><style>body{background:#333;color:white}#catalogue{display:flex;flex-wrap:wrap;gap:10px}article{width:208px;height:125px;background:#484848}article a{display:block;height:100%}section ul{display:grid;grid-template-columns:repeat(2,1fr)}li{min-height:130px}</style><main>${content}</main>`);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = `http://127.0.0.1:${server.address().port}`;
const temporary = await mkdtemp(join(tmpdir(), 'hcl-encore-test-')), extension = join(temporary, 'extension');
let session;
try {
  const script = await readFile(join(root, 'scripts/package-release.ps1'), 'utf8');
  const list = script.match(/\$releaseFiles = @\(([\s\S]+?)\n\)/u)[1];
  for (const [, path] of list.matchAll(/'([^']+)'/gu)) {
    await mkdir(dirname(join(extension, path)), {recursive: true});
    await copyFile(join(root, path), join(extension, path));
  }
  const manifest = JSON.parse(await readFile(join(root,'manifest.json'),'utf8'));
  if (browser === 'firefox') Object.assign(manifest, JSON.parse(await readFile(join(root,'manifests/firefox.json'),'utf8')));
  manifest.content_scripts[0].matches = ['http://127.0.0.1/*'];
  await writeFile(join(extension,'manifest.json'), JSON.stringify(manifest));
  const background = join(extension, 'background.js'), source = await readFile(background, 'utf8');
  const checkOrigin = "new URL(sender.url).origin==='https://www.humblebundle.com'";
  assert.equal(source.split(checkOrigin).length, 2);
  await writeFile(background, source.replace(checkOrigin, `new URL(sender.url).origin===${JSON.stringify(origin)}`));
  session = await openSession({browser, profile: join(temporary,'profile'), extension, downloads: join(temporary,'downloads')});
  await session.observerEval(`chrome.storage.local.set(${JSON.stringify({purchaseSummaries:[...seeded.slice(0,2), exact], historicalPurchaseSummaries:[seeded[2]], libraryItems:owned})}).then(()=>true)`);
  const supported = await session.openPage(origin + '/bundles');
  const get = (page, expression) => session.pageEval(page.session, expression);
  async function wait(label, read) {
    for (let tries = 0; tries < 100; tries++) { const v = await read(); if (v) return v; await pause(80); }
    throw Error('Timed out waiting for ' + label);
  }
  const tooltip = selector => `document.querySelector(${JSON.stringify(selector + ' [role="tooltip"]')})`;
  async function interaction(page, selector, beforeSelector) {
    const badge = `${JSON.stringify(selector + ' .hcl-encore-badge')}`;
    const point = await get(page, `(()=>{const b=document.querySelector(${badge});b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {x:Math.floor(r.x+r.width/2),y:Math.floor(r.y+r.height/2),color:getComputedStyle(b).backgroundColor,expected:getComputedStyle(b).getPropertyValue('--gh-possible').trim()};})()`);
    assert.equal(point.color, await get(page, `(()=>{const el=document.createElement('span');el.style.color=${JSON.stringify(point.expected)};document.body.append(el);const c=getComputedStyle(el).color;el.remove();return c;})()`));
    const tip = tooltip(selector), visible = `getComputedStyle(${tip}).visibility==='visible'`;
    const value = response => response.value ?? response;
    // Keyboard and pointer events are sent to the real browser, not dispatched from the DOM.
    if (browser === 'chrome') {
      await session.driver.send('Target.activateTarget', {targetId: page.targetId});
      const mouse = (x,y) => session.driver.send('Input.dispatchMouseEvent', {type:'mouseMoved',x,y}, page.session);
      const key = async (key, code) => { for (const type of ['keyDown','keyUp']) await session.driver.send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,nativeVirtualKeyCode:code},page.session); };
      await mouse(point.x,point.y);
      assert.equal(await get(page, visible), true, 'pointer hover shows the explanation');
      await mouse(1,1);
      await get(page, `document.querySelector(${JSON.stringify(beforeSelector)}).focus()`);
      await key('Tab',9);
      assert.equal(await get(page, `document.activeElement.matches(${badge}) && (${visible})`), true, 'Tab reveals the same tooltip');
      await key('Escape',27);
      assert.equal(await get(page, visible), false);
    } else {
      const observer = value(await session.driver.send('WebDriver:GetWindowHandle'));
      await session.driver.send('WebDriver:SwitchToWindow', {handle:page.session,focus:true});
      try {
        const run = async expr => value(await session.driver.send('WebDriver:ExecuteScript',{script:`return (${expr});`,args:[]}));
        const mouse = (x,y) => session.driver.send('WebDriver:PerformActions',{actions:[{type:'pointer',id:'mouse',parameters:{pointerType:'mouse'},actions:[{type:'pointerMove',duration:0,origin:'viewport',x,y}]}]});
        const key = value => session.driver.send('WebDriver:PerformActions',{actions:[{type:'key',id:'keyboard',actions:[{type:'keyDown',value},{type:'keyUp',value}]}]});
        await mouse(point.x,point.y);
        assert.equal(await run(visible), true, 'pointer hover shows the explanation');
        await mouse(1,1);
        await run(`document.querySelector(${JSON.stringify(beforeSelector)}).focus()`);
        await key('\uE004');
        assert.equal(await run(`document.activeElement.matches(${badge}) && (${visible})`), true, 'Tab reveals the same tooltip');
        await key('\uE00C');
        assert.equal(await run(visible), false);
      } finally { await session.driver.send('WebDriver:SwitchToWindow', {handle:observer,focus:false}); }
    }
  }

  await wait('three catalogue indicators', () => get(supported, 'document.querySelectorAll(".hcl-encore-badge").length===3'));
  assert.equal(await get(supported, 'document.querySelector("#verified").dataset.hclCatalogueBadge'), 'Purchased');
  assert.equal(await get(supported, 'Boolean(document.querySelector("#verified .hcl-encore-marker, #unrelated .hcl-encore-marker"))'), false);
  assert.equal(await get(supported, 'document.querySelector("#verified").style.order'), '0', 'existing expiry sorting still applies');
  await interaction(supported, '#software-card', '#software-card a');
  const softwareTip = await get(supported, tooltip('#software-card') + '.textContent');
  assert.match(softwareTip, /Make Music, Change Lives.*\nPurchased .*2025.*\n.*tiers.*may differ/u);
  await get(supported, 'document.querySelector("#hcl-catalog-filters input").click()');
  await wait('hide purchased filter', () => get(supported, 'document.querySelector("#verified").getClientRects().length===0'));
  assert.equal(await get(supported, 'document.querySelector("#software-card").getClientRects().length>0'), true);
  await get(supported, `document.querySelector('#catalogue').insertAdjacentHTML('beforeend',${JSON.stringify(card('software','lazy',title('software'),3))})`);
  await wait('late-rendered badge', () => get(supported, 'document.querySelectorAll("#lazy .hcl-encore-badge").length===1'));
  await get(supported, `document.querySelector('#lazy img').alt='No promotional relationship'`);
  await wait('badge removed on reused card', () => get(supported, '!document.querySelector("#lazy .hcl-encore-badge")'));

  for (const category of Object.keys(categoryNames)) {
    const page = await session.openPage(origin + `/${category}/returning`);
    await wait(`${category} detail and item badges`, () => get(page, 'Boolean(document.querySelector("#hcl-encore-bundle")) && document.querySelectorAll(".hcl-status-button").length===2 && Boolean(document.querySelector("#hcl-summary .hcl-tier-summary, #hcl-summary .hcl-summary-counts"))'));
    assert.deepEqual(await get(page, 'Array.from(document.querySelectorAll(".hcl-status-button"),b=>b.dataset.state).sort()'), ['new','owned']);
    assert.equal(await get(page, 'document.querySelector("li:nth-child(2)").style.order'), '0');
    await wait('current higher tier in the summary', () => get(page, 'document.querySelector("#hcl-summary")?.textContent.includes("$20.00")'));
    assert.match(await get(page, tooltip('#hcl-encore-bundle') + '.textContent'), /contents and tiers.*may differ/u);
    if (category === 'software') {
      await interaction(page, '#hcl-encore-bundle', 'h1');
      await get(page, `(()=>{const list=document.querySelector('section ul');list.replaceChildren(...[...list.children].map(n=>n.cloneNode(true)));return true;})()`);
      await wait('rerender keeps one bundle hint', () => get(page, 'document.querySelectorAll("#hcl-encore-bundle").length===1 && document.querySelectorAll(".hcl-status-button").length===2'));
      await session.observerEval(`chrome.storage.local.set({purchaseSummaries:${JSON.stringify([...seeded, exact, {purchaseKey:'exact-software',sourceBundle:title(category),pricePaid:25}])}}).then(()=>true)`);
      await wait('exact purchase supersedes Encore hint', () => get(page, '!document.querySelector("#hcl-encore-bundle") && /Already purchased/.test(document.querySelector(".hcl-purchased-bundle")?.textContent)'));
      await get(page, `(()=>{history.pushState(null,'','/software/unrelated');document.querySelector('h1').textContent='Another software offer';return true;})()`);
      await wait('SPA route drops the previous evidence', () => get(page, '!document.querySelector("#hcl-encore-bundle, .hcl-purchased-bundle")'));
    }
  }
  console.log(`PASS installed ${browser}: Encore on books, games and software cards and detail pages, hover and Tab tooltip, exact purchase precedence, tier summary, filtering, sorting and dynamic rendering.`);
} finally {
  await session?.close().catch(() => {});
  await new Promise(done => server.close(done));
  assert.equal(dirname(resolve(temporary)), resolve(tmpdir()));
  await rm(temporary, {recursive:true,force:true,maxRetries:6,retryDelay:250});
}
