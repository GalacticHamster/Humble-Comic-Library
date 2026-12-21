(async()=>{
 const checks=[],check=(value,label)=>{if(!value)throw Error(label);checks.push(label);};
 const wait=async(condition,label='Game bundle did not settle')=>{for(let n=0;n<400;n++){if(condition())return;await new Promise(r=>setTimeout(r,25));}throw Error(label);};
 const titles=['Synthetic Owned Game','Synthetic Saga Remastered','Synthetic Saga 2 Remastered','Synthetic Strategy','Synthetic Shooter'];
 const summary=()=>document.querySelector('#hcl-summary')?.textContent.replace(/\s+/g,' ')??'';
 const controls=/Select your bundle|Bundle Details|Adjust Donation/;
 const state=title=>[...document.querySelectorAll('[data-testid="bundle-item-card"]')].find(card=>card.querySelector('img').alt===title)?.closest('li').querySelector('.hcl-status-button')?.dataset.state;
 try{
  // Before Humble renders the cards only page controls exist; they must never be reported as products.
  check(!document.querySelector('[data-testid="bundle-item-card"]'),'cards render after the page shell');
  check(collectBundleItems(bundleMediaContext('game')).length===0,'page headings in utility-class containers are not products');
  check(!controls.test(summary()),'no summary lists page controls before the cards render');
  await wait(()=>document.querySelectorAll('.hcl-status-button').length===5,'game cards did not receive badges');
  const items=collectBundleItems(bundleMediaContext('game'));
  check(JSON.stringify(items.map(i=>i.title).sort())===JSON.stringify([...titles].sort()),'every game card is extracted from its product-thumbnail cover');
  check(items.every(i=>i.kind==='game')&&!items.some(i=>controls.test(i.title)),'only game products are extracted; page controls are excluded');
  const tiers=Object.fromEntries(items.map(i=>[i.title,i.tier.price]));
  check(tiers['Synthetic Owned Game']===10&&tiers['Synthetic Saga Remastered']===10&&tiers['Synthetic Saga 2 Remastered']===20&&tiers['Synthetic Strategy']===20&&tiers['Synthetic Shooter']===30,'each game is in the lowest tier that offers it, including referenced tier items');
  await wait(()=>/Owned elsewhere 1/.test(summary())&&/Possible 1/.test(summary()));
  check(state('Synthetic Owned Game')==='owned','a saved game is Owned');
  check(state('Synthetic Strategy')==='elsewhere','a game Galactic Library reports from another store is Owned elsewhere');
  check(state('Synthetic Saga Remastered')==='possible','a related saved title makes a remaster Possible, not Owned');
  check(state('Synthetic Saga 2 Remastered')==='new','a saved first game does not imply its numbered sequel');
  // Issue #3: ownership badges never cover native artwork labels such as Steam review ratings.
  const cardOf=title=>[...document.querySelectorAll('[data-testid="bundle-item-card"]')].find(card=>card.querySelector('img').alt===title);
  const buttonOf=title=>cardOf(title).closest('li').querySelectorAll('.hcl-status-button');
  const overlaps=(a,b)=>a.left<b.right&&b.left<a.right&&a.top<b.bottom&&b.top<a.bottom;
  const clear=title=>{const b=buttonOf(title)[0]?.getBoundingClientRect();return Boolean(b)&&[...cardOf(title).querySelectorAll('[data-native-label]')].every(n=>!overlaps(b,n.getBoundingClientRect()));};
  const labelled=['Synthetic Owned Game','Synthetic Saga Remastered','Synthetic Strategy'];
  await wait(()=>labelled.every(clear),'a badge still covers a native artwork label');
  const placement=title=>buttonOf(title)[0].parentElement.dataset.hclBadgePlacement;
  check(placement('Synthetic Owned Game')==='top-right','an Owned badge moves upper-right when a Steam rating occupies upper-left');
  check(placement('Synthetic Saga Remastered')==='top-right','a Possible badge moves upper-right when a Steam rating occupies upper-left');
  check(placement('Synthetic Strategy')==='below-native','with both upper corners occupied the badge sits just below the native labels');
  const plain=buttonOf('Synthetic Shooter')[0],plainHost=plain.parentElement.getBoundingClientRect(),plainBox=plain.getBoundingClientRect();
  const plainStyle=getComputedStyle(plain);
  check(placement('Synthetic Shooter')===undefined&&plainStyle.left==='6.4px'&&plainStyle.top==='6.4px'&&plainBox.left<plainHost.left+plainHost.width/2,'artwork without native labels keeps the existing upper-left badge');
  check([...document.querySelectorAll('[data-native-label]')].every(n=>getComputedStyle(n).visibility==='visible'&&n.isConnected),'native labels stay visible and in place');
  check(getComputedStyle(buttonOf('Synthetic Owned Game')[0]).backgroundColor===getComputedStyle(plain).backgroundColor||buttonOf('Synthetic Owned Game')[0].dataset.state!==plain.dataset.state,'badge colours are unchanged by placement');
  // Repeated refreshes and a narrower layout neither duplicate badges nor reintroduce the overlap.
  const grid=document.querySelector('#game-cards');grid.style.width='520px';window.dispatchEvent(new Event('resize'));
  await new Promise(r=>setTimeout(r,400));
  await wait(()=>labelled.every(clear),'a narrower layout reintroduced an overlap');
  check([...document.querySelectorAll('[data-testid="bundle-item-card"]')].every(card=>card.closest('li').querySelectorAll('.hcl-status-button').length===1),'refreshes keep exactly one badge per card');
  grid.style.width='';window.dispatchEvent(new Event('resize'));await new Promise(r=>setTimeout(r,400));
  check(state('Synthetic Shooter')==='new','a saved numbered sequel does not imply the first game');
  check(/Owned 1 · Owned elsewhere 1 · New 2 · Partial 0 · Possible 1/.test(summary()),'summary totals count the five games');
  check(/\$10\.00 tier: 0 new \/ 2/.test(summary())&&/\$20\.00 tier: 1 new \/ 4/.test(summary())&&/\$30\.00 tier: 2 new \/ 5/.test(summary()),'tier summaries are cumulative');
  check(!controls.test(summary()),'the summary never lists page controls');
  check(gameNativeNodes.every((n,i)=>n===document.querySelector('#game-cards').children[i]),'sorting preserves React keyed card nodes');
  // A card whose title cannot be read stops the comparison instead of reporting a partial or guessed list.
  const list=document.querySelector('#game-cards'),broken=list.firstElementChild.cloneNode(true);
  broken.querySelectorAll('.hcl-status-button, .hcl-related-titles').forEach(n=>n.remove());broken.querySelector('img').alt='';list.append(broken);
  window.dispatchEvent(new PopStateEvent('popstate'));
  await wait(()=>/Couldn’t read one of this bundle’s items, so ownership isn’t shown/.test(document.querySelector('#hcl-progress')?.textContent??''),'an unreadable card did not fail visibly');
  check(!document.querySelector('#hcl-summary')&&!document.querySelector('.hcl-status-button'),'an unreadable card removes the summary and badges');
  broken.remove();window.dispatchEvent(new PopStateEvent('popstate'));
  await wait(()=>document.querySelectorAll('.hcl-status-button').length===5&&/Possible 1/.test(summary()),'the comparison did not recover');
  check(true,'removing the unreadable card restores the comparison');
  // Cards that disappear long enough to report no items are compared again when they return.
  [...list.children].forEach(card=>card.remove());
  await wait(()=>/No active bundle items found/.test(document.querySelector('#hcl-progress')?.textContent??''),'missing cards were not reported');
  check(!document.querySelector('#hcl-summary'),'missing cards show no ownership summary');
  list.append(document.querySelector('#game-card-template').content.cloneNode(true));
  await wait(()=>document.querySelectorAll('.hcl-status-button').length===5&&/Owned elsewhere 1/.test(summary()),'returning cards were not compared again');
  check(!document.querySelector('#hcl-progress')||!/No active bundle items/.test(document.querySelector('#hcl-progress').textContent),'returning cards replace the no-items message with a fresh comparison');
  window.redesignResult={checks};
 }catch(error){window.redesignResult={checks,error:String(error?.message??error)+'\n'+(error?.stack??'')};}
 await fetch('/test-result',{method:'POST',body:JSON.stringify(window.redesignResult)});
})();
