(async()=>{
  const checks=[],check=(condition,message)=>{if(!condition)throw Error(message);checks.push(message);};
  const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const wait=async predicate=>{for(let n=0;n<750;n++){if(predicate())return;await pause(20);}throw Error('Slow central check did not finish');};
  const panel=()=>document.querySelector('#hcl-summary');
  try{
    await wait(()=>panel()&&!document.querySelector('#hcl-progress'));
    check(Boolean(panel().querySelector('.hcl-galactic-pending')),'local summary renders immediately while Galactic Library is pending');
    const newSection = () => panel().querySelector('.hcl-title-list[data-section="new"]');
    const tierHeading = () => panel().querySelector('#hcl-tier-new-15\\.00');
    const tierTitles = () => [...tierHeading().parentElement.querySelectorAll('li')].map(row => row.textContent);
    check(!newSection().open && newSection().contains(tierHeading()) && tierHeading().textContent === '$15.00 tier (2)'
      && tierTitles().length === 2 && tierTitles()[0].startsWith('Dune, 2nd Edition') && tierTitles()[1].startsWith('Wishlist book'),'Preliminary tiers nest under one disclosure and list only titles first unlocked at that price');
    check(panel().classList.contains('hcl-summary-minimized')&&panel().dataset.position==='top-left','local lookup uses the saved summary size and corner');
    panel().querySelector('.hcl-summary-expand').click();
    newSection().open = true;
    tierHeading().parentElement.open = true;
    const outerHeading = newSection().querySelector('summary');
    outerHeading.focus();
    check(document.activeElement === outerHeading, 'The outer disclosure is keyboard focusable before GL responds');
    const pendingTiers = panel().querySelector('.hcl-tier-summary').textContent;
    check(pendingTiers.includes('not owned locally') && !pendingTiers.includes('/new'), 'Pending tier totals use provisional language and omit cost');
    await wait(()=>panel()&&!panel().querySelector('.hcl-galactic-pending'));
    check(document.activeElement === newSection().querySelector('summary'), 'The delayed GL response preserves focus on the outer New disclosure');
    check(newSection().open && tierHeading().parentElement.open && tierHeading().textContent === '$15.00 tier (1)'
      && tierTitles().length === 1 && tierTitles()[0].startsWith('Wishlist book')
      && panel().querySelector('.hcl-tier-summary').textContent.includes('2 new / 5 · $7.50/new · +1 here'),'The open New section and tier survive reclassification with updated counts and titles');
    check(!document.querySelector('.hcl-status-button[data-state="unchecked"]'),'a valid 4.5-second lookup completes instead of turning every unmatched title into Not checked');
    check(document.querySelectorAll('.hcl-status-button[data-state="partial"]').length===2&&document.querySelectorAll('.hcl-status-button[data-state="possible"]').length===1,'slow responses preserve Partial contents and Possible editions');
    check(!panel().classList.contains('hcl-summary-minimized')&&panel().dataset.position==='top-left','slow initial lookup preserves the expanded summary and saved corner');
    panel().querySelector('.hcl-summary-minimize').click();
    const ready=panel();window.fixtureCentralDelayMs=0;window.fixtureCentralFailure=true;
    await chrome.storage.local.set({galacticLibraryExtensionId:'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'});
    await wait(()=>panel()!==ready&&!document.querySelector('#hcl-progress'));
    check(document.querySelectorAll('.hcl-status-button[data-state="unchecked"]').length===3,'an actual failed lookup retains local Partial evidence and reports the remaining unchecked titles');
    check(!newSection() && panel().querySelector('.hcl-tier-summary').textContent.includes('+0 here'),'Tiers with zero new titles have no empty disclosure');
    const failed=panel(),retry=failed.querySelector('.hcl-retry-galactic');
    check(Boolean(retry),'failed checks offer an explicit retry');
    window.fixtureCentralFailure=false;window.fixtureCentralDelayMs=4500;
    retry.click();retry.click();await pause(150);
    check(panel()===failed&&retry.disabled&&failed.getAttribute('aria-busy')==='true','retry retains the settled panel and prevents duplicate clicks');
    await wait(()=>panel()&&panel().getAttribute('aria-busy')!=='true'&&!panel().querySelector('.hcl-galactic-pending'));
    check(!document.querySelector('.hcl-status-button[data-state="unchecked"]')&&!panel().querySelector('.hcl-retry-galactic'),'a successful slow retry clears stale errors and Not checked results');
    const recovered=panel(),requests=fixtureCalls.length;await pause(500);
    check(panel()===recovered&&fixtureCalls.length===requests&&recovered.classList.contains('hcl-summary-minimized'),'recovery settles without another refresh loop or a size reset');
    await fetch('/test-result',{method:'POST',body:JSON.stringify({checks})});
  }catch(error){await fetch('/test-result',{method:'POST',body:JSON.stringify({checks,error:error.message})});}
})();
