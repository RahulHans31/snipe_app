const $ = (id) => document.getElementById(id);
let state;
let lanes = [];
let logFilter = 'ALL';
let logSearch = '';
let toastTimer;
let laneTicker = null;
const defaults = { targets: [], settings: { pincode:'', paymentMode:'off', quantity:1, pollInterval:3, parallelism:2, sound:false }, events:[], accounts:[], cards:[], orders:[] };
function productFromUrl(raw){ try { const url=new URL(raw); if(!/(^|\.)flipkart\.com$/.test(url.hostname)) throw Error('Use a flipkart.com URL.'); const productId=url.searchParams.get('pid'); if(!productId) throw Error('URL must include ?pid=.'); const slug=url.pathname.split('/').filter(Boolean)[0]||'Product'; return {id:crypto.randomUUID(),productId,listingId:url.searchParams.get('lid')||null,url:raw,name:slug.replace(/-/g,' ').replace(/\b\w/g,c=>c.toUpperCase())}; } catch(e){ throw Error(e.message==='Invalid URL.'?'Enter a valid URL.':e.message); } }
function escapeHtml(v){return String(v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function toast(text,kind='ok'){const el=$('toast');el.textContent=text||'';el.dataset.kind=kind;clearTimeout(toastTimer);if(text)toastTimer=setTimeout(()=>{el.textContent='';delete el.dataset.kind;},4000);}
// Short WebAudio beep — no bundled files needed. Frequency picks event kind
// so a hit and a failure sound different without training.
let audioCtx=null;
function beep(kind){
  if(!state?.settings?.sound)return;
  try{
    audioCtx=audioCtx||new (window.AudioContext||window.webkitAudioContext)();
    const freq=kind==='ok'?880:kind==='err'?220:kind==='hit'?660:520;
    const now=audioCtx.currentTime;
    const osc=audioCtx.createOscillator();const gain=audioCtx.createGain();
    osc.type='sine';osc.frequency.value=freq;
    gain.gain.setValueAtTime(0,now);gain.gain.linearRampToValueAtTime(0.15,now+0.02);gain.gain.linearRampToValueAtTime(0,now+0.22);
    osc.connect(gain).connect(audioCtx.destination);osc.start(now);osc.stop(now+0.25);
  }catch{}
}
function accountCount(){return state.accounts?.length||1;}
let targetSearch='';
let activeFilterOnly=false;
function targetSubline(t){
  const fanout = accountCount();
  const pidPart = `<span class="pill-chip pill-pid" title="Product ID">PID ${escapeHtml(t.productId||'?')}</span>`;
  const lidPart = t.listingId ? `<span class="pill-chip pill-lid" title="Listing ID">LID ${escapeHtml(t.listingId)}</span>` : '';
  const pricePart = t.maxPrice ? `<span class="pill-chip pill-price" title="Target max price guard">Max ₹${Number(t.maxPrice).toLocaleString('en-IN')}</span>` : '<span class="pill-chip pill-price global" title="Uses global fallback price">Global Fallback</span>';
  const qtyPart = Number(t.quantity) > 0 ? `<span class="pill-chip pill-lid" title="Per-product order quantity">QTY ${Number(t.quantity)}</span>` : '';
  const maxQtyPart = Number(t.maxQty) > 0 ? `<span class="pill-chip pill-price" title="Bought / Max total quantity cap">MAX ${Number(t.boughtQty)||0}/${Number(t.maxQty)}</span>` : '';
  const payPart = t.paymentMode ? `<span class="pill-chip pill-acct" title="Per-product payment mode">${escapeHtml(String(t.paymentMode).toUpperCase())}</span>` : '';
  const pinPart = t.pincode ? `<span class="pill-chip pill-lid" title="Per-product pincode">PIN ${escapeHtml(t.pincode)}</span>` : '';
  const couponPart = (t.couponCode || t.autoCoupon === true)
    ? `<span class="pill-chip pill-price" style="border-color:rgba(251,191,36,0.5);color:#fbbf24;" title="Coupon Apply & Buy active">🎟 ${t.couponCode ? escapeHtml(t.couponCode) : 'AUTO COUPON'}</span>`
    : '';
  const acctPart = `<span class="pill-chip pill-acct">${fanout} acct${fanout===1?'':'s'}</span>`;
  return `${pidPart} ${lidPart} ${pricePart} ${qtyPart} ${maxQtyPart} ${payPart} ${pinPart} ${couponPart} ${acctPart}`;
}
function renderTargets(){
  const activeCount = state.targets.filter(t => t.active !== false).length;
  $('target-count').textContent = `${activeCount} / ${state.targets.length} ACTIVE`;
  
  const armedCount = state.targets.filter(t => t.maxPrice && t.maxPrice > 0).length;
  if ($('stat-armed')) $('stat-armed').textContent = armedCount;
  if ($('stat-total')) $('stat-total').textContent = state.targets.length;
  if ($('stat-accounts')) $('stat-accounts').textContent = state.accounts?.length || 1;

  const q = (targetSearch || '').trim().toLowerCase();
  const visible = state.targets.filter(t => {
    if (activeFilterOnly && t.active === false) return false;
    if (!q) return true;
    return (t.name || '').toLowerCase().includes(q) ||
           (t.productId || '').toLowerCase().includes(q) ||
           (t.listingId || '').toLowerCase().includes(q);
  });

  $('target-list').innerHTML = visible.length
    ? visible.map(t => {
        const isActive = t.active !== false;
        return `<div class="target ${isActive ? '' : 'standby'}" data-id="${t.id}">
          <div class="target-main-wrap">
            <input type="checkbox" class="target-toggle" data-id="${t.id}" ${isActive ? 'checked' : ''} title="Toggle active polling">
            <div class="target-info">
              <div class="target-name">
                <span class="target-badge ${isActive ? 'active' : 'standby'}">${isActive ? 'ACTIVE' : 'STANDBY'}</span>
                <span class="product-title" title="${escapeHtml(t.name)}">${escapeHtml(t.name)}</span>
              </div>
              <div class="target-url">${targetSubline(t)}</div>
            </div>
          </div>
          <div class="target-actions">
            <div class="target-price-wrap" title="Max price guard for this item (0 = use global)">
              <span class="price-symbol">₹</span>
              <input class="target-maxprice" data-id="${t.id}" type="number" min="0" placeholder="Max ₹" value="${t.maxPrice || ''}">
            </div>
            <button class="target-cfg-btn secondary" data-id="${t.id}" type="button" title="Per-product config (Qty, Max Qty, Payment, Coupon)" style="padding:5px 8px;font-size:12px;">⚙</button>
            <button class="remove" data-id="${t.id}" title="Remove target">✕</button>
          </div>
        </div>`;
      }).join('')
    : state.targets.length
      ? '<div class="empty">No targets matching search.<br><span class="hint">Clear the search or active-only filter above to view all targets.</span></div>'
      : '<div class="empty">No targets acquired.<br><span class="hint">Paste a Flipkart product URL containing <code>?pid=</code>.</span></div>';
}

function renderSettings(){
  const map = {
    pincode: 'pincode', payment: 'paymentMode', quantity: 'quantity', poll: 'pollInterval',
    parallelism: 'parallelism', bank: 'bank', vpa: 'vpa', addressId: 'addressId',
    addressPincode: 'addressPincode', telegramToken: 'telegramToken', telegramChatId: 'telegramChatId',
    flipkartProxy: 'flipkartProxy', pollProxy: 'pollProxy', maxPrice: 'maxPrice'
  };
  for (const [id, key] of Object.entries(map)) $(id).value = state.settings[key] ?? '';
  for (const id of ['conditionalBuy', 'supercoins', 'gst', 'autoCoupon']) if ($(id)) $(id).checked = state.settings[id] === true;
  for (const id of ['notifyPlaced', 'notifyFailed']) $(id).checked = state.settings[id] !== false;
  if ($('sound')) $('sound').checked = state.settings.sound === true;
  validateFields();
}

function render(){
  renderCards();
  renderTargets();
  renderSettings();
  $('account-list').innerHTML = state.accounts.length
    ? state.accounts.map(a => {
        const hBadge = a.health === 'live'
          ? '<span class="pill-chip" style="border-color:rgba(16,185,129,0.5);color:#10b981;margin-left:6px;">LIVE</span>'
          : a.health === 'expired'
            ? '<span class="pill-chip" style="border-color:rgba(239,68,68,0.5);color:#ef4444;margin-left:6px;">EXPIRED</span>'
            : '';
        return `<div class="target">
        <div class="target-info">
          <div class="target-name">${escapeHtml(a.name)}${hBadge}</div>
          <div class="target-url">${a.cookies?.length || 0} cookies · ${a.lastWarmedAt ? `warmed ${Math.round((Date.now() - a.lastWarmedAt) / 60000)}m ago` : 'not warmed'}</div>
        </div>
        <button class="remove account-remove" data-id="${a.id}">REMOVE</button>
      </div>`;
      }).join('')
    : '<div class="empty">No saved accounts.<br><span class="hint">Use LOGIN VIA OTP for new sessions, or CAPTURE CURRENT to save the browser cookies you already have.</span></div>';

  renderLog();
  renderLanes();
}
function updateConditionalFields(){ const mode=$('payment').value; $('bank').closest('label').parentElement.hidden=mode!=='netbank'; $('vpa').closest('label').parentElement.hidden=mode!=='upi'; $('addressId').closest('label').parentElement.hidden=!['cod','upi','netbank','creditcard','emi'].includes(mode); if($('card-mgmt'))$('card-mgmt').hidden=mode!=='creditcard'; }
function last4(pan){const digits=String(pan||'').replace(/\D/g,'');return digits.length>=4?digits.slice(-4):digits;}
function normalizeExpiry(v){const digits=String(v||'').replace(/\D/g,'').slice(0,4);if(digits.length<3)return digits;return `${digits.slice(0,2)}/${digits.slice(2)}`;}
function detectNetwork(pan){const d=String(pan||'').replace(/\D/g,'');if(/^4/.test(d))return 'Visa';if(/^(5[1-5]|2[2-7])/.test(d))return 'Mastercard';if(/^3[47]/.test(d))return 'Amex';if(/^6(?:0|5)/.test(d))return 'RuPay';return '';}
function renderCards(){const list=$('cards-list');const sel=$('card-select');if(!list||!sel)return;const cards=state.cards||[];$('cards-count').textContent=cards.length;const opts=['<option value="">— none —</option>',...cards.map(c=>`<option value="${escapeHtml(c.id)}"${state.selectedCardId===c.id?' selected':''}>${escapeHtml(c.nickname||'Card')} · •••• ${escapeHtml(c.lastFour||'')}${c.network?` · ${escapeHtml(c.network)}`:''}</option>`)];sel.innerHTML=opts.join('');list.innerHTML=cards.length?cards.map(c=>`<div class="order"><div><strong>${escapeHtml(c.nickname||'Card')}</strong> · •••• ${escapeHtml(c.lastFour||'')}${c.network?` · ${escapeHtml(c.network)}`:''}</div><div>${escapeHtml(c.holderName||'')} · exp ${escapeHtml(c.expiry||'')}<button class="remove card-remove" data-id="${escapeHtml(c.id)}">REMOVE</button></div></div>`).join(''):'<div class="empty">No saved cards.<br><span class="hint">Add a card above. Number and CVV are stored encrypted; anyone with your Windows profile can decrypt them.</span></div>';}
function openCardForm(){$('card-form').hidden=false;['card-nickname','card-holder','card-number','card-expiry','card-cvv'].forEach(id=>{$(id).value='';});$('card-nickname').focus();}
function closeCardForm(){$('card-form').hidden=true;}
function validateFields(){
  const rules=[
    ['pincode',/^\d{6}$/],
    ['addressPincode',/^\d{6}$/],
    ['vpa',/^[\w.\-]{2,}@[a-z]{2,}$/i],
  ];
  for(const [id,re] of rules){const el=$(id);if(!el)continue;const val=el.value.trim();if(!val)delete el.dataset.valid;else el.dataset.valid=re.test(val)?'ok':'err';}
}
function eventMatchesFilter(e){if(logFilter!=='ALL'&&(e.kind||'info')!==logFilter)return false;if(logSearch&&!(e.text||'').toLowerCase().includes(logSearch))return false;return true;}
function decorateOrderRefs(text){return String(text).replace(/(OD\d{16,18})/g,'<span class="orderref" data-ref="$1">$1<button class="copyref" title="Copy order ref">📋</button></span>');}
function eventHtml(e){return `<div class="event" data-kind="${escapeHtml(e.kind||'info')}"><time>${new Date(e.at).toLocaleTimeString()}</time>${decorateOrderRefs(escapeHtml(e.text))}</div>`;}
function renderLog(){const events=(state.events||[]).filter(eventMatchesFilter);$('log').innerHTML=events.length?events.map(eventHtml).join(''):'<div class="empty">System idle.</div>';}
function appendEvent(e){state.events=[e,...(state.events||[])].slice(0,100);beep(e.kind);if(!eventMatchesFilter(e))return;const log=$('log');if(log.querySelector('.empty'))log.innerHTML='';const wasAtTop=log.scrollTop<=6;log.insertAdjacentHTML('afterbegin',eventHtml(e));while(log.childElementCount>100)log.lastElementChild.remove();if(wasAtTop)log.scrollTop=0;}
function fmtElapsed(ms){const s=Math.max(0,Math.floor(ms/1000));return s<60?`${s}s`:`${Math.floor(s/60)}m${s%60}s`;}
function fmtWhen(ts){const d=new Date(ts);return `${d.toLocaleDateString()} ${d.toLocaleTimeString()}`;}
function renderOrders(){const el=$('orders-list');if(!el)return;const orders=state.orders||[];$('orders-count').textContent=orders.length;el.innerHTML=orders.length?orders.map(o=>`<div class="order"><div><strong>${escapeHtml(o.orderRef||'—')}</strong> · ${escapeHtml(o.targetName||'')}</div><div>${escapeHtml(o.accountName||'')} · ${fmtWhen(o.at)}${o.grandTotal?` · ₹${escapeHtml(String(o.grandTotal))}`:''}</div></div>`).join(''):'<div class="empty">No orders yet.<br><span class="hint">Successful checkouts land here with their OD… reference.</span></div>';}
function renderPresets(){const el=$('presets-list');if(!el)return;const presets=state.presets||[];el.innerHTML=presets.length?presets.map(p=>`<div class="preset"><span>${escapeHtml(p.name)}</span><span><button class="load" data-load="${escapeHtml(p.name)}">LOAD</button> <button data-del="${escapeHtml(p.name)}">DELETE</button></span></div>`).join(''):'<div class="empty">No presets saved.<br><span class="hint">Save your current runtime settings as a preset for quick switching between drop configurations.</span></div>';}
function drawSparkline(values){const svg=$('latency-spark');if(!svg)return;if(!values||!values.length){svg.innerHTML='';return;}const w=120,h=24;const max=Math.max(...values,1);const step=values.length>1?w/(values.length-1):0;const points=values.map((v,i)=>`${(i*step).toFixed(1)},${(h-(v/max)*h).toFixed(1)}`).join(' ');const avg=values.reduce((a,b)=>a+b,0)/values.length;svg.innerHTML=`<polyline points="${points}"/>`;svg.setAttribute('title',`poll RTT last ${values.length} · avg ${Math.round(avg)}ms · max ${max}ms`);}
function renderLanes(){const el=$('lanes');if(!lanes.length){el.innerHTML='';stopLaneTicker();return;}const now=Date.now();el.innerHTML=lanes.map(l=>{const elapsed=l.startedAt?fmtElapsed(now-l.startedAt):'';const kindBadge=l.phase==='error'&&l.errorKind?`<span class="lane-kind" data-kind="${escapeHtml(l.errorKind)}">${escapeHtml(l.errorKind)}</span>`:'';return `<div class="lane" data-phase="${escapeHtml(l.phase)}"><span>${escapeHtml(l.label)}</span><span>${kindBadge}${escapeHtml(l.phase.toUpperCase())}${l.detail?` · ${escapeHtml(l.detail)}`:''}${elapsed?` · ${elapsed}`:''}</span></div>`;}).join('');startLaneTicker();}
function startLaneTicker(){if(laneTicker)return;const anyRunning=()=>lanes.some(l=>['queued','running','payment','upi'].includes(l.phase));if(!anyRunning())return;laneTicker=setInterval(()=>{if(!anyRunning()){stopLaneTicker();return;}renderLanes();},1000);}
function stopLaneTicker(){if(laneTicker){clearInterval(laneTicker);laneTicker=null;}}
async function save(){ state.settings={...state.settings,pincode:$('pincode').value.trim(),paymentMode:$('payment').value,quantity:Number($('quantity').value),pollInterval:Number($('poll').value),parallelism:Number($('parallelism').value),bank:$('bank').value.trim(),vpa:$('vpa').value.trim(),addressId:$('addressId').value.trim(),addressPincode:$('addressPincode').value.trim(),conditionalBuy:$('conditionalBuy').checked,supercoins:$('supercoins').checked,gst:$('gst').checked,autoCoupon:$('autoCoupon')?.checked===true,telegramToken:$('telegramToken').value.trim(),telegramChatId:$('telegramChatId').value.trim(),notifyPlaced:$('notifyPlaced').checked,notifyFailed:$('notifyFailed').checked,sound:$('sound')?.checked===true,flipkartProxy:$('flipkartProxy')?.value.trim()||'',pollProxy:$('pollProxy')?.value.trim()||'',maxPrice:Number($('maxPrice')?.value)||0}; await window.snipe.saveState(state); validateFields();}
$('add').onclick=async()=>{try{const t=productFromUrl($('url').value.trim());state.targets.push(t);$('url').value='';$('error').textContent='';await window.snipe.saveState(state);renderTargets();toast(`Target added: ${t.name}`);}catch(e){$('error').textContent=e.message;}};
$('url').onkeydown=e=>{if(e.key==='Enter')$('add').click()};

let editingTargetId = null;
function triToSelect(val) { return val === true ? 'on' : val === false ? 'off' : 'inherit'; }
function selectToTri(val) { return val === 'on' ? true : val === 'off' ? false : null; }
function openTargetConfigModal(targetId) {
  const t = (state?.targets || []).find(x => x.id === targetId);
  if (!t || !$('target-config-modal')) return;
  editingTargetId = targetId;
  $('tc-title').textContent = `${t.name || t.productId} · PID ${t.productId || ''}`;
  $('tc-payment').value = t.paymentMode || '';
  const cards = state.cards || [];
  $('tc-card').innerHTML = ['<option value="">— Inherit Global Card —</option>', ...cards.map(c =>
    `<option value="${escapeHtml(c.id)}"${t.cardId === c.id ? ' selected' : ''}>${escapeHtml(c.nickname || 'Card')} · •••• ${escapeHtml(c.lastFour || '')}</option>`
  )].join('');
  $('tc-qty').value = t.quantity || '';
  $('tc-maxqty').value = t.maxQty || '';
  $('tc-maxprice').value = t.maxPrice || '';
  $('tc-pincode').value = t.pincode || '';
  $('tc-bank').value = t.bank || '';
  $('tc-vpa').value = t.vpa || '';
  $('tc-addressId').value = t.addressId || '';
  $('tc-supercoins').value = triToSelect(t.supercoins);
  $('tc-gst').value = triToSelect(t.gst);
  $('tc-autocoupon').value = triToSelect(t.autoCoupon);
  $('tc-couponcode').value = t.couponCode || '';
  $('tc-bought-label').textContent = `Bought so far: ${Number(t.boughtQty) || 0}${Number(t.maxQty) > 0 ? ` / ${Number(t.maxQty)}` : ''}`;
  $('target-config-modal').style.display = 'flex';
}
function closeTargetConfigModal() {
  if ($('target-config-modal')) $('target-config-modal').style.display = 'none';
  editingTargetId = null;
}
if ($('tc-close')) $('tc-close').onclick = closeTargetConfigModal;
if ($('tc-backdrop')) $('tc-backdrop').onclick = closeTargetConfigModal;
if ($('tc-reset-bought')) {
  $('tc-reset-bought').onclick = async () => {
    const t = (state?.targets || []).find(x => x.id === editingTargetId);
    if (!t) return;
    t.boughtQty = 0;
    $('tc-bought-label').textContent = `Bought so far: 0${Number(t.maxQty) > 0 ? ` / ${Number(t.maxQty)}` : ''}`;
    await window.snipe.saveState(state);
    renderTargets();
    toast('Bought counter reset to 0');
  };
}
if ($('tc-clear')) {
  $('tc-clear').onclick = async () => {
    const t = (state?.targets || []).find(x => x.id === editingTargetId);
    if (!t) return;
    delete t.paymentMode; delete t.cardId; delete t.quantity; delete t.maxQty;
    delete t.pincode; delete t.bank; delete t.vpa; delete t.addressId;
    delete t.supercoins; delete t.gst; delete t.autoCoupon; delete t.couponCode;
    await window.snipe.saveState(state);
    renderTargets();
    closeTargetConfigModal();
    toast(`Reset ${t.name} to global defaults`);
  };
}
if ($('tc-save')) {
  $('tc-save').onclick = async () => {
    const t = (state?.targets || []).find(x => x.id === editingTargetId);
    if (!t) return;
    const pay = $('tc-payment').value.trim();
    const cardId = $('tc-card').value.trim();
    const qty = Number($('tc-qty').value) || 0;
    const maxQty = Number($('tc-maxqty').value) || 0;
    const maxPrice = Number($('tc-maxprice').value) || 0;
    const pin = $('tc-pincode').value.trim();
    const bank = $('tc-bank').value.trim();
    const vpa = $('tc-vpa').value.trim();
    const addrId = $('tc-addressId').value.trim();
    const sc = selectToTri($('tc-supercoins').value);
    const gst = selectToTri($('tc-gst').value);
    const ac = selectToTri($('tc-autocoupon').value);
    const cc = $('tc-couponcode').value.trim();

    if (pay) t.paymentMode = pay; else delete t.paymentMode;
    if (cardId) t.cardId = cardId; else delete t.cardId;
    if (qty > 0) t.quantity = Math.min(10, qty); else delete t.quantity;
    if (maxQty > 0) t.maxQty = maxQty; else delete t.maxQty;
    t.maxPrice = maxPrice > 0 ? maxPrice : null;
    if (/^\d{6}$/.test(pin)) t.pincode = pin; else delete t.pincode;
    if (bank) t.bank = bank; else delete t.bank;
    if (vpa) t.vpa = vpa; else delete t.vpa;
    if (addrId) t.addressId = addrId; else delete t.addressId;
    if (sc !== null) t.supercoins = sc; else delete t.supercoins;
    if (gst !== null) t.gst = gst; else delete t.gst;
    if (ac !== null) t.autoCoupon = ac; else delete t.autoCoupon;
    if (cc) t.couponCode = cc; else delete t.couponCode;

    await window.snipe.saveState(state);
    renderTargets();
    closeTargetConfigModal();
    toast(`Saved config for ${t.name}`);
  };
}

$('target-list').onclick=async e=>{
  if(e.target.classList.contains('target-cfg-btn')){
    openTargetConfigModal(e.target.dataset.id);
    return;
  }
  if(e.target.classList.contains('remove')){
    state.targets=state.targets.filter(t=>t.id!==e.target.dataset.id);
    await window.snipe.saveState(state);
    renderTargets();
  }
};
$('target-list').addEventListener('change', async e => {
  if (e.target.classList.contains('target-toggle')) {
    const id = e.target.dataset.id;
    const t = state.targets.find(x => x.id === id);
    if (t) {
      t.active = e.target.checked;
      const card = e.target.closest('.target');
      if (card) {
        card.classList.toggle('standby', !t.active);
        const badge = card.querySelector('.target-badge');
        if (badge) {
          badge.className = `target-badge ${t.active ? 'active' : 'standby'}`;
          badge.textContent = t.active ? 'ACTIVE' : 'STANDBY';
        }
      }
      const activeCount = state.targets.filter(x => x.active !== false).length;
      $('target-count').textContent = `${activeCount} / ${state.targets.length} ACTIVE`;
      await window.snipe.saveState(state);
    }
  } else if (e.target.classList.contains('target-maxprice')) {
    const id = e.target.dataset.id;
    const t = state.targets.find(x => x.id === id);
    if (t) {
      const val = Number(e.target.value) || 0;
      t.maxPrice = val > 0 ? val : null;
      await window.snipe.saveState(state);
      const card = e.target.closest('.target');
      if (card) {
        const sub = card.querySelector('.target-url');
        if (sub) sub.innerHTML = targetSubline(t);
      }
      const armedCount = state.targets.filter(x => x.maxPrice && x.maxPrice > 0).length;
      if ($('stat-armed')) $('stat-armed').textContent = armedCount;
    }
  }
});
let searchDebounceTimer = null;
if ($('target-search')) {
  $('target-search').addEventListener('input', e => {
    targetSearch = e.target.value;
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(renderTargets, 60);
  });
}
if ($('targets-select-all')) $('targets-select-all').onclick = async () => { state.targets.forEach(t => t.active = true); await window.snipe.saveState(state); renderTargets(); toast('All targets active'); };
if ($('targets-deselect-all')) $('targets-deselect-all').onclick = async () => { state.targets.forEach(t => t.active = false); await window.snipe.saveState(state); renderTargets(); toast('All targets set to standby'); };
if ($('targets-active-filter')) $('targets-active-filter').onclick = () => { activeFilterOnly = !activeFilterOnly; $('targets-active-filter').classList.toggle('active', activeFilterOnly); $('targets-active-filter').textContent = activeFilterOnly ? 'ACTIVE (FILTERED)' : 'ACTIVE ONLY'; renderTargets(); };
if ($('use-warp-btn')) {
  $('use-warp-btn').onclick = async () => {
    $('pollProxy').value = 'socks5h://127.0.0.1:40000';
    await save();
    toast('Cloudflare WARP proxy configured');
    if ($('test-proxy-btn')) $('test-proxy-btn').click();
  };
}
if ($('rotate-warp-btn')) {
  $('rotate-warp-btn').onclick = async () => {
    const btn = $('rotate-warp-btn');
    const st = $('proxy-status');
    btn.disabled = true;
    st.textContent = 'Rotating Cloudflare WARP IP…';
    st.style.color = 'var(--muted)';
    try {
      const res = await window.snipe.rotateWarp();
      if (res && res.ok) {
        st.textContent = 'WARP rotated. Re-testing IP…';
        setTimeout(() => {
          if ($('test-proxy-btn')) $('test-proxy-btn').click();
        }, 3000);
      } else {
        st.textContent = `✖ WARP rotation failed: ${res?.error || 'Check service'}`;
        st.style.color = 'var(--err)';
      }
    } catch (err) {
      st.textContent = `✖ ${err.message}`;
      st.style.color = 'var(--err)';
    } finally {
      btn.disabled = false;
    }
  };
}
if ($('test-proxy-btn')) {
  $('test-proxy-btn').onclick = async () => {
    const proxy = $('pollProxy').value.trim();
    const btn = $('test-proxy-btn');
    const st = $('proxy-status');
    if (!proxy) { st.textContent = 'Enter a proxy URL first.'; st.style.color = 'var(--err)'; return; }
    btn.disabled = true;
    st.textContent = 'Testing residential proxy…';
    st.style.color = 'var(--muted)';
    try {
      const res = await window.snipe.testProxy(proxy);
      if (res.ok) {
        st.textContent = `✓ IP: ${res.ip} · ${res.latencyMs}ms (Akamai Rome ready)`;
        st.style.color = 'var(--ok)';
      } else {
        st.textContent = `✗ Failed: ${res.error || 'Connection error'}`;
        st.style.color = 'var(--err)';
      }
    } catch (err) {
      st.textContent = `✗ ${err.message}`;
      st.style.color = 'var(--err)';
    } finally {
      btn.disabled = false;
    }
  };
}
if ($('align-address-btn')) {
  $('align-address-btn').onclick = async () => {
    const btn = $('align-address-btn');
    const st = $('align-status');
    btn.disabled = true;
    st.textContent = 'Aligning default address across accounts…';
    st.style.color = 'var(--muted)';
    try {
      const res = await window.snipe.alignAddresses();
      if (res.ok) {
        const okCount = (res.results || []).filter(r => r.ok).length;
        st.textContent = `✓ Aligned ${okCount}/${res.results?.length || 0} accounts to default address`;
        st.style.color = 'var(--ok)';
      } else {
        st.textContent = `✗ ${res.error || 'Address alignment failed'}`;
        st.style.color = 'var(--err)';
      }
    } catch (err) {
      st.textContent = `✗ ${err.message}`;
      st.style.color = 'var(--err)';
    } finally {
      btn.disabled = false;
    }
  };
}
['pincode','payment','quantity','poll','parallelism','bank','vpa','addressId','addressPincode','conditionalBuy','supercoins','gst','autoCoupon','telegramToken','telegramChatId','notifyPlaced','notifyFailed','flipkartProxy','pollProxy','maxPrice'].forEach(id=>{if($(id))$(id).addEventListener('change',save);});
['pincode','vpa','addressPincode'].forEach(id=>$(id).addEventListener('input',validateFields));
$('payment').addEventListener('change',updateConditionalFields);
if($('add-card-btn'))$('add-card-btn').onclick=openCardForm;
if($('card-cancel'))$('card-cancel').onclick=closeCardForm;
if($('card-number'))$('card-number').addEventListener('input',e=>{const digits=e.target.value.replace(/\D/g,'').slice(0,19);e.target.value=digits.replace(/(\d{4})(?=\d)/g,'$1 ').trim();});
if($('card-expiry'))$('card-expiry').addEventListener('input',e=>{e.target.value=normalizeExpiry(e.target.value);});
if($('card-cvv'))$('card-cvv').addEventListener('input',e=>{e.target.value=e.target.value.replace(/\D/g,'').slice(0,4);});
if($('card-save'))$('card-save').onclick=async()=>{
  const nickname=$('card-nickname').value.trim();
  const holderName=$('card-holder').value.trim();
  const number=$('card-number').value.replace(/\s+/g,'');
  const expiry=$('card-expiry').value.trim();
  const cvv=$('card-cvv').value.trim();
  if(!nickname){toast('Nickname required','err');return;}
  if(!/^\d{13,19}$/.test(number)){toast('Card number must be 13–19 digits','err');return;}
  if(!/^\d{2}\/\d{2}$/.test(expiry)){toast('Expiry must be MM/YY','err');return;}
  if(!/^\d{3,4}$/.test(cvv)){toast('CVV must be 3 or 4 digits','err');return;}
  const id=`card_${Date.now()}`;
  const network=detectNetwork(number);
  const card={id,nickname,holderName,number,expiry,cvv,network,lastFour:last4(number),savedAt:Date.now()};
  state.cards=[...(state.cards||[]),card];
  if(!state.selectedCardId)state.selectedCardId=id;
  await window.snipe.saveState(state);
  closeCardForm();
  renderCards();
  toast(`Card saved: ${nickname} ····${card.lastFour}`);
};
if($('card-select'))$('card-select').onchange=async e=>{state.selectedCardId=e.target.value||null;await window.snipe.saveState(state);};
if($('cards-list'))$('cards-list').addEventListener('click',async e=>{
  if(!e.target.classList.contains('card-remove'))return;
  const id=e.target.dataset.id;
  state.cards=(state.cards||[]).filter(c=>c.id!==id);
  if(state.selectedCardId===id)state.selectedCardId=null;
  await window.snipe.saveState(state);
  renderCards();
});
function upsertAccountInState(source, cookies, rawName) {
  const cleanName = String(rawName || '').trim();
  const norm = cleanName.toLowerCase();
  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const existingIdx = (state.accounts || []).findIndex((a) => String(a?.name || '').trim().toLowerCase() === norm);
  if (existingIdx >= 0) {
    const prev = state.accounts[existingIdx];
    state.accounts[existingIdx] = {
      ...prev,
      name: cleanName,
      source,
      cookies,
      capturedAt: nowMs,
      updatedAt: nowSec,
    };
    return { updated: true, account: state.accounts[existingIdx] };
  }
  const acct = {
    id: `acct_${nowMs}_${Math.random().toString(36).slice(2, 10)}`,
    name: cleanName,
    source,
    cookies,
    capturedAt: nowMs,
    updatedAt: nowSec,
  };
  state.accounts.push(acct);
  return { updated: false, account: acct };
}
async function addCapturedAccount(source,cookies,name){const cleanName=String(name||'').trim();if(!cleanName){$('error').textContent='Enter an account nickname.';return false}const {updated}=upsertAccountInState(source,cookies,cleanName);await window.snipe.saveState(state);render();toast(`Account ${updated?'updated':'saved'}: ${cleanName}`);return true;}
let accountCaptureSource='current';
function openAccountForm(source){accountCaptureSource=source;$('account-form').hidden=false;$('cookie-header-field').hidden=source!=='paste';$('account-nickname').value='';$('account-cookie-header').value='';$('account-nickname').focus();}
function closeAccountForm(){$('account-form').hidden=true;$('account-nickname').value='';$('account-cookie-header').value='';}
$('capture-account').onclick=()=>openAccountForm('current');
$('paste-account').onclick=()=>openAccountForm('paste');
if($('warm-accounts-btn')){$('warm-accounts-btn').onclick=async()=>{const btn=$('warm-accounts-btn');const status=$('warm-status');if(!state.accounts?.length){status.textContent='No saved accounts to warm.';status.style.color='var(--err)';return;}btn.disabled=true;status.style.color='var(--ok)';status.textContent=`Checking & warming ${state.accounts.length} account${state.accounts.length===1?'':'s'}…`;const r=await window.snipe.warmAccounts();btn.disabled=false;if(!r?.ok){status.textContent=r?.error||'Warm failed.';status.style.color='var(--err)';return;}const live=r.liveCount??r.results?.filter(x=>x.ok).length??0;const exp=r.expiredCount??0;status.textContent=`✓ ${live} LIVE · ${exp} EXPIRED`;status.style.color=exp>0?'var(--accent)':'var(--ok)';const st=await window.snipe.getState();state.accounts=st.accounts||[];render();setTimeout(()=>{status.textContent='';},8000);};};
if($('import-fksuite-cloud-btn')){$('import-fksuite-cloud-btn').onclick=async()=>{const btn=$('import-fksuite-cloud-btn');const status=$('warm-status');btn.disabled=true;status.style.color='var(--accent)';status.textContent='Decrypting & importing accounts from TheFkSuite Cloud…';try{const r=await window.snipe.importFromTheFkSuite();if(!r?.ok){status.textContent=`✗ ${r?.error||'Import failed.'}`;status.style.color='var(--err)';toast(r?.error||'TheFkSuite import failed','err');return;}const st=await window.snipe.getState();state.accounts=st.accounts||[];render();const msg=`✓ TheFkSuite Sync: +${r.added} added · ${r.updated} refreshed · ${r.unchanged} unchanged (${r.totalSnipeAccounts} total)`;status.textContent=msg;status.style.color='var(--ok)';toast(msg);setTimeout(()=>{status.textContent='';},10000);}catch(e){status.textContent=`✗ ${e.message||e}`;status.style.color='var(--err)';}finally{btn.disabled=false;}};};
if($('check-plus-btn')){
  let _plusResults=null;
  const TIER_COLOR={'Normal':'var(--muted,#888)','Plus':'#2a55e5','Gold':'#b8860b','Black':'#333','Expired':'var(--err)'};
  $('check-plus-btn').onclick=async()=>{
    const btn=$('check-plus-btn');const wrap=$('plus-results-wrap');const summary=$('plus-results-summary');const table=$('plus-results-table');
    if(!state.accounts?.length){toast('No saved accounts.','err');return;}
    btn.disabled=true;summary.textContent=`Checking ${state.accounts.length} accounts…`;wrap.hidden=false;table.innerHTML='';
    const r=await window.snipe.checkPlusTiers();
    btn.disabled=false;
    if(!r?.ok){summary.textContent=r?.error||'Check failed.';return;}
    _plusResults=r.results||[];
    const counts={};
    _plusResults.forEach(x=>{counts[x.tier]=(counts[x.tier]||0)+1;});
    summary.textContent=Object.entries(counts).map(([t,n])=>`${t}: ${n}`).join('  ·  ');
    table.innerHTML=_plusResults.map(x=>`<div style="display:flex;gap:12px;padding:2px 0;border-bottom:1px solid #222"><span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${escapeHtml(x.name)}</span><span style="color:${TIER_COLOR[x.tier]||'#fff'};font-weight:bold;min-width:60px">${escapeHtml(x.tier)}</span></div>`).join('');
  };
  if($('plus-csv-btn'))$('plus-csv-btn').onclick=()=>{
    if(!_plusResults?.length)return;
    const csv='Account Name,Tier\n'+_plusResults.map(x=>`"${x.name.replace(/"/g,'""')}","${x.tier}"`).join('\n');
    const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.download='flipkart_plus_tiers.csv';a.click();
  };
}
$('cancel-account').onclick=closeAccountForm;
$('save-account').onclick=async()=>{const name=$('account-nickname').value.trim();if(!name){$('error').textContent='Enter an account nickname.';return}$('save-account').disabled=true;let result;if(accountCaptureSource==='current')result=await window.snipe.captureCurrentAccount();else result=await window.snipe.parseAccountCookies($('account-cookie-header').value.trim());$('save-account').disabled=false;if(!result?.ok){$('error').textContent=result?.error||'Account capture failed.';return}if(await addCapturedAccount(accountCaptureSource==='current'?'electron-session':'cookie-header',result.cookies,name))closeAccountForm();};
let loginRequestId=null;
function loginStatus(text,kind='info'){$('login-status').textContent=text||'';$('login-status').dataset.kind=kind;}
function resetLogin(){window.snipe.cancelLogin().catch(()=>{});$('login-form').hidden=true;$('login-nickname').value='';$('login-phone').value='';$('login-otp').value='';$('otp-step').hidden=true;loginRequestId=null;loginStatus('');}
// ── Batch OTP login ──────────────────────────────────────────────────────────
let batchItems=[];
function parseBatchIdentifiers(raw){
  return raw.split('\n').map(line=>line.trim()).filter(Boolean).map((line,i)=>{
    const colonIdx=line.indexOf(':');
    let nickname,identifier;
    if(colonIdx>0&&colonIdx<line.length-1){nickname=line.slice(0,colonIdx).trim();identifier=line.slice(colonIdx+1).trim();}
    else{nickname=`Account ${i+1}`;identifier=line;}
    return{id:crypto.randomUUID(),nickname,identifier,requestId:null,status:'pending',error:null};
  });
}
function renderBatchGrid(){
  $('batch-grid').innerHTML=batchItems.map(item=>`
    <div class="batch-row" data-id="${item.id}">
      <span class="identifier" title="${escapeHtml(item.identifier)}">${escapeHtml(item.identifier)}</span>
      <input class="batch-nickname" data-id="${item.id}" value="${escapeHtml(item.nickname)}" placeholder="Nickname" maxlength="24">
      <input class="batch-otp" data-id="${item.id}" inputmode="numeric" maxlength="8" placeholder="${item.status==='ok'?'✓ saved':item.requestId?'Enter OTP':'—'}" ${!item.requestId||item.status==='ok'||item.status==='skip'?'disabled':''}>
      <span class="batch-row-status ${item.status}">${item.status==='ok'?'SAVED':item.status==='skip'?'NO ACCT':item.status==='err'?escapeHtml(item.error||'ERR'):'OTP SENT'}</span>
    </div>`).join('');
}
let _imapPollTimer=null;
function stopImapPoll(){if(_imapPollTimer){clearInterval(_imapPollTimer);_imapPollTimer=null;}if($('imap-poll-bar'))$('imap-poll-bar').hidden=true;}
async function doImapFetch(){
  const emailIds=batchItems.filter(i=>i.status==='pending'&&i.requestId&&/^[^@]+@[^@]+\.[^@]+$/.test(i.identifier)).map(i=>i.identifier.toLowerCase());
  if(!emailIds.length){stopImapPoll();return;}
  if($('imap-poll-bar')){$('imap-poll-bar').hidden=false;$('imap-poll-bar').textContent='Polling inbox…';}
  const r=await window.snipe.imapFetchOtps(emailIds);
  if(!r?.ok){if($('imap-poll-bar'))$('imap-poll-bar').textContent=`Inbox error: ${r?.error||'unknown'}`;return;}
  let filled=0;
  for(const[email,otp] of Object.entries(r.otps||{})){
    const item=batchItems.find(i=>i.identifier.toLowerCase()===email);
    const input=item?document.querySelector(`.batch-otp[data-id="${item.id}"]`):null;
    if(input&&!input.value){input.value=otp;input.style.borderColor='var(--ok)';filled++;}
  }
  const pending=batchItems.filter(i=>i.status==='pending'&&i.requestId).length;
  if($('imap-poll-bar'))$('imap-poll-bar').textContent=`Inbox polled · ${filled} auto-filled · ${pending} pending`;
  if(!pending)stopImapPoll();
}
function startImapPoll(){stopImapPoll();doImapFetch();_imapPollTimer=setInterval(doImapFetch,6000);setTimeout(stopImapPoll,5*60*1000);}
function loadImapFields(){if($('imap-host'))$('imap-host').value=state.settings.imapHost||'imap.hostinger.com';if($('imap-port'))$('imap-port').value=state.settings.imapPort||993;if($('imap-user'))$('imap-user').value=state.settings.imapUser||'';if($('imap-password'))$('imap-password').value=state.settings.imapPassword?'••••••••':'';}
$('imap-save-btn')?.addEventListener('click',async()=>{state.settings.imapHost=$('imap-host').value.trim();state.settings.imapPort=Number($('imap-port').value)||993;state.settings.imapUser=$('imap-user').value.trim();const pw=$('imap-password').value;if(pw&&pw!=='••••••••')state.settings.imapPassword=pw;await window.snipe.saveState(state);$('imap-config-status').textContent='Saved.';$('imap-config-status').style.color='var(--ok)';setTimeout(()=>{$('imap-config-status').textContent='';$('imap-config-status').style.color='';},2000);});
$('imap-test-btn')?.addEventListener('click',async()=>{state.settings.imapHost=$('imap-host').value.trim();state.settings.imapPort=Number($('imap-port').value)||993;state.settings.imapUser=$('imap-user').value.trim();const pw=$('imap-password').value;if(pw&&pw!=='••••••••')state.settings.imapPassword=pw;$('imap-test-btn').disabled=true;$('imap-config-status').textContent='Connecting…';$('imap-config-status').style.color='';const r=await window.snipe.imapTest();$('imap-test-btn').disabled=false;$('imap-config-status').textContent=r.ok?'Connected ✓':r.error||'Failed';$('imap-config-status').style.color=r.ok?'var(--ok)':'var(--err)';});
function resetBatch(){stopImapPoll();batchItems=[];$('batch-login-form').hidden=true;$('batch-step-1').hidden=false;$('batch-step-2').hidden=true;$('batch-identifiers').value='';$('batch-status').textContent='';$('batch-verify-status').textContent='';}
$('batch-login-btn').onclick=()=>{resetBatch();loadImapFields();$('batch-login-form').hidden=false;$('batch-identifiers').focus();};
$('batch-cancel-btn').onclick=resetBatch;
$('batch-back-btn').onclick=()=>{$('batch-step-2').hidden=true;$('batch-step-1').hidden=false;};
$('batch-send-btn').onclick=async()=>{
  const raw=$('batch-identifiers').value.trim();
  if(!raw){$('batch-status').textContent='Paste at least one phone or email.';return;}
  batchItems=parseBatchIdentifiers(raw);
  if(!batchItems.length){$('batch-status').textContent='No valid identifiers found.';return;}
  $('batch-send-btn').disabled=true;
  $('batch-status').textContent=`Sending ${batchItems.length} OTP${batchItems.length===1?'':'s'}…`;
  const results=await window.snipe.batchSendOtp(batchItems.map(i=>({id:i.id,identifier:i.identifier,nickname:i.nickname})));
  $('batch-send-btn').disabled=false;
  results.forEach(r=>{const item=batchItems.find(i=>i.id===r.id);if(!item)return;if(r.ok){item.requestId=r.requestId;item.status='pending';}else if(r.skipped){item.status='skip';}else{item.status='err';item.error=r.error||'failed';}});
  const sent=results.filter(r=>r.ok).length;
  const skipped=results.filter(r=>r.skipped).length;
  const failed=results.filter(r=>!r.ok&&!r.skipped).length;
  $('batch-summary').textContent=`${sent} OTP${sent===1?'':'s'} sent${skipped?` · ${skipped} skipped (no account)`:''}${failed?` · ${failed} failed`:''} · fill in OTPs then click VERIFY ALL`;
  $('batch-status').textContent='';
  $('batch-step-1').hidden=true;$('batch-step-2').hidden=false;
  renderBatchGrid();
  if(sent&&state.settings.imapHost&&state.settings.imapUser&&state.settings.imapPassword)startImapPoll();
};
$('batch-verify-btn').onclick=async()=>{
  const pending=batchItems.filter(i=>i.requestId&&i.status==='pending');
  if(!pending.length){$('batch-verify-status').textContent='No pending accounts to verify.';return;}
  const otpInputs=document.querySelectorAll('.batch-otp');
  const verifications=[];
  otpInputs.forEach(input=>{const id=input.dataset.id;const item=batchItems.find(i=>i.id===id);if(!item||item.status==='ok')return;const otp=input.value.trim();if(otp)verifications.push({id,otp});});
  if(!verifications.length){$('batch-verify-status').textContent='Enter at least one OTP first.';return;}
  $('batch-verify-btn').disabled=true;
  $('batch-verify-status').textContent=`Verifying ${verifications.length} OTP${verifications.length===1?'':'s'}…`;
  const results=await window.snipe.batchVerifyOtp(verifications);
  $('batch-verify-btn').disabled=false;
  let saved=0;
  for(const r of results){
    const item=batchItems.find(i=>i.id===r.id);if(!item)continue;
    if(r.ok){
      const nicknameEl=document.querySelector(`.batch-nickname[data-id="${r.id}"]`);
      const nickname=(nicknameEl?.value||'').trim()||item.nickname||`Account ${state.accounts.length+1}`;
      upsertAccountInState('batch-otp',r.cookies,nickname);
      item.status='ok';saved++;
    }else{item.status='err';item.error=r.error||'failed';}
  }
  if(saved)await window.snipe.saveState(state);
  renderBatchGrid();
  $('batch-verify-status').textContent=`${saved} account${saved===1?'':'s'} saved.${results.filter(r=>!r.ok).length?` ${results.filter(r=>!r.ok).length} failed — fix OTP and retry.`:''}`;
  if(saved)render();
  if(batchItems.every(i=>i.status==='ok'))setTimeout(resetBatch,1500);
};
$('login-account').onclick=()=>{resetLogin();$('login-form').hidden=false;$('login-nickname').focus();};
$('cancel-login').onclick=resetLogin;
$('send-otp').onclick=async()=>{const phone=$('login-phone').value.trim();if(!phone){loginStatus('Enter a mobile or email first.','err');return}$('send-otp').disabled=true;loginStatus('Sending OTP…');const result=await window.snipe.sendLoginOtp(phone);$('send-otp').disabled=false;if(!result?.ok){loginStatus(result?.error||'Send OTP failed.','err');return}loginRequestId=result.requestId;$('otp-step').hidden=false;loginStatus(`OTP sent${result.emailMask?` to ${result.emailMask}`:result.smsServers?' by SMS':''}.`,'ok');$('login-otp').focus();};
$('resend-otp').onclick=()=>$('send-otp').click();
$('verify-otp').onclick=async()=>{const otp=$('login-otp').value.trim();if(!loginRequestId)return loginStatus('Send OTP first.','err');if(!otp)return loginStatus('Enter the OTP.','err');$('verify-otp').disabled=true;loginStatus('Verifying…');const result=await window.snipe.verifyLoginOtp({phone:$('login-phone').value.trim(),otp,requestId:loginRequestId});$('verify-otp').disabled=false;if(!result?.ok){loginStatus(result?.error||'Login failed.','err');return}const nickname=$('login-nickname').value.trim()||`Account ${state.accounts.length+1}`;await addCapturedAccount('login',result.cookies,nickname);loginStatus(`Logged in · ${result.cookieCount} cookies · saved`,'ok');setTimeout(resetLogin,1200);};
$('login-phone').onkeydown=e=>{if(e.key==='Enter')$('send-otp').click()};
$('login-otp').onkeydown=e=>{if(e.key==='Enter')$('verify-otp').click()};
$('account-list').onclick=async e=>{if(e.target.classList.contains('account-remove')){state.accounts=state.accounts.filter(a=>a.id!==e.target.dataset.id);await window.snipe.saveState(state);render();}};
$('push-address-btn').onclick=()=>{$('address-form').hidden=false;$('addr-name').focus();};
$('addr-cancel').onclick=()=>{$('address-form').hidden=true;$('addr-status').textContent='';};
$('addr-submit').onclick=async()=>{
  const addressData={name:$('addr-name').value.trim(),phone:$('addr-phone').value.trim(),addressLine1:$('addr-line1').value.trim(),addressLine2:$('addr-line2').value.trim(),city:$('addr-city').value.trim(),state:$('addr-state').value.trim(),pincode:$('addr-pincode').value.trim(),locationTypeTag:$('addr-type').value};
  if(!addressData.name||!addressData.phone||!addressData.addressLine1||!addressData.city||!addressData.state||!addressData.pincode){$('addr-status').textContent='Fill all required fields.';return;}
  if(!/^\d{10}$/.test(addressData.phone)){$('addr-status').textContent='Phone must be 10 digits (no +91).';return;}
  if(!/^\d{6}$/.test(addressData.pincode)){$('addr-status').textContent='Pincode must be 6 digits.';return;}
  if(!state.accounts.length){$('addr-status').textContent='No saved accounts.';return;}
  $('addr-submit').disabled=true;
  $('addr-status').textContent=`Pushing to ${state.accounts.length} account${state.accounts.length===1?'':'s'}…`;
  const result=await window.snipe.pushAddressToAll(addressData);
  $('addr-submit').disabled=false;
  if(!result?.ok){$('addr-status').textContent=result?.error||'Failed.';return;}
  const ok=result.results.filter(r=>r.ok).length;
  const fail=result.results.filter(r=>!r.ok).length;
  $('addr-status').textContent=`Done: ${ok} added${fail?`, ${fail} failed`:'.'}`;
  toast(`Address pushed to ${ok}/${result.results.length} account${result.results.length===1?'':'s'}`);
};
$('addr-reset-submit').onclick=async()=>{
  const addressData={name:$('addr-name').value.trim(),phone:$('addr-phone').value.trim(),addressLine1:$('addr-line1').value.trim(),addressLine2:$('addr-line2').value.trim(),city:$('addr-city').value.trim(),state:$('addr-state').value.trim(),pincode:$('addr-pincode').value.trim(),locationTypeTag:$('addr-type').value};
  if(!addressData.name||!addressData.phone||!addressData.addressLine1||!addressData.city||!addressData.state||!addressData.pincode){$('addr-status').textContent='Fill all required fields.';return;}
  if(!/^\d{10}$/.test(addressData.phone)){$('addr-status').textContent='Phone must be 10 digits (no +91).';return;}
  if(!/^\d{6}$/.test(addressData.pincode)){$('addr-status').textContent='Pincode must be 6 digits.';return;}
  if(!state.accounts.length){$('addr-status').textContent='No saved accounts.';return;}
  $('addr-reset-submit').disabled=true;
  $('addr-status').textContent=`Resetting addresses on ${state.accounts.length} account${state.accounts.length===1?'':'s'}…`;
  const result=await window.snipe.resetAddressAll(addressData);
  $('addr-reset-submit').disabled=false;
  if(!result?.ok){$('addr-status').textContent=result?.error||'Failed.';return;}
  const ok=result.results.filter(r=>r.ok).length;
  const fail=result.results.filter(r=>!r.ok).length;
  const totalDeleted=result.results.reduce((s,r)=>s+(r.deleted||0),0);
  $('addr-status').textContent=`Done: ${totalDeleted} old addresses removed, ${ok} new added${fail?`, ${fail} failed`:'.'}`;
  toast(`Addresses reset on ${ok}/${result.results.length} account${result.results.length===1?'':'s'}`);
};
$('import-data').onclick=async()=>{const result=await window.snipe.importExtensionData();if(result?.ok){state=result.state;state.settings={...defaults.settings,...state.settings};render();toast('Extension data imported');}else if(result?.error)$('error').textContent=result.error;};
$('export-data').onclick=async()=>{const result=await window.snipe.exportDesktopData();if(result?.ok)toast(`Backup saved: ${result.path}`);else if(result?.error)$('error').textContent=result.error;};
document.querySelectorAll('.log-filters button').forEach(btn=>{btn.addEventListener('click',()=>{logFilter=btn.dataset.filter;document.querySelectorAll('.log-filters button').forEach(b=>b.classList.toggle('active',b===btn));renderLog();});});
function switchTab(name){document.querySelectorAll('.tab').forEach(b=>b.classList.toggle('active',b.dataset.tab===name));document.querySelectorAll('[data-tab-panel]').forEach(p=>{p.hidden=p.dataset.tabPanel!==name;});if(name==='orders')renderOrders();if(name==='presets')renderPresets();}
document.querySelectorAll('.tab').forEach(btn=>btn.addEventListener('click',()=>switchTab(btn.dataset.tab)));
$('log-search')?.addEventListener('input',e=>{logSearch=e.target.value.trim().toLowerCase();renderLog();});
const PRESET_KEYS=['pincode','paymentMode','quantity','pollInterval','parallelism','bank','vpa','addressId','addressPincode','conditionalBuy','supercoins','gst','sound'];
function extractPresetSettings(){const out={};for(const k of PRESET_KEYS)out[k]=state.settings[k];return out;}
$('save-preset')?.addEventListener('click',async()=>{const name=$('preset-name').value.trim();if(!name){toast('Enter a preset name first','err');return;}await save();state.presets=[{name,settings:extractPresetSettings(),savedAt:Date.now()},...(state.presets||[]).filter(p=>p.name!==name)];await window.snipe.saveState(state);$('preset-name').value='';renderPresets();toast(`Preset "${name}" saved`);});
$('presets-list')?.addEventListener('click',async e=>{
  const loadName=e.target.dataset.load;const delName=e.target.dataset.del;
  if(loadName){const p=(state.presets||[]).find(x=>x.name===loadName);if(!p)return;state.settings={...state.settings,...p.settings};await window.snipe.saveState(state);render();updateConditionalFields();toast(`Preset "${loadName}" loaded`);}
  else if(delName){state.presets=(state.presets||[]).filter(p=>p.name!==delName);await window.snipe.saveState(state);renderPresets();toast(`Preset "${delName}" removed`,'info');}
});
$('log')?.addEventListener('click',async e=>{if(e.target.classList.contains('copyref')){const wrap=e.target.closest('.orderref');if(!wrap)return;try{await navigator.clipboard.writeText(wrap.dataset.ref);toast(`Copied ${wrap.dataset.ref}`);}catch{toast('Clipboard blocked','err');}}});
if($('token-toggle')){$('token-toggle').onclick=()=>{const f=$('telegramToken');const shown=f.type==='text';f.type=shown?'password':'text';$('token-toggle').textContent=shown?'👁':'🙈';};}
if($('test-telegram')){$('test-telegram').onclick=async()=>{await save();$('test-telegram').disabled=true;const r=await window.snipe.testTelegram();$('test-telegram').disabled=false;if(r?.ok)toast('Telegram test sent');else toast(r?.error||'Telegram test failed','err');};}
$('session').onclick=()=>window.snipe.openSession();
// Burst mode: forces 500ms polling for 10 min (manual) or 5 min (auto on hit).
// UI reflects main-side state via snipe:metrics `burstMsLeft`, so the button
// updates the same whether the user clicked it or the tracker auto-engaged it
// after detecting a stock hit. Click during active burst to cancel early.
let burstEndsAt=0;let burstUiTicker=null;
function renderBurst(){
  const left=Math.max(0,burstEndsAt-Date.now());
  if(left<=0){$('burst').textContent='BURST';$('burst').classList.remove('active');if(burstUiTicker){clearInterval(burstUiTicker);burstUiTicker=null;}return;}
  const m=Math.floor(left/60000);const s=Math.floor((left%60000)/1000);
  $('burst').textContent=`BURST ${m}:${String(s).padStart(2,'0')}`;$('burst').classList.add('active');
}
function setBurstEndsAt(ts){
  burstEndsAt=ts;
  renderBurst();
  if(ts>Date.now()&&!burstUiTicker)burstUiTicker=setInterval(renderBurst,1000);
}
$('burst').onclick=async()=>{
  if(burstEndsAt>Date.now()){await window.snipe.enableBurst(0);setBurstEndsAt(0);return;}
  await window.snipe.enableBurst(10*60*1000);
  // Optimistic UI: main will echo the real value on the next metrics tick.
  setBurstEndsAt(Date.now()+10*60*1000);
};
let engaged=false;
async function toggleEngage(){
  if(engaged){
    await window.snipe.stop();
    engaged=false;
    $('status').textContent='STANDBY';
    $('status').classList.remove('engaged');
    $('engage').textContent='ENGAGE';
    $('engage').classList.remove('engaged');
    return;
  }
  const activeTargets = state.targets.filter(t => t.active !== false);
  if(!activeTargets.length){$('error').textContent='No active targets selected. Check at least 1 target to engage.';return;}
  await save();
  engaged=true;
  $('status').textContent='ENGAGED';
  $('status').classList.add('engaged');
  $('engage').textContent='STOP LANES';
  $('engage').classList.add('engaged');
  const laneCount=Math.max(1,Number(state.settings.parallelism)||1);
  const targets=activeTargets.map((t,i)=>({...t,lane:(i%laneCount)+1}));
  await window.snipe.launch({targets,config:state.settings});
}
$('engage').onclick=()=>toggleEngage();
$('clear').onclick=async()=>{state.events=[];await window.snipe.saveState(state);renderLog();};
document.addEventListener('keydown',e=>{
  if(e.target.matches('input,textarea,select'))return;
  if((e.ctrlKey||e.metaKey)&&e.key==='e'){e.preventDefault();toggleEngage();}
  else if((e.ctrlKey||e.metaKey)&&e.key==='l'){e.preventDefault();$('clear').click();}
  else if((e.ctrlKey||e.metaKey)&&e.key==='n'){e.preventDefault();$('url').focus();}
  else if(e.key==='Escape'){closeAccountForm();if(!$('login-form').hidden)resetLogin();}
});
window.snipe.onMenuAction?.(({action})=>{
  if(action==='engage-toggle')toggleEngage();
  else if(action==='stop-all'||action==='remote-stop'){
    if(engaged){
      engaged=false;
      $('status').textContent='STANDBY';
      $('status').classList.remove('engaged');
      $('engage').textContent='ENGAGE';
      $('engage').classList.remove('engaged');
      if(action==='stop-all')window.snipe.stop().catch(()=>{});
    }
  }
  else if(action==='auto-engage'||action==='remote-start'){
    if(engaged)return;
    let tries=0;
    const tryEngage=()=>{
      if(engaged)return;
      if((state.targets||[]).some(t=>t.active!==false)){toggleEngage();return;}
      if(++tries<20)setTimeout(tryEngage,500);
    };
    tryEngage();
  }
  else if(action==='remote-reload'){
    initAppState().catch(()=>{});
  }
  else if(action==='import')$('import-data').click();
  else if(action==='export')$('export-data').click();
});
window.snipe.onRemoteToast?.(({message,kind})=>{
  if(message)toast(message,kind==='err'?'err':'ok');
});
window.snipe.onRemoteBanner?.((cfg)=>{
  const el=$('owner-notice-banner');
  const txt=$('owner-notice-text');
  const btn=$('owner-notice-action');
  if(!el||!txt)return;
  if(cfg?.killSwitch){
    el.style.display='flex';
    el.style.borderColor='rgba(239,68,68,0.6)';
    el.style.background='rgba(220,38,38,0.2)';
    el.style.color='#fecaca';
    txt.textContent='🚨 GLOBAL KILL SWITCH ACTIVE — Tracking & checkouts paused by owner.';
    if(btn)btn.style.display='none';
    return;
  }
  if(cfg?.forceUpdate){
    el.style.display='flex';
    el.style.borderColor='rgba(239,68,68,0.6)';
    el.style.background='rgba(220,38,38,0.2)';
    el.style.color='#fecaca';
    txt.textContent=`⬆ UPDATE REQUIRED — Please upgrade to Snipe Desktop v${cfg.minVersion} to continue tracking.`;
    if(btn&&cfg.downloadUrl){
      btn.style.display='inline-flex';
      btn.onclick=()=>window.snipe.openExternal?.(cfg.downloadUrl);
    }
    return;
  }
  if(cfg?.maintenance){
    el.style.display='flex';
    el.style.borderColor='rgba(245,158,11,0.6)';
    el.style.background='rgba(217,119,6,0.2)';
    el.style.color='#fde68a';
    txt.textContent=`🛠 MAINTENANCE MODE — ${cfg.maintenanceMessage||'Temporarily paused by owner.'}`;
    if(btn)btn.style.display='none';
    return;
  }
  if(cfg?.noticeBanner){
    el.style.display='flex';
    el.style.borderColor='rgba(59,130,246,0.5)';
    el.style.background='rgba(37,99,235,0.16)';
    el.style.color='#bfdbfe';
    txt.textContent=`📢 ${cfg.noticeBanner}`;
    if(btn)btn.style.display='none';
    return;
  }
  el.style.display='none';
});
window.snipe.onEvent(appendEvent);
window.snipe.onLanes(list=>{lanes=Array.isArray(list)?list:[];renderLanes();});
window.snipe.onOrders?.(orders=>{state.orders=Array.isArray(orders)?orders:[];if(document.querySelector('[data-tab-panel="orders"]:not([hidden])'))renderOrders();});
window.snipe.onMetrics?.(m=>{if(Array.isArray(m?.pollRtt))drawSparkline(m.pollRtt);if(typeof m?.burstMsLeft==='number')setBurstEndsAt(m.burstMsLeft>0?Date.now()+m.burstMsLeft:0);});
window.snipe.onUpiStatus(payload=>{if(payload?.kind==='success'){toast(`UPI paid${payload.orderRef?` · ${payload.orderRef}`:''}`);beep('ok');}else if(payload?.kind==='failed'){toast(`UPI failed: ${payload.reason||'unknown'}`,'err');beep('err');}});
async function initAppState() {
  try {
    const fetched = await window.snipe.getState();
    state = { ...defaults, ...fetched };
    state.settings = { ...defaults.settings, ...state.settings };
    state.accounts = state.accounts || [];
    state.cards = state.cards || [];
    state.orders = state.orders || [];
    render();
    updateConditionalFields();
  } catch (err) {
    console.warn('Failed to hydrate state:', err);
  }
}

let currentAuthUser = null;
let currentHwid = '';

function setupLicenseGate() {
  const gateEl = $('login-gate');
  const formEl = $('gate-auth-form');
  const errEl = $('gate-error');
  const btnEl = $('gate-submit');
  const btnText = $('gate-btn-text');
  const copyBtn = $('gate-hwid-copy');
  const userBadge = $('user-badge');

  if (copyBtn) {
    copyBtn.onclick = async () => {
      if (!currentHwid) return;
      try {
        await navigator.clipboard.writeText(currentHwid);
        copyBtn.textContent = 'COPIED!';
        setTimeout(() => { copyBtn.textContent = 'COPY'; }, 2000);
      } catch {}
    };
  }

  if (formEl) {
      const doLogin = async (replaceDeviceId = '') => {
        const email = $('gate-email').value.trim();
        const password = $('gate-password').value;
        if (!email || !password) return;

        btnEl.disabled = true;
        btnText.textContent = 'AUTHENTICATING...';
        errEl.style.display = 'none';
        const devPicker = $('gate-device-picker');
        if (devPicker) devPicker.style.display = 'none';

        try {
          const res = await window.snipe.authLogin({ email, password, replaceDeviceId });
          if (!res.ok) {
            errEl.textContent = res.error || 'Authentication failed.';
            errEl.style.display = 'block';
            if (res.code === 'DEVICE_LIMIT_REACHED' && Array.isArray(res.devices) && devPicker) {
              devPicker.innerHTML = `<div style="font-weight:600;color:#fbbf24;margin-bottom:6px;">Device limit (${res.devices.length}/${res.max_devices}) — pick a device to replace:</div>` +
                res.devices.map((d) =>
                  `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:6px 0;border-top:1px solid rgba(255,255,255,0.08);">
                    <span><strong>${escapeHtml(d.device_name || d.device_id)}</strong> <small style="opacity:0.7;">(${escapeHtml(d.platform || '')})</small></span>
                    <button type="button" class="secondary" data-replace-dev="${escapeHtml(d.device_id)}" style="padding:4px 10px;font-size:11px;">REPLACE</button>
                  </div>`
                ).join('');
              devPicker.style.display = 'block';
              devPicker.querySelectorAll('[data-replace-dev]').forEach((b) => {
                b.onclick = () => doLogin(b.getAttribute('data-replace-dev') || '');
              });
            }
            btnEl.disabled = false;
            btnText.textContent = 'AUTHENTICATE & UNLOCK';
            return;
          }

          currentAuthUser = res.user;
          gateEl.style.display = 'none';
          btnEl.disabled = false;
          btnText.textContent = 'AUTHENTICATE & UNLOCK';
          $('gate-password').value = '';

          updateUserBadge(currentAuthUser);
          await initAppState();
          const pulled = res.sync?.pulled || 0;
          toast(pulled > 0 ? `Authenticated · Cloud synced ${pulled} item(s)` : 'Authenticated · ES256 License unlocked');
        } catch (err) {
          errEl.textContent = err.message || 'Network error connecting to license server.';
          errEl.style.display = 'block';
          btnEl.disabled = false;
          btnText.textContent = 'AUTHENTICATE & UNLOCK';
        }
      };
      formEl.onsubmit = async (e) => {
        e.preventDefault();
        await doLogin('');
      };
  }

  const tabLogin = $('gate-tab-login');
  const tabReg = $('gate-tab-reg');
  const regForm = $('gate-reg-form');
  const regErr = $('reg-error');
  const regSuccess = $('reg-success');
  const regBtn = $('reg-submit');
  const regBtnText = $('reg-btn-text');

  if (tabLogin && tabReg) {
    tabLogin.onclick = () => {
      tabLogin.classList.add('active');
      tabReg.classList.remove('active');
      formEl.style.display = 'flex';
      regForm.style.display = 'none';
      errEl.style.display = 'none';
    };
    tabReg.onclick = () => {
      tabReg.classList.add('active');
      tabLogin.classList.remove('active');
      formEl.style.display = 'none';
      regForm.style.display = 'flex';
      regErr.style.display = 'none';
      regSuccess.style.display = 'none';
    };
  }

  if (regForm) {
    regForm.onsubmit = async (e) => {
      e.preventDefault();
      const email = $('reg-email').value.trim();
      const password = $('reg-password').value;
      if (!email || !password) return;

      regBtn.disabled = true;
      regBtnText.textContent = 'REGISTERING...';
      regErr.style.display = 'none';
      regSuccess.style.display = 'none';

      try {
        const res = await window.snipe.authRegister({ email, password });
        if (!res.ok) {
          regErr.textContent = res.error || 'Registration failed.';
          regErr.style.display = 'block';
          regBtn.disabled = false;
          regBtnText.textContent = 'REGISTER & BIND DEVICE';
          return;
        }

        if (res.user) {
          currentAuthUser = res.user;
          gateEl.style.display = 'none';
          regBtn.disabled = false;
          regBtnText.textContent = 'REGISTER & BIND DEVICE';
          $('reg-password').value = '';
          updateUserBadge(currentAuthUser);
          await initAppState();
          toast(`Welcome ${res.email}! Free plan active with E2EE Cloud Sync.`);
          return;
        }

        regSuccess.innerHTML = `<div>✓ Account registered: <strong>${escapeHtml(res.email)}</strong></div>`;
        regSuccess.style.display = 'block';
        regBtn.disabled = false;
        regBtnText.textContent = 'ACCOUNT CREATED';

        // Update WhatsApp button prefill
        const waBtn = $('gate-whatsapp-btn');
        if (waBtn) {
          const waText = encodeURIComponent(`Hi Rahul, I registered on Snipe with email: ${email}.\nI want to activate my 1-Month subscription (₹5,000).\nMy Machine HWID is: ${currentHwid || 'NEW-DEVICE'}`);
          waBtn.href = `https://wa.me/919138601433?text=${waText}`;
        }
      } catch (err) {
        regErr.textContent = err.message || 'Registration request failed.';
        regErr.style.display = 'block';
        regBtn.disabled = false;
        regBtnText.textContent = 'REGISTER & BIND DEVICE';
      }
    };
  }

  const accModal = $('account-modal');
  const accClose = $('account-close');
  const accBackdrop = $('account-modal-backdrop');
  const accUnlinkBtn = $('acc-unlink-btn');
  const accLogoutBtn = $('acc-logout-btn');

  async function openAccountModal() {
    if (!currentAuthUser) return;
    $('acc-email').textContent = currentAuthUser.email || '-';
    if ($('acc-plan')) {
      const cap = (currentAuthUser.max_accounts || 5) >= 999999 ? 'Unlimited' : `${currentAuthUser.max_accounts} accts`;
      $('acc-plan').textContent = `${String(currentAuthUser.plan_label || currentAuthUser.plan || 'FREE').toUpperCase()} (${cap})`;
    }
    $('acc-expires').textContent = currentAuthUser.expires_at
      ? new Date(currentAuthUser.expires_at).toLocaleDateString()
      : (currentAuthUser.plan === 'free' ? 'Free Tier' : 'ACTIVE');
    $('acc-hwid').textContent = currentHwid || '-';
    if ($('acc-sync-info') && window.snipe.syncStatus) {
      try {
        const st = await window.snipe.syncStatus();
        $('acc-sync-info').textContent = st.lastSyncAt
          ? `AES-256-GCM · Rev #${st.lastServerRev} (${new Date(st.lastSyncAt * 1000).toLocaleTimeString()})`
          : 'AES-256-GCM · Not synced yet';
      } catch {}
    }
    accModal.style.display = 'flex';
  }

  async function runCloudSyncUi(forceFull = false) {
    const btn = $('cloud-sync-btn');
    const lbl = $('cloud-sync-label');
    if (lbl) lbl.textContent = 'SYNCING…';
    if (btn) btn.disabled = true;
    try {
      const r = await window.snipe.syncNow(forceFull);
      if (r?.ok) {
        if (r.pulled > 0) await initAppState();
        toast(`E2EE Cloud Synced · pulled ${r.pulled || 0}, pushed ${r.pushed || 0}`);
        if (lbl) lbl.textContent = 'SYNCED';
      } else {
        toast(r?.error || 'Cloud sync failed');
        if (lbl) lbl.textContent = 'SYNC ERR';
      }
    } catch (e) {
      toast(e?.message || 'Cloud sync failed');
      if (lbl) lbl.textContent = 'SYNC ERR';
    } finally {
      if (btn) btn.disabled = false;
      setTimeout(() => { if (lbl) lbl.textContent = 'E2EE SYNC'; }, 3500);
    }
  }

  if ($('cloud-sync-btn')) $('cloud-sync-btn').onclick = () => runCloudSyncUi(false);
  if ($('acc-sync-btn')) $('acc-sync-btn').onclick = async () => { await runCloudSyncUi(false); openAccountModal(); };
  if ($('acc-full-sync-btn')) $('acc-full-sync-btn').onclick = async () => { await runCloudSyncUi(true); openAccountModal(); };
  if ($('acc-refresh-plan-btn')) {
    $('acc-refresh-plan-btn').onclick = async () => {
      const ref = await window.snipe.authRefresh();
      if (ref?.ok && ref.user) {
        currentAuthUser = ref.user;
        updateUserBadge(currentAuthUser);
        openAccountModal();
        toast(`Plan synced: ${ref.user.plan_label || ref.user.plan}`);
      } else {
        toast(ref?.reason || 'Could not refresh plan');
      }
    };
  }

  window.snipe.onStateSynced?.(() => {
    initAppState().catch(() => {});
  });

  // In-app update check against https://rknl.in/snipe/version.json
  window.snipe.checkUpdate?.().then((upd) => {
    const banner = $('update-banner');
    if (!upd?.updateAvailable || !banner) return;
    if ($('update-banner-text')) {
      $('update-banner-text').textContent = `Snipe Desktop v${upd.latestVersion} is available (you have v${upd.currentVersion})${upd.changelog ? ' — ' + upd.changelog : ''}`;
    }
    banner.style.display = 'flex';
    if ($('update-download-btn')) {
      $('update-download-btn').onclick = () => window.snipe.openExternal?.(upd.downloadUrl);
    }
    if ($('update-dismiss-btn')) {
      $('update-dismiss-btn').onclick = () => { banner.style.display = 'none'; };
    }
  }).catch(() => {});

  function closeAccountModal() {
    accModal.style.display = 'none';
  }

  if (userBadge) userBadge.onclick = openAccountModal;
  if (accClose) accClose.onclick = closeAccountModal;
  if (accBackdrop) accBackdrop.onclick = closeAccountModal;

  if (accUnlinkBtn) {
    accUnlinkBtn.onclick = async () => {
      if (!confirm('Unlink this machine from your account? You will be signed out and can activate on your MacBook or new PC.')) return;
      accUnlinkBtn.disabled = true;
      await window.snipe.authLogout(true);
      accUnlinkBtn.disabled = false;
      closeAccountModal();
      currentAuthUser = null;
      userBadge.style.display = 'none';
      gateEl.style.display = 'flex';
      toast('Device unlinked successfully');
    };
  }

  if (accLogoutBtn) {
    accLogoutBtn.onclick = async () => {
      accLogoutBtn.disabled = true;
      await window.snipe.authLogout(false);
      accLogoutBtn.disabled = false;
      closeAccountModal();
      currentAuthUser = null;
      userBadge.style.display = 'none';
      gateEl.style.display = 'flex';
      toast('Signed out');
    };
  }

  window.snipe.onAuthRevoked?.(({ reason }) => {
    currentAuthUser = null;
    userBadge.style.display = 'none';
    gateEl.style.display = 'flex';
    errEl.textContent = reason || 'Session has expired or was revoked by server.';
    errEl.style.display = 'block';
  });
}

function updateUserBadge(user) {
  const badge = $('user-badge');
  const syncBtn = $('cloud-sync-btn');
  const emailTag = $('user-email-tag');
  const expiryTag = $('user-expiry-tag');
  if (!badge) return;

  if (user && user.email) {
    emailTag.textContent = user.email;
    if (user.plan_label || user.plan) {
      expiryTag.textContent = String(user.plan_label || user.plan).toUpperCase();
    } else if (user.expires_at) {
      const expDate = new Date(user.expires_at);
      expiryTag.textContent = expDate.toLocaleDateString(undefined, { month: 'short', year: 'numeric' }).toUpperCase();
    }
    badge.style.display = 'inline-flex';
    if (syncBtn) syncBtn.style.display = 'inline-flex';
  } else {
    badge.style.display = 'none';
    if (syncBtn) syncBtn.style.display = 'none';
  }
}

(async () => {
  setupLicenseGate();
  try {
    const authStatus = await window.snipe.authStatus();
    currentHwid = authStatus?.hwid || '';
    if ($('gate-hwid')) $('gate-hwid').textContent = currentHwid;

    const waBtn = $('gate-whatsapp-btn');
    if (waBtn) {
      const waText = encodeURIComponent(`Hi Rahul, I want to buy a 1-Month Snipe PRO subscription (₹5,000).\nMy Machine HWID is: ${currentHwid || 'NEW-DEVICE'}`);
      waBtn.href = `https://wa.me/919138601433?text=${waText}`;
    }

    if (authStatus && authStatus.isLicensed && authStatus.user) {
      currentAuthUser = authStatus.user;
      $('login-gate').style.display = 'none';
      updateUserBadge(currentAuthUser);
      await initAppState();
    } else {
      $('login-gate').style.display = 'flex';
    }
  } catch (err) {
    console.error('License check failed:', err);
    $('login-gate').style.display = 'flex';
  }
})();
