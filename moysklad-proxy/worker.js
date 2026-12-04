const API = 'https://api.moysklad.ru/api/remap/1.2';

// Numele exacte ale punctelor de vânzare din MoySklad (Retail → Точки продаж),
// folosite pentru reconcilierea zilnică cash-vs-card (vezi RECONCILIERE mai jos).
const RECONCILE_STORES = ['Magazin Bonus', 'Magazin Soiuz'];

// ================= REÎNCERCARE AUTOMATĂ PENTRU CERERILE CĂTRE MOYSKLAD =================
// MoySklad limitează rata de cereri (429 Too Many Requests) sub trafic mare — o sincronizare de
// catalog complet, sau mulți produse verificate rapid din Comenzi, pot trimite destule cereri
// simultane cît să lovească pragul. Fără reîncercare, O SINGURĂ cerere lovită de limită eșua
// direct — eroarea ajungea în aplicație arătînd ca "nu merge Cloudflare/proxy-ul", deși Worker-ul
// funcționase perfect, doar MoySklad refuzase temporar acea cerere. Reîncercăm de pînă la 2 ori,
// cu pauză scurtă crescătoare (respectînd Retry-After dacă MoySklad îl trimite), doar pe
// 429/5xx sau eșec de rețea — NICIODATĂ pe un 4xx real (400/404 etc.), care nu se rezolvă
// reîncercînd și ar întîrzia degeaba un răspuns care oricum va fi o eroare.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
async function msFetch(url, options, retriesLeft) {
  if (retriesLeft === undefined) retriesLeft = 2;
  let res;
  try {
    res = await fetch(url, options);
  } catch (err) {
    if (retriesLeft > 0) { await sleep(300 * (3 - retriesLeft)); return msFetch(url, options, retriesLeft - 1); }
    throw err;
  }
  if (RETRYABLE_STATUS.has(res.status) && retriesLeft > 0) {
    const retryAfterHeader = res.headers.get('Retry-After');
    const retryAfterMs = retryAfterHeader ? parseInt(retryAfterHeader, 10) * 1000 : NaN;
    const waitMs = Number.isFinite(retryAfterMs) ? Math.min(retryAfterMs, 3000) : 300 * (3 - retriesLeft);
    await sleep(waitMs);
    return msFetch(url, options, retriesLeft - 1);
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const allowOrigin = env.ALLOWED_ORIGIN || '*';
    const corsHeaders = {
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    // Feedul ChatGPT nu folosește MoySklad — răspunde și fără MOYSKLAD_AUTH.
    if (request.method === 'GET' && url.searchParams.get('feed') === 'chatgpt') {
      try { return await handleProductFeed(url, env, ctx, corsHeaders); }
      catch (err) { return json({ error: 'Eroare neașteptată la feed', detail: String(err) }, 500, corsHeaders); }
    }

    const authHeader = env.MOYSKLAD_AUTH;
    if (!authHeader) {
      return json({ error: 'Secretul MOYSKLAD_AUTH nu e configurat pe acest Worker.' }, 500, corsHeaders);
    }
    const baseHeaders = { 'Authorization': authHeader, 'Accept-Encoding': 'gzip' };

    try {
      if (request.method === 'POST') {
        const action = url.searchParams.get('action');
        const body = await request.json().catch(() => ({}));
        if (action === 'createFolder') return await handleCreateFolder(body, baseHeaders, corsHeaders);
        if (action === 'renameFolder') return await handleRenameFolder(body, baseHeaders, corsHeaders);
        if (action === 'deleteFolder') return await handleDeleteFolder(body, baseHeaders, corsHeaders);
        if (action === 'setArchived') return await handleSetArchived(body, baseHeaders, corsHeaders);
        if (action === 'deleteProducts') return await handleDeleteProducts(body, baseHeaders, corsHeaders);
        if (action === 'setAttrs') return await handleSetAttrs(body, baseHeaders, corsHeaders);
        if (action === 'createMoves') return await handleCreateMoves(body, baseHeaders, corsHeaders);
        if (action === 'siteScan') return await handleSiteScan(body, corsHeaders);
        if (action === 'ensureSiteAttrs') return await handleEnsureSiteAttrs(baseHeaders, corsHeaders);
        if (action === 'setSiteLinks') return await handleSetSiteLinks(body, baseHeaders, corsHeaders);
        return json({ error: 'Acțiune necunoscută.' }, 400, corsHeaders);
      }
      if (url.searchParams.has('transferdata')) return await handleTransferData(url, baseHeaders, corsHeaders);
      if (url.searchParams.has('movehistory')) return await handleMoveHistory(url, baseHeaders, corsHeaders);
      if (url.searchParams.has('catalog')) return await handleCatalog(baseHeaders, corsHeaders);
      if (url.searchParams.has('siteproducts')) return await handleSiteProducts(corsHeaders);
      if (url.searchParams.has('history')) return await handleHistory(url.searchParams.get('history'), baseHeaders, corsHeaders);
      if (url.searchParams.has('imgurl')) return await handleImageUrl(url.searchParams.get('imgurl'), baseHeaders, corsHeaders);
      if (url.searchParams.has('ordernum')) return await handleOrderImport(url.searchParams.get('ordernum'), baseHeaders, corsHeaders);
      if (url.searchParams.has('orderstatus')) return await handleOrderStatus(url.searchParams.get('orderstatus'), baseHeaders, corsHeaders);
      if (url.searchParams.has('attrs')) return await handleGetAttrs(url.searchParams.get('attrs'), baseHeaders, corsHeaders);
      if (url.searchParams.has('attrdefs')) return await handleAttrDefs(baseHeaders, corsHeaders);
      if (url.searchParams.has('pricetypes')) return await handlePriceTypes(baseHeaders, corsHeaders);
      if (url.searchParams.has('rawproduct')) return await handleRawProduct(url.searchParams.get('rawproduct'), baseHeaders, corsHeaders);
      if (url.searchParams.has('reconcile')) return await handleReconcile(baseHeaders, corsHeaders, env, url.searchParams.get('send') === '1');
      if (url.searchParams.has('fc_debug')) return await handleFiscalCloudDebug(corsHeaders, env);
      if (url.searchParams.has('efactura_wsdl')) return await handleEFacturaWsdl(corsHeaders, env);
      if (url.searchParams.has('efactura_test')) return await handleEFacturaTest(url, corsHeaders, env);
      if (url.searchParams.has('efactura_probe')) return await handleEFacturaProbe(url, corsHeaders, env);
      if (url.searchParams.has('customerorders_probe')) return await handleCustomerOrdersProbe(url, baseHeaders, corsHeaders);
      return await handleStock(baseHeaders, corsHeaders);
    } catch (err) {
      return json({ error: 'Eroare neașteptată în proxy', detail: String(err) }, 500, corsHeaders);
    }
  },

  // Rulează automat, la ora setată în Cloudflare → Workers → moysklad-proxy → Settings → Triggers → Cron Triggers.
  // Cron-ul FEED_CRON („0 */6 * * *") regenerează feedul ChatGPT; orice alt cron rulează reconcilierea.
  async scheduled(event, env, ctx) {
    if (event.cron === FEED_CRON) {
      ctx.waitUntil(refreshChatGptFeed(env).catch(() => {}));
      return;
    }
    ctx.waitUntil((async () => {
      const authHeader = env.MOYSKLAD_AUTH;
      if (!authHeader) return;
      const baseHeaders = { 'Authorization': authHeader, 'Accept-Encoding': 'gzip' };
      const report = await buildReconcileReport(baseHeaders, env);
      await sendTelegramMessage(formatReconcileMessage(report), env);
    })());
  }
};

// ================= STOC RAPID (folosit în tab-ul Comparație produse) =================
async function handleStock(baseHeaders, corsHeaders) {
  const idToBarcodes = await fetchAllBarcodes(baseHeaders);
  if (idToBarcodes.error) return json(idToBarcodes, 502, corsHeaders);

  const stockRes = await msFetch(`${API}/report/stock/all/current?stockType=stock`, { headers: baseHeaders });
  if (!stockRes.ok) return json({ error: 'Eroare la citirea stocului din MoySklad', status: stockRes.status, detail: await stockRes.text() }, 502, corsHeaders);
  const stockRows = await stockRes.json();

  const stock = {};
  for (const row of stockRows) {
    const codes = idToBarcodes.map[row.assortmentId];
    if (!codes) continue;
    for (const code of codes) stock[code] = row.stock;
  }
  return json({ stock, updatedAt: new Date().toISOString() }, 200, corsHeaders);
}

// ================= CATALOG COMPLET (tab-ul Produse) =================
async function fetchPage(url, sep, baseHeaders, limit, offset) {
  const res = await msFetch(`${url}${sep}limit=${limit}&offset=${offset}`, { headers: baseHeaders });
  if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
  return res.json();
}

// Ia prima pagină ca să afle numărul total, apoi cere TOATE paginile rămase simultan
// (nu pe rând) — pe domeniul gratuit workers.dev, Cloudflare taie cererile care
// durează prea mult, iar pentru cataloage mari, paginarea secvențială depășea pragul.
async function fetchAllPages(url, baseHeaders, limit) {
  const sep = url.indexOf('?') === -1 ? '?' : '&';
  const first = await fetchPage(url, sep, baseHeaders, limit, 0);
  const rows = (first.rows || []).slice();
  const total = (first.meta && typeof first.meta.size === 'number') ? first.meta.size : rows.length;
  const pageCount = Math.min(Math.ceil(total / limit), 200);
  if (pageCount > 1) {
    const rest = [];
    for (let page = 1; page < pageCount; page++) rest.push(fetchPage(url, sep, baseHeaders, limit, page * limit));
    const restPages = await Promise.all(rest);
    for (const p of restPages) rows.push(...(p.rows || []));
  }
  return rows;
}

async function handleCatalog(baseHeaders, corsHeaders) {
  const limit = 1000;
  let productRows, stockRows, folderRows;
  try {
    // Cele trei sunt independente — le cerem în paralel, nu unul după altul, ca să nu riscăm timeout.
    [productRows, stockRows, folderRows] = await Promise.all([
      fetchAllPages(`${API}/entity/product?filter=archived=false`, baseHeaders, limit),
      fetchAllPages(`${API}/report/stock/all`, baseHeaders, limit),
      fetchAllPages(`${API}/entity/productfolder`, baseHeaders, limit)
    ]);
  } catch (err) {
    return json({ error: 'Eroare la citirea datelor din MoySklad', detail: String(err) }, 502, corsHeaders);
  }

  // 1. Toate brandurile (grupurile de produse) existente, indiferent dacă au produse sau nu.
  const folders = {};
  for (const f of folderRows) folders[f.id] = f.name;

  // 2. Produsele: barcode, denumire, preț de achiziție, brand (grup).
  const products = {};
  const currencyIds = new Set();
  for (const p of productRows) {
    const barcodes = (p.barcodes || []).map(b => Object.values(b)[0]).filter(Boolean);
    var buyPrice = null, buyPriceCurrencyId = null;
    if (p.buyPrice && typeof p.buyPrice.value === 'number') {
      buyPrice = p.buyPrice.value / 100;
      if (p.buyPrice.currency && p.buyPrice.currency.meta && p.buyPrice.currency.meta.href) {
        buyPriceCurrencyId = p.buyPrice.currency.meta.href.split('/').pop();
        currencyIds.add(buyPriceCurrencyId);
      }
    }
    var brandId = (p.productFolder && p.productFolder.meta && p.productFolder.meta.href) ? extractId(p.productFolder.meta.href) : null;
    products[p.id] = {
      id: p.id,
      name: p.name,
      article: p.article || '',
      code: p.code || '',
      barcodes: barcodes,
      buyPrice: buyPrice,
      buyPriceCurrencyId: buyPriceCurrencyId,
      brand: brandId && folders[brandId] ? folders[brandId] : '',
      brandId: brandId,
      stock: null,
      stockDays: null,
      imageUrl: null,
      hasImage: !!(p.images && p.images.meta && p.images.meta.size > 0),
      siteLink: siteAttrValue(p, SITE_LINK_ATTR),
      siteImage: siteAttrValue(p, SITE_IMAGE_ATTR)
    };
  }

  // 3. Stoc, zile în depozit și imaginea principală, din raportul extins.
  for (const r of stockRows) {
    const id = extractId(r.meta && r.meta.href);
    if (id && products[id]) {
      products[id].stock = r.stock;
      products[id].stockDays = r.stockDays;
      if (!products[id].imageUrl) {
        const img = r.image && (r.image.tiny || r.image.miniature);
        if (img && img.href) products[id].imageUrl = img.href;
      }
    }
  }

  // 4. Numele monedelor folosite la preț de achiziție (de obicei doar una).
  const currencyNames = {};
  await Promise.all(Array.from(currencyIds).map(async (id) => {
    try {
      const res = await msFetch(`${API}/entity/currency/${id}`, { headers: baseHeaders });
      if (res.ok) { const c = await res.json(); currencyNames[id] = c.isoCode || c.name || ''; }
    } catch (e) { /* ignorăm, rămâne fără nume de monedă */ }
  }));
  for (const id of Object.keys(products)) {
    var cid = products[id].buyPriceCurrencyId;
    if (cid && currencyNames[cid]) products[id].buyPriceCurrency = currencyNames[cid];
    delete products[id].buyPriceCurrencyId;
  }

  const folderList = Object.keys(folders).map(id => ({ id: id, name: folders[id] }));
  return json({ products: Object.values(products), folders: folderList, updatedAt: new Date().toISOString() }, 200, corsHeaders);
}

// ================= DATE PENTRU PEREMISENII — stoc pe fiecare depozit + vânzări recente pe depozit =================
// Folosit de hub-ul NOD (modulul Peremisenii), nu de panoul de achiziții.
async function handleTransferData(url, baseHeaders, corsHeaders) {
  const storeIds = (url.searchParams.get('storeIds') || '').split(',').map(s => s.trim()).filter(Boolean);
  const days = parseInt(url.searchParams.get('days'), 10) || 30;

  let stockRows;
  try {
    stockRows = await fetchAllPages(`${API}/report/stock/bystore`, baseHeaders, 1000);
  } catch (err) {
    return json({ error: 'Eroare la citirea stocului pe depozite din MoySklad', detail: String(err) }, 502, corsHeaders);
  }

  // Depozitele se extrag direct din rândurile de stoc — nu mai e nevoie de un apel separat la entity/store.
  const storesMap = {};
  for (const row of stockRows) {
    for (const s of (row.stockByStore || [])) {
      const sid = extractId(s.meta && s.meta.href);
      if (sid && !storesMap[sid]) storesMap[sid] = { id: sid, name: s.name };
    }
  }

  const momentTo = new Date();
  const momentFrom = new Date(momentTo.getTime() - days * 24 * 3600 * 1000);
  const fmtMoment = (d) => d.toISOString().slice(0, 10) + ' 00:00:00';

  const turnoverByStore = {};
  try {
    await Promise.all(storeIds.map(async (sid) => {
      const filterParts = [`store=${API}/entity/store/${sid}`, 'type=retaildemand'];
      const qs = filterParts.map(f => 'filter=' + encodeURIComponent(f)).join('&');
      const rows = await fetchAllPages(
        `${API}/report/turnover/all?${qs}&momentFrom=${encodeURIComponent(fmtMoment(momentFrom))}&momentTo=${encodeURIComponent(fmtMoment(momentTo))}`,
        baseHeaders, 1000
      );
      const map = {};
      for (const r of rows) {
        const pid = extractId(r.assortment && r.assortment.meta && r.assortment.meta.href);
        if (pid) map[pid] = (r.outcome && r.outcome.quantity) || 0;
      }
      turnoverByStore[sid] = map;
    }));
  } catch (err) {
    return json({ error: 'Eroare la citirea vânzărilor din MoySklad', detail: String(err) }, 502, corsHeaders);
  }

  const products = {};
  for (const row of stockRows) {
    const pid = extractId(row.meta && row.meta.href);
    if (!pid) continue;
    const stockByStore = {};
    for (const s of (row.stockByStore || [])) {
      const sid = extractId(s.meta && s.meta.href);
      if (sid) stockByStore[sid] = { stock: s.stock, reserve: s.reserve, inTransit: s.inTransit };
    }
    products[pid] = { id: pid, stockByStore, soldByStore: {} };
  }
  for (const sid of storeIds) {
    const map = turnoverByStore[sid] || {};
    for (const pid of Object.keys(map)) {
      if (!products[pid]) products[pid] = { id: pid, stockByStore: {}, soldByStore: {} };
      products[pid].soldByStore[sid] = map[pid];
    }
  }

  return json({ stores: Object.values(storesMap), products: Object.values(products), days, updatedAt: new Date().toISOString() }, 200, corsHeaders);
}

// ================= ISTORIC PEREMISENII (documente entity/move deja create, ca sursă de calibrare) =================
// Doar citire — folosit pentru a studia ce a mutat depozitarul manual până acum (produs, cantitate,
// sursă/destinație), ca fundal pentru ajustarea algoritmului de sugestii, nu pentru decizii automate.
async function handleMoveHistory(url, baseHeaders, corsHeaders) {
  const limit = Math.min(parseInt(url.searchParams.get('limit'), 10) || 100, 500);
  let rows;
  try {
    rows = await fetchAllPages(`${API}/entity/move?expand=positions,positions.assortment,sourceStore,targetStore&order=moment,desc`, baseHeaders, Math.min(limit, 100));
  } catch (err) {
    return json({ error: 'Eroare la citirea istoricului de peremisenii', detail: String(err) }, 502, corsHeaders);
  }
  rows = rows.slice(0, limit);
  const moves = rows.map(m => {
    const posRows = (m.positions && m.positions.rows) || [];
    return {
      id: m.id,
      name: m.name,
      moment: m.moment,
      sourceStoreId: extractId(m.sourceStore && m.sourceStore.meta && m.sourceStore.meta.href),
      sourceStoreName: (m.sourceStore && m.sourceStore.name) || null,
      targetStoreId: extractId(m.targetStore && m.targetStore.meta && m.targetStore.meta.href),
      targetStoreName: (m.targetStore && m.targetStore.name) || null,
      lines: posRows.map(pos => ({
        productId: extractId(pos.assortment && pos.assortment.meta && pos.assortment.meta.href),
        name: (pos.assortment && pos.assortment.name) || null,
        quantity: pos.quantity,
      })),
    };
  });
  return json({ moves, updatedAt: new Date().toISOString() }, 200, corsHeaders);
}

// ================= CREARE PEREMISENII (documente entity/move) =================
let cachedOrganizationHref = null;
async function resolveOrganizationHref(baseHeaders) {
  if (cachedOrganizationHref) return cachedOrganizationHref;
  const res = await msFetch(`${API}/entity/organization`, { headers: baseHeaders });
  if (!res.ok) return null;
  const data = await res.json();
  const row = (data.rows || [])[0];
  cachedOrganizationHref = row ? row.meta.href : null;
  return cachedOrganizationHref;
}
function metaRef(type, href) {
  return { meta: { href, metadataHref: `${API}/entity/${type}/metadata`, type, mediaType: 'application/json' } };
}
async function handleCreateMoves(body, baseHeaders, corsHeaders) {
  const moves = (body && body.moves) || [];
  if (!moves.length) return json({ error: 'Lipsește lista de peremisenii.' }, 400, corsHeaders);
  const orgHref = await resolveOrganizationHref(baseHeaders);
  if (!orgHref) return json({ error: 'Nu am găsit nicio organizație (juridică) în MoySklad.' }, 502, corsHeaders);

  const results = await Promise.all(moves.map(async (m) => {
    const positions = (m.lines || []).map(l => Object.assign(
      { assortment: metaRef('product', `${API}/entity/product/${l.productId}`) }, { quantity: l.quantity }
    ));
    const payload = Object.assign(
      { organization: metaRef('organization', orgHref) },
      { sourceStore: metaRef('store', `${API}/entity/store/${m.sourceStoreId}`) },
      { targetStore: metaRef('store', `${API}/entity/store/${m.targetStoreId}`) },
      { positions }
    );
    const res = await msFetch(`${API}/entity/move`, {
      method: 'POST', headers: { ...baseHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, sourceStoreId: m.sourceStoreId, targetStoreId: m.targetStoreId, error: (data.errors && data.errors[0] && data.errors[0].error) || 'Eroare necunoscută', detail: data };
    return { ok: true, sourceStoreId: m.sourceStoreId, targetStoreId: m.targetStoreId, id: data.id, name: data.name };
  }));
  const failed = results.filter(r => !r.ok);
  return json({ ok: failed.length === 0, created: results.filter(r => r.ok), failed }, 200, corsHeaders);
}

// ================= IMAGINE INDIVIDUALĂ (la cerere, pentru produsele fără imagine din raportul de stoc) =================
async function handleImageUrl(productId, baseHeaders, corsHeaders) {
  if (!productId) return json({ error: 'Lipsește id-ul produsului.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/product/${productId}/images`, { headers: baseHeaders });
  if (!res.ok) return json({ imageUrl: null }, 200, corsHeaders);
  const data = await res.json();
  const first = (data.rows || [])[0];
  const ref = first && (first.tiny || first.miniature);
  return json({ imageUrl: (ref && ref.href) || null }, 200, corsHeaders);
}

// ================= ISTORIC ACHIZIȚII (per produs, la cerere) =================
async function handleHistory(productId, baseHeaders, corsHeaders) {
  if (!productId) return json({ error: 'Lipsește id-ul produsului.' }, 400, corsHeaders);
  const productHref = `${API}/entity/product/${productId}`;
  const url = `${API}/entity/supply?filter=assortment=${encodeURIComponent(productHref)}&limit=20&order=moment,desc&expand=positions,agent`;
  const res = await msFetch(url, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la citirea istoricului de achiziții', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const data = await res.json();
  const history = [];
  for (const doc of (data.rows || [])) {
    const posRows = (doc.positions && doc.positions.rows) || [];
    const match = posRows.find(p => extractId(p.assortment && p.assortment.meta && p.assortment.meta.href) === productId);
    if (!match) continue;
    history.push({
      date: doc.moment,
      supplier: (doc.agent && doc.agent.name) || 'Furnizor necunoscut',
      quantity: match.quantity,
      price: match.price / 100
    });
  }
  return json({ history }, 200, corsHeaders);
}

// ================= DIAGNOSTIC: comenzi client (pentru mesajul automat de recenzie) =================
// Doar citire. Verifică dacă comenzile clienților au telefon pe contraparte și ce statusuri există,
// ca să știm dacă un mesaj WhatsApp după "Livrat" e fezabil cu datele actuale. Telefoanele ies mascate.
function maskPhone(p) {
  const digits = String(p || '').replace(/\D/g, '');
  return digits ? '***' + digits.slice(-3) : '';
}

async function handleCustomerOrdersProbe(url, baseHeaders, corsHeaders) {
  const stateFilter = (url.searchParams.get('state') || '').toLowerCase();
  let metaRes, ordRes;
  try {
    [metaRes, ordRes] = await Promise.all([
      msFetch(`${API}/entity/customerorder/metadata`, { headers: baseHeaders }),
      msFetch(`${API}/entity/customerorder?limit=100&order=moment,desc&expand=agent,state`, { headers: baseHeaders }),
    ]);
  } catch (err) {
    return json({ error: 'Eroare de conectare la MoySklad', detail: String(err) }, 502, corsHeaders);
  }
  if (!ordRes.ok) return json({ error: 'Eroare la citirea comenzilor client', status: ordRes.status, detail: (await ordRes.text()).slice(0, 300) }, 502, corsHeaders);
  const meta = metaRes.ok ? await metaRes.json() : {};
  const states = (meta.states || []).map(s => s.name);
  const data = await ordRes.json();

  const rows = (data.rows || []).map(o => ({
    name: o.name,
    moment: o.moment,
    updated: o.updated,
    state: o.state ? o.state.name : null,
    hasPhone: !!(o.agent && o.agent.phone),
    phoneMasked: maskPhone(o.agent && o.agent.phone),
    hasEmail: !!(o.agent && o.agent.email),
  }));

  const byState = {};
  rows.forEach(r => { byState[r.state || '(fără status)'] = (byState[r.state || '(fără status)'] || 0) + 1; });
  const withPhone = rows.filter(r => r.hasPhone).length;
  const filtered = stateFilter ? rows.filter(r => (r.state || '').toLowerCase().indexOf(stateFilter) !== -1) : null;

  return json({
    states,
    summary: {
      totalChecked: rows.length,
      withPhone,
      byState,
      filtered: filtered ? { state: stateFilter, total: filtered.length, withPhone: filtered.filter(r => r.hasPhone).length } : undefined,
    },
    sample: (filtered || rows).slice(0, 15),
  }, 200, corsHeaders);
}

// ================= IMPORT COMANDĂ (Заказ поставщику, după număr) =================
async function handleOrderImport(orderNumber, baseHeaders, corsHeaders) {
  if (!orderNumber) return json({ error: 'Lipsește numărul comenzii.' }, 400, corsHeaders);
  // Numerotarea comenzilor din MoySklad se reia de la 0 în fiecare an, așa că filtrăm
  // și după anul curent — altfel căutarea după număr putea nimeri o comandă mai veche
  // cu același număr, din alt an.
  const year = new Date().getFullYear();
  const filterParts = [
    `name=${orderNumber}`,
    `moment>=${year}-01-01 00:00:00`,
    `moment<=${year}-12-31 23:59:59`
  ];
  const url = `${API}/entity/purchaseorder?` + filterParts.map(f => 'filter=' + encodeURIComponent(f)).join('&');
  const res = await msFetch(url, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la căutarea comenzii în MoySklad', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const data = await res.json();
  const found = (data.rows || [])[0];
  if (!found) return json({ error: 'Nu am găsit nicio comandă cu numărul „' + orderNumber + '” în MoySklad (Заказы поставщикам).' }, 404, corsHeaders);
  // expand nu se populează fiabil pe endpoint-ul de listă filtrat (la fel ca la imagini) —
  // cerem documentul individual, cu id-ul găsit, ca să avem sigur pozițiile și furnizorul.
  // Cerem direct expand=positions.assortment (nu doar positions) ca să avem numele/barcode-ul
  // fiecărui articol fără cereri separate — asta rezolvă și cazul frecvent în care poziția e o
  // MODIFICARE (variant), nu un produs simplu: o cerere separată la /entity/product/{id} pentru
  // o variantă dă 404 și linia rămânea fără nume ("produs necunoscut").
  const fullRes = await msFetch(`${API}/entity/purchaseorder/${found.id}?expand=positions,positions.assortment,agent`, { headers: baseHeaders });
  if (!fullRes.ok) return json({ error: 'Eroare la citirea detaliilor comenzii', status: fullRes.status, detail: await fullRes.text() }, 502, corsHeaders);
  const order = await fullRes.json();
  const posRows = (order.positions && order.positions.rows) || [];
  const lines = posRows.map((pos) => {
    const assortment = pos.assortment || {};
    const codes = (assortment.barcodes || []).map(b => Object.values(b)[0]).filter(Boolean);
    return {
      productId: extractId(assortment.meta && assortment.meta.href),
      name: assortment.name || '',
      barcode: codes[0] || '',
      code: assortment.code || assortment.article || '',
      quantity: pos.quantity,
      price: pos.price / 100
    };
  });
  return json({
    orderNumber: order.name,
    supplier: (order.agent && order.agent.name) || '',
    moyskladOrderId: order.id,
    sum: order.sum || 0,
    shippedSum: order.shippedSum || 0,
    lines: lines
  }, 200, corsHeaders);
}

// ================= STATUS COMANDĂ (verifică dacă a fost deja recepționată) =================
// MoySklad calculează automat shippedSum pe un Заказ поставщику pe măsură ce se creează
// Приемки (recepții de marfă) pe baza lui — dacă shippedSum a ajuns la sum, comanda a fost
// deja recepționată integral în depozit.
async function handleOrderStatus(orderId, baseHeaders, corsHeaders) {
  if (!orderId) return json({ error: 'Lipsește id-ul comenzii.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/purchaseorder/${orderId}`, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la verificarea comenzii', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const order = await res.json();
  const sum = order.sum || 0;
  const shippedSum = order.shippedSum || 0;
  return json({ sum, shippedSum, received: sum > 0 && shippedSum >= sum }, 200, corsHeaders);
}

// ================= CÎMPURILE DE PREȚ SETATE PE PRODUS ÎN MOYSKLAD =================
// Nu sînt atribute personalizate (attributemetadata), cum s-a presupus inițial — sînt TIPURI DE
// PREȚ (salePrices), fiecare cu propriul id intern + un externalCode. Aplicația (index.html,
// MS_PRICE_ATTRS) identifică fiecare cîmp după externalCode (UUID stabil, ales de utilizator la
// crearea tipului de preț în MoySklad), nu după id-ul intern al tipului. Excepție: "Закупочная
// цена" (sinecost final MDL) e cîmpul NATIV buyPrice, nu un tip de preț.
// Fiecare produs întoarce în salePrices TOATE tipurile de preț definite în cont (chiar cu value 0
// dacă nu au fost completate încă) — deci găsim/înlocuim direct intrarea potrivită după
// externalCode, fără să construim vreun meta.href manual (spre deosebire de atribute personalizate).
const BUY_PRICE_MDL_EXTCODE = 'bd72d8fc-55bc-11d9-848a-00112f43529a';

async function handleGetAttrs(productId, baseHeaders, corsHeaders) {
  if (!productId) return json({ error: 'Lipsește id-ul produsului.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/product/${productId}`, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la citirea produsului din MoySklad', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const data = await res.json();
  const attributes = {};
  for (const sp of (data.salePrices || [])) {
    const ec = sp.priceType && sp.priceType.externalCode;
    if (ec) attributes[ec] = sp.value / 100;
  }
  if (data.buyPrice && typeof data.buyPrice.value === 'number') attributes[BUY_PRICE_MDL_EXTCODE] = data.buyPrice.value / 100;
  return json({ attributes }, 200, corsHeaders);
}
// ================= LISTA REALĂ DE ATRIBUTE PERSONALIZATE DEFINITE ÎN MOYSKLAD (diagnostic) =================
async function handleAttrDefs(baseHeaders, corsHeaders) {
  const res = await msFetch(`${API}/entity/product/metadata/attributes`, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la citirea definițiilor de atribute', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const data = await res.json();
  const attributes = (data.rows || []).map(a => ({ id: a.id, name: a.name, type: a.type }));
  return json({ attributes }, 200, corsHeaders);
}
// ================= TIPURI DE PREȚ DEFINITE ÎN CONT (diagnostic) =================
async function handlePriceTypes(baseHeaders, corsHeaders) {
  const res = await msFetch(`${API}/context/companysettings/pricetype`, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la citirea tipurilor de preț', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const data = await res.json();
  return json({ priceTypes: data }, 200, corsHeaders);
}
// ================= PRODUS BRUT, NEFILTRAT (diagnostic) =================
async function handleRawProduct(productId, baseHeaders, corsHeaders) {
  if (!productId) return json({ error: 'Lipsește id-ul produsului.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/product/${productId}`, { headers: baseHeaders });
  if (!res.ok) return json({ error: 'Eroare la citirea produsului', status: res.status, detail: await res.text() }, 502, corsHeaders);
  const data = await res.json();
  return json(data, 200, corsHeaders);
}
// Scriem doar valorile cerute, dar PĂSTRÂND restul salePrices neatinse — MoySklad înlocuiește tot
// array-ul la un PUT, deci citim întîi valorile curente și înlocuim doar .value la intrarea cu
// externalCode-ul potrivit, păstrînd fiecare obiect priceType exact cum a venit de la MoySklad.
async function handleSetAttrs(body, baseHeaders, corsHeaders) {
  const productId = body && body.id;
  const updates = (body && body.attributes) || []; // [{ id: externalCode, value: număr real (MDL sau $, nu bani) }]
  if (!productId || !updates.length) return json({ error: 'Lipsește produsul sau lista de atribute.' }, 400, corsHeaders);
  // Validare și pe server (nu doar în browser): fiecare valoare trebuie să fie un număr finit, între 0 și
  // 10.000.000 — altfel o greșeală de client (NaN, text, valoare negativă sau absurdă) ar ajunge direct
  // în prețurile reale din MoySklad.
  for (const u of updates) {
    if (!u || typeof u.id !== 'string' || typeof u.value !== 'number' || !isFinite(u.value) || u.value < 0 || u.value > 10000000) {
      return json({ error: 'Valoare de preț invalidă pentru câmpul ' + (u && u.id) + '.' }, 400, corsHeaders);
    }
  }
  const getRes = await msFetch(`${API}/entity/product/${productId}`, { headers: baseHeaders });
  if (!getRes.ok) return json({ error: 'Eroare la citirea produsului din MoySklad', status: getRes.status, detail: await getRes.text() }, 502, corsHeaders);
  const current = await getRes.json();
  const salePrices = (current.salePrices || []).map(sp => Object.assign({}, sp));
  const patch = {};
  const notFound = [];
  for (const u of updates) {
    if (u.id === BUY_PRICE_MDL_EXTCODE) {
      patch.buyPrice = Object.assign({}, current.buyPrice, { value: Math.round(u.value * 100) });
      continue;
    }
    const idx = salePrices.findIndex(sp => sp.priceType && sp.priceType.externalCode === u.id);
    if (idx === -1) { notFound.push(u.id); continue; }
    salePrices[idx] = Object.assign({}, salePrices[idx], { value: Math.round(u.value * 100) });
  }
  if (notFound.length) return json({ error: 'Tip de preț necunoscut pe acest produs (externalCode): ' + notFound.join(', ') }, 400, corsHeaders);
  patch.salePrices = salePrices;
  const putRes = await msFetch(`${API}/entity/product/${productId}`, {
    method: 'PUT', headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  });
  const data = await putRes.json().catch(() => ({}));
  if (!putRes.ok) return json({ error: (data.errors && data.errors[0] && data.errors[0].error) || 'Eroare la salvarea prețurilor în MoySklad.', detail: data }, putRes.status, corsHeaders);
  // Confirmăm ce s-a salvat CU ADEVĂRAT, din răspunsul PUT — un 200 OK nu garantează că MoySklad
  // a păstrat exact valoarea trimisă (ex: un tip de preț needitabil manual, rotunjire proprie).
  // Clientul compară asta cu ce a cerut și marchează produsul dacă nu se potrivesc.
  const confirmed = {};
  const returnedSalePrices = data.salePrices || [];
  for (const u of updates) {
    if (u.id === BUY_PRICE_MDL_EXTCODE) {
      confirmed[u.id] = data.buyPrice ? data.buyPrice.value / 100 : null;
      continue;
    }
    const sp = returnedSalePrices.find(sp => sp.priceType && sp.priceType.externalCode === u.id);
    confirmed[u.id] = sp ? sp.value / 100 : null;
  }
  return json({ ok: true, confirmed }, 200, corsHeaders);
}

// ================= LINKURI SITE (sublime.md) + FEED DE PRODUSE PENTRU CHATGPT =================
// Legătura produs MoySklad ↔ pagina lui de pe site se face prin „sku"-ul din datele structurate
// (schema.org Product) ale paginii, care e chiar CODUL produsului din MoySklad. Linkul (RO) și poza
// paginii se salvează în două cîmpuri suplimentare ale produsului din MoySklad. (Feedul pentru ChatGPT
// nu mai folosește aceste cîmpuri: se ia din feedul Google al site-ului ECOM — vezi mai jos.)
const SITE_ORIGIN = 'https://sublime.md';
const SITE_PRODUCT_PREFIX = SITE_ORIGIN + '/ro/produse/';
const SITE_LINK_ATTR = 'Link site';
const SITE_IMAGE_ATTR = 'Poza site';
const SITE_SCAN_MAX_URLS = 40;      // planul gratuit Cloudflare permite 50 de subcereri per apel
// Site-ul e pe Hostinger, al cărui CDN (hcdn) răspunde 429 la cereri simultane și apoi blochează
// temporar (403) adresa care le-a trimis — citim STRICT o pagină pe rînd, cu pauză între ele, și ne
// oprim la primul refuz (panoul așteaptă și reia), ca să nu prelungim blocarea.
const SITE_SCAN_DELAY_MS = 400;
const SITE_LINKS_MAX_ITEMS = 100;   // produse per scriere în masă în MoySklad (o singură cerere)

function siteAttrValue(p, name) {
  const a = (p.attributes || []).find(x => x && x.name === name);
  return a && typeof a.value === 'string' && a.value ? a.value : null;
}
function isSiteProductUrl(u) {
  return typeof u === 'string' && u.length < 500 && u.indexOf(SITE_PRODUCT_PREFIX) === 0 && !/[\s"'<>]/.test(u);
}
function isSiteUrl(u) {
  return typeof u === 'string' && u.length < 500 && u.indexOf(SITE_ORIGIN + '/') === 0 && !/[\s"'<>]/.test(u);
}
async function siteFetchText(u) {
  const res = await fetch(u, { headers: { 'User-Agent': 'SublimePanouAchizitii/1.0 (+' + SITE_ORIGIN + ')' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.text();
}
function xmlLocs(xml) {
  const out = [];
  const re = /<loc>\s*([^<\s]+)\s*<\/loc>/g;
  let m;
  while ((m = re.exec(xml))) out.push(m[1].replace(/&amp;/g, '&'));
  return out;
}

// Toate paginile de produs (RO) din sitemap: sitemap.xml → sitemap-products.xml → un sitemap per categorie.
async function handleSiteProducts(corsHeaders) {
  let categorySitemaps;
  try {
    categorySitemaps = xmlLocs(await siteFetchText(SITE_ORIGIN + '/sitemap-products.xml')).filter(isSiteUrl);
  } catch (err) {
    return json({ error: 'Nu am putut citi sitemap-ul site-ului (' + String(err && err.message || err) + ').' }, 502, corsHeaders);
  }
  if (!categorySitemaps.length) return json({ error: 'Sitemap-ul de produse al site-ului e gol sau are alt format.' }, 502, corsHeaders);
  if (categorySitemaps.length > 45) return json({ error: 'Sitemap-ul are prea multe părți (' + categorySitemaps.length + ') pentru o singură citire.' }, 502, corsHeaders);
  const urls = new Set();
  // Cîte 2 simultan (protecția Hostinger a site-ului refuză rafalele; Cloudflare ține oricum max. 6 conexiuni deschise; restul așteaptă la coadă și
  // le expira timeout-ul în spatele sitemap-urilor mari, de ~2 MB), plus o a doua încercare pentru eșuate.
  async function readAll(list) {
    const failed = [];
    let next = 0;
    async function worker() {
      while (next < list.length) {
        const sm = list[next++];
        try {
          for (const u of xmlLocs(await siteFetchText(sm))) if (isSiteProductUrl(u)) urls.add(u);
        } catch (err) { failed.push(sm); }
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, list.length) }, worker));
    return failed;
  }
  let failed = await readAll(categorySitemaps);
  if (failed.length) failed = await readAll(failed);
  // Dacă o parte a sitemap-ului nu s-a putut citi, raportăm — altfel produsele din ea ar părea „fără pagină".
  return json({ urls: Array.from(urls).sort(), sitemaps: categorySitemaps.length, failedSitemaps: failed }, 200, corsHeaders);
}

// Extrage din pagina de produs blocul schema.org „Product" (sku, nume, poză, preț, disponibilitate).
function parseProductPage(html) {
  const re = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    let data;
    try { data = JSON.parse(m[1]); } catch (e) { continue; }
    const list = Array.isArray(data) ? data : [data];
    for (const d of list) {
      if (!d || d['@type'] !== 'Product') continue;
      const img = Array.isArray(d.image) ? d.image[0] : d.image;
      const offer = Array.isArray(d.offers) ? d.offers[0] : d.offers;
      const price = offer && offer.price != null ? Number(offer.price) : null;
      return {
        sku: d.sku != null ? String(d.sku).trim() : '',
        name: typeof d.name === 'string' ? d.name : '',
        image: typeof img === 'string' && img ? (img.indexOf('http') === 0 ? img : SITE_ORIGIN + (img[0] === '/' ? '' : '/') + img) : null,
        price: Number.isFinite(price) ? price : null,
        inStock: offer && typeof offer.availability === 'string' ? /InStock/i.test(offer.availability) : null
      };
    }
  }
  return null;
}

async function handleSiteScan(body, corsHeaders) {
  const urls = Array.isArray(body && body.urls) ? body.urls : [];
  if (!urls.length) return json({ error: 'Lipsește lista de pagini.' }, 400, corsHeaders);
  if (urls.length > SITE_SCAN_MAX_URLS) return json({ error: 'Maximum ' + SITE_SCAN_MAX_URLS + ' pagini per cerere.' }, 400, corsHeaders);
  // Citim DOAR pagini de produs de pe sublime.md — Worker-ul nu devine un proxy deschis pentru orice adresă.
  const bad = urls.find(u => !isSiteProductUrl(u));
  if (bad) return json({ error: 'Adresă nepermisă: ' + String(bad).slice(0, 120) }, 400, corsHeaders);
  // Paginile neîncercate (după un refuz) NU apar în „items" — panoul le trimite din nou mai tîrziu.
  const items = [];
  let blocked = null;
  for (let i = 0; i < urls.length; i++) {
    const u = urls[i];
    if (i > 0) await sleep(SITE_SCAN_DELAY_MS);
    try {
      const info = parseProductPage(await siteFetchText(u));
      items.push(info ? Object.assign({ url: u }, info) : { url: u, error: 'Pagina nu are date de produs (schema.org).' });
    } catch (err) {
      const msg = String(err && err.message || err);
      if (/HTTP (403|429|503)/.test(msg)) { blocked = msg; break; }
      items.push({ url: u, error: msg });
    }
  }
  return json({ items, blocked }, 200, corsHeaders);
}

// Creează (o singură dată) cîmpurile suplimentare „Link site" și „Poza site" pe produse. Idempotent:
// dacă există deja (după nume), le refolosește — apăsat de două ori nu creează duplicate.
async function ensureSiteAttrs(baseHeaders) {
  const res = await msFetch(`${API}/entity/product/metadata/attributes`, { headers: baseHeaders });
  if (!res.ok) throw new Error('Eroare la citirea cîmpurilor suplimentare din MoySklad: ' + res.status + ' ' + (await res.text()).slice(0, 300));
  const rows = (await res.json()).rows || [];
  const out = {};
  for (const name of [SITE_LINK_ATTR, SITE_IMAGE_ATTR]) {
    let a = rows.find(r => r.name === name);
    if (a && a.type !== 'link') throw new Error('Cîmpul „' + name + '" există deja în MoySklad, dar are tipul „' + a.type + '" în loc de „link". Redenumește-l sau schimbă-i tipul în MoySklad.');
    if (!a) {
      const cr = await msFetch(`${API}/entity/product/metadata/attributes`, {
        method: 'POST', headers: { ...baseHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, type: 'link', required: false, show: true })
      });
      const data = await cr.json().catch(() => ({}));
      if (!cr.ok) throw new Error('Nu am putut crea cîmpul „' + name + '" în MoySklad: ' + ((data.errors && data.errors[0] && data.errors[0].error) || cr.status));
      a = data;
    }
    out[name] = { href: a.meta.href, type: 'attributemetadata', mediaType: 'application/json' };
  }
  return out;
}
async function handleEnsureSiteAttrs(baseHeaders, corsHeaders) {
  try {
    const attrs = await ensureSiteAttrs(baseHeaders);
    return json({ ok: true, linkAttr: attrs[SITE_LINK_ATTR].href, imageAttr: attrs[SITE_IMAGE_ATTR].href }, 200, corsHeaders);
  } catch (err) {
    return json({ error: String(err && err.message || err) }, 502, corsHeaders);
  }
}

// Scrie linkul (și poza) pe pînă la 100 de produse dintr-o singură cerere MoySklad (actualizare în masă).
// Se trimit DOAR cele două cîmpuri — restul atributelor și prețurile produsului rămîn neatinse.
// Idempotent: scrierea aceleiași valori de două ori lasă produsul identic.
async function handleSetSiteLinks(body, baseHeaders, corsHeaders) {
  const items = Array.isArray(body && body.items) ? body.items : [];
  if (!items.length) return json({ error: 'Lipsește lista de produse.' }, 400, corsHeaders);
  if (items.length > SITE_LINKS_MAX_ITEMS) return json({ error: 'Maximum ' + SITE_LINKS_MAX_ITEMS + ' produse per cerere.' }, 400, corsHeaders);
  for (const it of items) {
    if (!it || typeof it.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(it.id)) return json({ error: 'Id de produs invalid.' }, 400, corsHeaders);
    if (!isSiteProductUrl(it.link)) return json({ error: 'Link invalid pentru produsul ' + it.id + ' (trebuie să înceapă cu ' + SITE_PRODUCT_PREFIX + ').' }, 400, corsHeaders);
    if (it.image != null && !isSiteUrl(it.image)) return json({ error: 'Link de poză invalid pentru produsul ' + it.id + '.' }, 400, corsHeaders);
  }
  let attrs;
  try { attrs = await ensureSiteAttrs(baseHeaders); }
  catch (err) { return json({ error: String(err && err.message || err) }, 502, corsHeaders); }

  const payload = items.map(it => {
    const a = [{ meta: attrs[SITE_LINK_ATTR], value: it.link }];
    if (it.image) a.push({ meta: attrs[SITE_IMAGE_ATTR], value: it.image });
    return { meta: { href: `${API}/entity/product/${it.id}`, type: 'product', mediaType: 'application/json' }, attributes: a };
  });
  const res = await msFetch(`${API}/entity/product`, {
    method: 'POST', headers: { ...baseHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => null);
  if (!res.ok && !Array.isArray(data)) {
    return json({ error: (data && data.errors && data.errors[0] && data.errors[0].error) || ('Eroare MoySklad ' + res.status + ' la salvarea linkurilor.') }, res.status === 429 ? 429 : 502, corsHeaders);
  }
  // Confirmăm per produs ce a salvat MoySklad cu adevărat (răspunsul conține produsele actualizate,
  // sau un obiect cu „errors" pentru cele refuzate), în aceeași ordine ca cererea.
  const results = items.map((it, i) => {
    const r = Array.isArray(data) ? data[i] : null;
    if (!r) return { id: it.id, ok: false, error: 'Fără răspuns de la MoySklad pentru acest produs.' };
    if (r.errors) return { id: it.id, ok: false, error: (r.errors[0] && r.errors[0].error) || 'Refuzat de MoySklad.' };
    const savedLink = siteAttrValue(r, SITE_LINK_ATTR);
    const savedImage = siteAttrValue(r, SITE_IMAGE_ATTR);
    if (savedLink !== it.link) return { id: it.id, ok: false, error: 'MoySklad nu a păstrat linkul trimis.' };
    return { id: it.id, ok: true, link: savedLink, image: savedImage };
  });
  return json({ results }, 200, corsHeaders);
}

function csvCell(v) {
  const s = v == null ? '' : String(v).replace(/[\r\n\t]+/g, ' ').trim();
  return /[",;]/.test(s) || s !== s.trim() ? '"' + s.replace(/"/g, '""') + '"' : s;
}
// GTIN real: 8/12/13/14 cifre, cu cifra de control corectă. Se exclud codurile EAN-13 cu prefix 20–29
// (ex: 2000000064208) — sînt coduri interne de magazin („restricted circulation"), nu identificatori reali
// de produs; ChatGPT/Google le marchează ca invalide.
function gtinCheckDigitOk(c) {
  let sum = 0;
  for (let i = c.length - 2, w = 3; i >= 0; i--, w = 4 - w) sum += Number(c[i]) * w;
  return (10 - (sum % 10)) % 10 === Number(c[c.length - 1]);
}
function cleanGtin(v) {
  const c = String(v == null ? '' : v).trim();
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(c)) return '';
  if (c.length === 13 && /^2\d/.test(c)) return '';
  return gtinCheckDigitOk(c) ? c : '';
}

// ================= FEED CHATGPT DIN FEEDUL GOOGLE AL SITE-ULUI (ECOM) =================
// Sursa: feedul Google Merchant (XML) generat de platforma ECOM a site-ului. Adresa lui conține un token,
// deci stă în secretul ECOM_FEED_URL al Worker-ului, nu în cod. Feedul CSV pregătit se ține în KV
// (binding FEED_KV), regenerat la fiecare 6 ore de Cron Trigger-ul FEED_CRON, ca linkul să răspundă
// imediat. Fără KV, feedul se generează la fiecare cerere (merge, dar mai încet).
const FEED_CRON = '0 */6 * * *';
const FEED_KV_KEY = 'chatgpt_feed_csv';
const FEED_STATUS_KEY = 'chatgpt_feed_status';
const FEED_STALE_MS = 12 * 3600 * 1000;      // dacă cron-ul n-a mers 12 ore, regenerăm în fundal la prima cerere
const FEED_MIN_REFRESH_MS = 5 * 60 * 1000;   // ?refresh=1 cel mult o dată la 5 minute (limita de scrieri KV)
const FEED_MIN_KEEP_RATIO = 0.5;             // nu înlocuim feedul bun cu unul care are sub jumătate din produse
const FEED_HEADER = ['item_id', 'title', 'description', 'url', 'image_url', 'additional_image_urls', 'brand', 'gtin', 'identifier_exists', 'price', 'availability', 'condition', 'product_category', 'seller_name', 'seller_url', 'store_country', 'target_countries'];
const AVAILABILITY_MAP = { 'in stock': 'in_stock', 'out of stock': 'out_of_stock', 'preorder': 'pre_order', 'pre order': 'pre_order', 'backorder': 'backorder' };

function decodeXmlText(s) {
  if (s == null) return '';
  let t = String(s);
  const cdata = /^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/.exec(t);
  if (cdata) return cdata[1];
  return t.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'amp') return '&';
    if (k === 'lt') return '<';
    if (k === 'gt') return '>';
    if (k === 'quot') return '"';
    if (k === 'apos') return "'";
    if (k === 'nbsp') return ' ';
    const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : m;
  });
}
function plainText(html, max) {
  // Descrierea poate conține HTML (decodat din entități): scoatem etichetele și entitățile rămase.
  let t = decodeXmlText(html).replace(/<\s*(br|\/p|\/li|\/div|\/h\d)\b[^>]*>/gi, ' ').replace(/<[^>]*>/g, ' ');
  t = decodeXmlText(t).replace(/\s+/g, ' ').trim();
  return max && t.length > max ? t.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : t;
}
function xmlTags(item, tag) {
  const re = new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>', 'g');
  const out = [];
  let m;
  while ((m = re.exec(item))) out.push(decodeXmlText(m[1]).trim());
  return out;
}
function parsePrice(raw) {
  const m = /([\d]+(?:[.,]\d+)?)\s*([A-Z]{3})?/.exec(String(raw || ''));
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  return Number.isFinite(n) ? { value: n, currency: m[2] || 'MDL' } : null;
}

async function buildChatGptFeed(env) {
  const src = env.ECOM_FEED_URL;
  if (!src) throw new Error('Secretul ECOM_FEED_URL (adresa feedului Google al site-ului) nu e configurat pe Worker.');
  const res = await fetch(src, { headers: { 'User-Agent': 'SublimePanouAchizitii/1.0 (+' + SITE_ORIGIN + ')' }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error('Feedul Google al site-ului a răspuns HTTP ' + res.status + '.');
  const xml = await res.text();
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/g) || [];
  if (!items.length) throw new Error('Feedul Google al site-ului nu conține niciun produs (<item>) — format schimbat sau răspuns de eroare.');
  const lines = [FEED_HEADER.join(',')];
  const skipped = { noLink: 0, noImage: 0, noPrice: 0 };
  for (const it of items) {
    const one = (tag) => xmlTags(it, tag)[0] || '';
    const link = one('g:link');
    if (!link) { skipped.noLink++; continue; }
    const image = one('g:image_link');
    if (!image) { skipped.noImage++; continue; }
    const price = parsePrice(one('g:price'));
    if (!price || !(price.value > 0)) { skipped.noPrice++; continue; }
    const gtin = cleanGtin(one('g:gtin'));
    const avRaw = one('g:availability').toLowerCase().replace(/_/g, ' ');
    lines.push([
      one('g:id'),
      plainText(one('g:title')),
      plainText(one('g:description'), 5000),
      link,
      image,
      xmlTags(it, 'g:additional_image_link').filter(Boolean).join(','),
      one('g:brand'),
      gtin,
      gtin ? 'true' : 'false',
      price.value.toFixed(2) + ' ' + price.currency,
      AVAILABILITY_MAP[avRaw] || 'out_of_stock',
      'new',
      plainText(one('g:product_type')),
      'Sublime',
      SITE_ORIGIN,
      'MD',
      'MD'
    ].map(csvCell).join(','));
  }
  return { csv: lines.join('\n') + '\n', count: lines.length - 1, sourceItems: items.length, skipped, generatedAt: new Date().toISOString() };
}

// Generează feedul și îl salvează în KV. Nu înlocuiește un feed bun cu unul gol/trunchiat (ex: site în
// mentenanță) — păstrează ultimul feed bun și notează eroarea în statusul din KV.
async function refreshChatGptFeed(env) {
  const kv = env.FEED_KV;
  let feed;
  try {
    feed = await buildChatGptFeed(env);
    if (kv) {
      const prev = await kv.getWithMetadata(FEED_KV_KEY);
      const prevCount = prev && prev.metadata && prev.metadata.count;
      if (prevCount && feed.count < prevCount * FEED_MIN_KEEP_RATIO) {
        throw new Error('Feedul nou are doar ' + feed.count + ' produse față de ' + prevCount + ' — păstrez feedul anterior.');
      }
      const meta = { generatedAt: feed.generatedAt, count: feed.count, sourceItems: feed.sourceItems, skipped: feed.skipped };
      await kv.put(FEED_KV_KEY, feed.csv, { metadata: meta });
      await kv.put(FEED_STATUS_KEY, JSON.stringify({ ok: true, at: feed.generatedAt, count: feed.count, skipped: feed.skipped }));
    }
    return feed;
  } catch (err) {
    if (kv) await kv.put(FEED_STATUS_KEY, JSON.stringify({ ok: false, at: new Date().toISOString(), error: String(err && err.message || err) })).catch(() => {});
    throw err;
  }
}

function feedResponse(csv, meta, url, corsHeaders, extra) {
  const skipped = (meta && meta.skipped) || {};
  const headers = {
    ...corsHeaders,
    'Content-Type': 'text/csv; charset=utf-8',
    'Cache-Control': 'public, max-age=300',
    'X-Feed-Products': String((meta && meta.count) || 0),
    'X-Feed-Generated-At': (meta && meta.generatedAt) || '',
    'X-Feed-Skipped-No-Link': String(skipped.noLink || 0),
    'X-Feed-Skipped-No-Image': String(skipped.noImage || 0),
    'X-Feed-Skipped-No-Price': String(skipped.noPrice || 0),
    'Access-Control-Expose-Headers': 'X-Feed-Products, X-Feed-Generated-At, X-Feed-Skipped-No-Link, X-Feed-Skipped-No-Image, X-Feed-Skipped-No-Price, X-Feed-Cache',
    ...(extra || {})
  };
  if (url.searchParams.get('download') === '1') headers['Content-Disposition'] = 'attachment; filename="sublime-produse-chatgpt.csv"';
  return new Response(csv, { status: 200, headers });
}

// ?feed=chatgpt → CSV din KV (răspuns imediat); &download=1 → ca fișier; &refresh=1 → regenerare acum
// (cel mult o dată la 5 minute); &status=1 → JSON cu data și rezultatul ultimei generări.
async function handleProductFeed(url, env, ctx, corsHeaders) {
  const kv = env.FEED_KV;
  if (url.searchParams.get('status') === '1') {
    const st = kv ? await kv.get(FEED_STATUS_KEY, 'json') : null;
    return json({ kv: !!kv, sourceConfigured: !!env.ECOM_FEED_URL, status: st }, 200, corsHeaders);
  }
  if (!kv) {
    // Fără KV legat: generăm la fiecare cerere.
    try {
      const feed = await buildChatGptFeed(env);
      return feedResponse(feed.csv, feed, url, corsHeaders, { 'X-Feed-Cache': 'none' });
    } catch (err) {
      return json({ error: 'Nu am putut genera feedul ChatGPT', detail: String(err && err.message || err) }, 502, corsHeaders);
    }
  }
  const cached = await kv.getWithMetadata(FEED_KV_KEY);
  const meta = cached && cached.metadata;
  const age = meta && meta.generatedAt ? Date.now() - Date.parse(meta.generatedAt) : Infinity;
  const wantRefresh = url.searchParams.get('refresh') === '1' && age > FEED_MIN_REFRESH_MS;
  if (cached && cached.value && !wantRefresh) {
    if (age > FEED_STALE_MS && ctx) ctx.waitUntil(refreshChatGptFeed(env).catch(() => {}));
    return feedResponse(cached.value, meta, url, corsHeaders, { 'X-Feed-Cache': age > FEED_STALE_MS ? 'stale' : 'hit' });
  }
  try {
    const feed = await refreshChatGptFeed(env);
    return feedResponse(feed.csv, feed, url, corsHeaders, { 'X-Feed-Cache': 'refreshed' });
  } catch (err) {
    // Dacă regenerarea eșuează dar avem un feed vechi, îl servim pe acela (mai bine vechi decît nimic).
    if (cached && cached.value) return feedResponse(cached.value, meta, url, corsHeaders, { 'X-Feed-Cache': 'stale-error' });
    return json({ error: 'Nu am putut genera feedul ChatGPT', detail: String(err && err.message || err) }, 502, corsHeaders);
  }
}

// ================= SCRIERE: BRANDURI (grupuri de produse) =================
async function handleCreateFolder(body, baseHeaders, corsHeaders) {
  const name = (body && body.name || '').trim();
  if (!name) return json({ error: 'Numele brandului e obligatoriu.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/productfolder`, {
    method: 'POST', headers: { ...baseHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return json({ error: (data.errors && data.errors[0] && data.errors[0].error) || 'Eroare la crearea brandului.', detail: data }, res.status, corsHeaders);
  return json({ id: data.id, name: data.name }, 200, corsHeaders);
}
async function handleRenameFolder(body, baseHeaders, corsHeaders) {
  const id = body && body.id, name = (body && body.name || '').trim();
  if (!id || !name) return json({ error: 'Lipsește id-ul sau numele nou.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/productfolder/${id}`, {
    method: 'PUT', headers: { ...baseHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return json({ error: (data.errors && data.errors[0] && data.errors[0].error) || 'Eroare la redenumirea brandului.', detail: data }, res.status, corsHeaders);
  return json({ id: data.id, name: data.name }, 200, corsHeaders);
}
async function handleDeleteFolder(body, baseHeaders, corsHeaders) {
  const id = body && body.id;
  if (!id) return json({ error: 'Lipsește id-ul brandului.' }, 400, corsHeaders);
  const res = await msFetch(`${API}/entity/productfolder/${id}`, { method: 'DELETE', headers: baseHeaders });
  if (res.status === 204 || res.ok) return json({ ok: true }, 200, corsHeaders);
  const detail = await res.text();
  return json({ error: 'Nu am putut șterge brandul — probabil mai conține produse.', detail }, res.status, corsHeaders);
}

// ================= SCRIERE: PRODUSE (arhivare / ștergere, în masă) =================
async function handleSetArchived(body, baseHeaders, corsHeaders) {
  const ids = (body && body.ids) || [];
  const archived = !!(body && body.archived);
  if (!ids.length) return json({ error: 'Lipsește lista de produse.' }, 400, corsHeaders);
  const results = await Promise.all(ids.map(async (id) => {
    const res = await msFetch(`${API}/entity/product/${id}`, {
      method: 'PUT', headers: { ...baseHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify({ archived })
    });
    return { id, ok: res.ok, detail: res.ok ? null : await res.text() };
  }));
  const failed = results.filter(r => !r.ok);
  return json({ ok: failed.length === 0, updated: results.length - failed.length, failed }, 200, corsHeaders);
}
async function handleDeleteProducts(body, baseHeaders, corsHeaders) {
  const ids = (body && body.ids) || [];
  if (!ids.length) return json({ error: 'Lipsește lista de produse.' }, 400, corsHeaders);
  const results = await Promise.all(ids.map(async (id) => {
    const res = await msFetch(`${API}/entity/product/${id}`, { method: 'DELETE', headers: baseHeaders });
    return { id, ok: res.status === 204 || res.ok, detail: (res.status === 204 || res.ok) ? null : await res.text() };
  }));
  const failed = results.filter(r => !r.ok);
  return json({ ok: failed.length === 0, deleted: results.length - failed.length, failed }, 200, corsHeaders);
}

// ================= RECONCILIERE ZILNICĂ CARD (bancă/POS vs MoySklad) =================
// Compară, pentru ziua precedentă, suma de card încasată real în magazin (bancă/IntelectSoft)
// cu suma de card închisă în tura de casă din MoySklad (câmpul proceedsNoCash de pe retailshift).
async function handleReconcile(baseHeaders, corsHeaders, env, send) {
  const report = await buildReconcileReport(baseHeaders, env);
  if (send) {
    const telegram = await sendTelegramMessage(formatReconcileMessage(report), env);
    return json({ report, telegram }, 200, corsHeaders);
  }
  return json(report, 200, corsHeaders);
}

async function buildReconcileReport(baseHeaders, env) {
  const { yesterdayStr, todayStr } = chisinauYesterdayRange();
  const stores = await Promise.all(RECONCILE_STORES.map(async (name) => {
    const storeId = await resolveRetailStoreId(name, baseHeaders);
    if (!storeId) return { name, error: 'Punctul de vânzare nu a fost găsit în MoySklad (verifică numele).' };
    const cardMoySklad = await sumCardRevenue(storeId, yesterdayStr, todayStr, baseHeaders);
    if (cardMoySklad == null) return { name, error: 'Eroare la citirea turelor de casă din MoySklad.' };
    const cardBank = await getBankCardTotal(name, yesterdayStr, env);
    return { name, cardMoySklad, cardBank: cardBank.value, cardBankError: cardBank.error };
  }));
  return { date: yesterdayStr, stores };
}

// Data de "ieri" în fusul orar Chișinău (indiferent de ora UTC la care rulează Worker-ul).
function chisinauYesterdayRange() {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Chisinau', year: 'numeric', month: '2-digit', day: '2-digit' });
  const todayStr = fmt.format(new Date());
  const [y, m, d] = todayStr.split('-').map(Number);
  // folosim ora 12:00 UTC ca reper, ca să evităm ambiguități la schimbarea orei de vară/iarnă
  const yesterdayStr = fmt.format(new Date(Date.UTC(y, m - 1, d, 12) - 24 * 3600 * 1000));
  return { yesterdayStr, todayStr };
}

async function resolveRetailStoreId(name, baseHeaders) {
  const res = await msFetch(`${API}/entity/retailstore?filter=${encodeURIComponent('name=' + name)}`, { headers: baseHeaders });
  if (!res.ok) return null;
  const data = await res.json();
  const row = (data.rows || [])[0];
  return row ? row.id : null;
}

async function sumCardRevenue(storeId, startDateStr, endDateStr, baseHeaders) {
  const storeHref = `${API}/entity/retailstore/${storeId}`;
  const filters = [
    `retailStore=${storeHref}`,
    `closeDate>=${startDateStr} 00:00:00`,
    `closeDate<${endDateStr} 00:00:00`
  ];
  const url = `${API}/entity/retailshift?` + filters.map(f => 'filter=' + encodeURIComponent(f)).join('&') + '&limit=100';
  const res = await msFetch(url, { headers: baseHeaders });
  if (!res.ok) return null;
  const data = await res.json();
  return (data.rows || []).reduce((sum, r) => sum + (Number(r.proceedsNoCash) || 0), 0);
}

// ================= SIA "e-Factura" (SFS) — punte SOAP, fază de conectivitate =================
// Serviciul e SOAP/WCF (basicHttpBinding, TransportWithMessageCredential) — autentificarea se face
// prin WS-Security UsernameToken în antetul SOAP, nu Basic Auth pe HTTP. Namespace-urile exacte
// (ex. "http://tempuri.org/") NU sunt încă verificate contra WSDL-ului real al contului — de-aia
// ?efactura_wsdl=1 aduce WSDL-ul brut (de obicei accesibil fără autentificare) și ?efactura_test=1
// întoarce XML-ul de răspuns BRUT, necontrolat, ca să vedem exact ce vine înapoi înainte să scriem
// un parser — nu presupunem un format de răspuns pe care nu l-am văzut niciodată.
// Domeniul de mai jos e cel confirmat oficial de SFS (email 2026-09, cerere TT1653260): mediul de
// test al platformei API este https://apiefactura-pre.sfs.md/ — diferă de exemplul din ghidul PDF
// (api-test.fisc.md), care era doar ilustrativ. Calea exactă a serviciului (.svc) NU e confirmată
// încă — de-aia handleEFacturaWsdl încearcă mai multe variante în loc să presupună una singură.
// IMPORTANT: SFS a confirmat că restricția de IP se aplică pe mediul de test — accesul a fost
// acordat pentru IP-ul declarat în formular (cel al stației de lucru), NU pentru IP-urile variabile
// ale Cloudflare Workers. Primul test e foarte probabil să fie blocat la nivel de rețea până
// clarificăm cu SFS un interval de IP-uri acceptat sau rutăm apelurile printr-un IP fix.
const EFACTURA_DEFAULT_URL = 'https://apiefactura-pre.sfs.md';

// SFS cere IP static la whitelisting, iar Cloudflare Workers nu are unul (egress distribuit pe
// rețeaua globală) — confirmat direct de eroarea 403 la testul inițial. Soluția: un mic releu PHP
// găzduit pe hosting-ul existent (sublime.md), cu IP fix, care retransmite cererea către SFS.
// Dacă EFACTURA_RELAY_URL/EFACTURA_RELAY_SECRET nu sunt setate, cade automat pe fetch direct
// (util dacă SFS acceptă vreodată intervalul de IP-uri Cloudflare, fără să mai schimbăm codul).
function base64EncodeUtf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

async function relayFetch(targetUrl, opts, env) {
  const relayUrl = env.EFACTURA_RELAY_URL;
  const relaySecret = env.EFACTURA_RELAY_SECRET;
  if (!relayUrl || !relaySecret) {
    return fetch(targetUrl, { method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
  }
  const form = new URLSearchParams();
  form.set('url', targetUrl);
  form.set('method', opts.method || 'GET');
  form.set('headers', JSON.stringify(opts.headers || {}));
  // Base64 — hosting-ul releului blochează cererile POST cu XML brut în corp (filtru anti-XXE),
  // chiar și pe conținut nevinovat. Codificarea evită acel filtru fără să schimbe datele efective.
  form.set('body_b64', base64EncodeUtf8(opts.body || ''));
  return fetch(relayUrl, {
    method: 'POST',
    headers: { 'X-Relay-Secret': relaySecret, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
}

function escapeXml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
}
function soapEnvelope(user, password, bodyXml) {
  // Politica de securitate din WSDL cere explicit <sp:IncludeTimestamp/> — un <wsu:Timestamp>
  // (creare + expirare) e obligatoriu în antetul WS-Security, pe lângă UsernameToken. Fără el,
  // serviciul pare să eșueze cu o eroare nemanipulată (500) doar la cereri text/xml recunoscute
  // corect ca SOAP — alte Content-Type sunt respinse mai devreme, înainte de validarea securității.
  // Ghidul PDF al SFS nu arată niciodată XML-ul construit manual — exemplele lor (C#) folosesc
  // ServiceClient generat de .NET WCF, care construiește singur antetul de securitate, cu un
  // format specific: Timestamp cu milisecunde, și UsernameToken cu atribut wsu:Id propriu.
  // Aproximăm aici acel format exact, nu doar structura minimă din specificația WS-Security.
  const created = new Date();
  const expires = new Date(created.getTime() + 5 * 60 * 1000);
  const iso = d => d.toISOString(); // păstrează milisecundele, ex. 2026-09-17T10:00:00.000Z
  const usernameTokenId = 'uuid-' + crypto.randomUUID() + '-1';
  return `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
  <soap:Header>
    <wsse:Security soap:mustUnderstand="1">
      <wsu:Timestamp wsu:Id="_0">
        <wsu:Created>${iso(created)}</wsu:Created>
        <wsu:Expires>${iso(expires)}</wsu:Expires>
      </wsu:Timestamp>
      <wsse:UsernameToken wsu:Id="${usernameTokenId}">
        <wsse:Username>${escapeXml(user)}</wsse:Username>
        <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordText">${escapeXml(password)}</wsse:Password>
      </wsse:UsernameToken>
    </wsse:Security>
  </soap:Header>
  <soap:Body>
${bodyXml}
  </soap:Body>
</soap:Envelope>`;
}
async function callEFactura(soapAction, bodyXml, env) {
  // Adresa reală de mesagerie SOAP, confirmată din <soap:address location="..."/> în WSDL —
  // diferă de rădăcina domeniului (care servește doar metadata la ?singleWsdl/?wsdl).
  const base = (env.EFACTURA_API_URL || EFACTURA_DEFAULT_URL).replace(/\/+$/, '');
  const apiUrl = base.endsWith('.svc') ? base : base + '/Service.svc';
  const user = env.EFACTURA_USER;
  const password = env.EFACTURA_PASSWORD;
  if (!user || !password) return { ok: false, error: 'Lipsesc secretele EFACTURA_USER / EFACTURA_PASSWORD pe Worker.' };
  const envelope = soapEnvelope(user, password, bodyXml);
  let res;
  try {
    res = await relayFetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8', 'SOAPAction': soapAction },
      body: envelope,
    }, env);
  } catch (err) {
    return { ok: false, error: 'Eroare de conectare la SIA e-Factura', detail: String(err) };
  }
  const text = await res.text();
  return { ok: res.ok, status: res.status, raw: text };
}

// Diagnostic — aduce WSDL-ul brut al serviciului (de obicei public, fără autentificare), ca să
// confirmăm namespace-urile și numele exacte ale elementelor înainte de a construi restul metodelor.
// Calea exactă a serviciului nu e confirmată — încercăm mai multe variante uzuale pentru WCF.
async function handleEFacturaWsdl(corsHeaders, env) {
  const base = (env.EFACTURA_API_URL || EFACTURA_DEFAULT_URL).replace(/\/+$/, '');
  const candidates = [
    base + '?singleWsdl',
    base + '?wsdl',
    base + '/Service.svc?singleWsdl',
    base + '/Service.svc?wsdl',
  ];
  const attempts = [];
  for (const candidateUrl of candidates) {
    try {
      const res = await relayFetch(candidateUrl, { method: 'GET' }, env);
      const contentType = res.headers.get('content-type') || '';
      const looksLikeWsdl = res.ok && contentType.indexOf('xml') !== -1;
      if (looksLikeWsdl) {
        const text = await res.text();
        return new Response(text, { status: res.status, headers: { ...corsHeaders, 'Content-Type': 'application/xml' } });
      }
      attempts.push({ url: candidateUrl, status: res.status, contentType });
    } catch (err) {
      attempts.push({ url: candidateUrl, error: String(err) });
    }
  }
  return json({ error: 'Niciuna dintre variantele de URL încercate nu a întors un WSDL valid.', attempts }, 502, corsHeaders);
}

// Test de conectivitate — GetTaxpayersInfo pe un singur IDNO, doar citire, fără nicio factură reală.
async function handleEFacturaTest(url, corsHeaders, env) {
  const idno = url.searchParams.get('idno');
  if (!idno) return json({ error: 'Lipsește parametrul idno (codul fiscal de testat), ex: ?efactura_test=1&idno=1002600004030' }, 400, corsHeaders);
  const bodyXml = `    <GetTaxpayersInfo xmlns="http://tempuri.org/">
      <request xmlns:a="http://tempuri.org/">
        <a:RequestId>${crypto.randomUUID()}</a:RequestId>
        <a:FiscalCodes xmlns:b="http://schemas.microsoft.com/2003/10/Serialization/Arrays">
          <b:string>${escapeXml(idno)}</b:string>
        </a:FiscalCodes>
      </request>
    </GetTaxpayersInfo>`;
  const result = await callEFactura('http://tempuri.org/IService/GetTaxpayersInfo', bodyXml, env);
  return json(result, result.ok ? 200 : 502, corsHeaders);
}

// Diagnostic — încearcă mai multe variante de headere HTTP pe aceeași cerere reală (aceleași
// credențiale, același body), ca să vedem dintr-o singură rundă dacă vreo combinație produce un
// răspuns diferit de eroarea 500 generică. Nu presupune care variantă e corectă — doar le compară.
async function handleEFacturaProbe(url, corsHeaders, env) {
  const idno = url.searchParams.get('idno');
  if (!idno) return json({ error: 'Lipsește parametrul idno' }, 400, corsHeaders);
  const user = env.EFACTURA_USER;
  const password = env.EFACTURA_PASSWORD;
  if (!user || !password) return json({ error: 'Lipsesc secretele EFACTURA_USER / EFACTURA_PASSWORD.' }, 400, corsHeaders);

  const base = (env.EFACTURA_API_URL || EFACTURA_DEFAULT_URL).replace(/\/+$/, '');
  const apiUrl = base.endsWith('.svc') ? base : base + '/Service.svc';
  const soapActionRaw = 'http://tempuri.org/IService/GetTaxpayersInfo';

  const bodyXml = `    <GetTaxpayersInfo xmlns="http://tempuri.org/">
      <request xmlns:a="http://tempuri.org/">
        <a:RequestId>${crypto.randomUUID()}</a:RequestId>
        <a:FiscalCodes xmlns:b="http://schemas.microsoft.com/2003/10/Serialization/Arrays">
          <b:string>${escapeXml(idno)}</b:string>
        </a:FiscalCodes>
      </request>
    </GetTaxpayersInfo>`;
  const envelope = soapEnvelope(user, password, bodyXml);

  const variants = [
    { name: 'soapAction fara ghilimele, cu charset', contentType: 'text/xml; charset=utf-8', soapAction: soapActionRaw },
    { name: 'soapAction CU ghilimele, cu charset', contentType: 'text/xml; charset=utf-8', soapAction: `"${soapActionRaw}"` },
    { name: 'soapAction fara ghilimele, fara charset', contentType: 'text/xml', soapAction: soapActionRaw },
    { name: 'soapAction CU ghilimele, fara charset', contentType: 'text/xml', soapAction: `"${soapActionRaw}"` },
  ];

  const results = [];
  for (const v of variants) {
    try {
      const res = await relayFetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': v.contentType, 'SOAPAction': v.soapAction },
        body: envelope,
      }, env);
      const text = await res.text();
      results.push({
        variant: v.name,
        status: res.status,
        contentType: res.headers.get('content-type'),
        etag: res.headers.get('etag'),
        length: text.length,
        bodyStart: text.slice(0, 200),
      });
    } catch (err) {
      results.push({ variant: v.name, error: String(err) });
    }
  }
  return json({ results }, 200, corsHeaders);
}

// ================= FISCALCLOUD / IntelectSoft — suma reală de card, per magazin =================
// API oficial FiscalCloud (https://cloud.fiscalcloud.md/api-docs), autentificat cu Api-Key +
// semnătură HMAC-SHA256 (Api-Secret nu se trimite niciodată în rețea). Vezi și ?fc_debug=1
// pentru a verifica manual numele punctelor de lucru (subdivisions) și dispozitivele fiscale.
const FISCALCLOUD_BASE = 'https://cloud.fiscalcloud.md';

async function fiscalCloudRequest(method, pathAndQuery, env) {
  const apiKey = env.FISCALCLOUD_API_KEY;
  const apiSecret = env.FISCALCLOUD_API_SECRET;
  if (!apiKey || !apiSecret) return { error: 'Lipsesc secretele FISCALCLOUD_API_KEY / FISCALCLOUD_API_SECRET.' };
  const timestamp = String(Date.now());
  // conform docs: apiKey + timestamp + METODA + path-ul complet (cu query) + hash-ul corpului (gol la GET)
  const dataToSign = `${apiKey}${timestamp}${method}${pathAndQuery}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(apiSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuffer = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(dataToSign));
  const signature = toHex(sigBuffer).toLowerCase();
  const res = await fetch(FISCALCLOUD_BASE + pathAndQuery, {
    method,
    headers: { 'Api-Key': apiKey, 'Api-Timestamp': timestamp, 'Api-Signature': signature }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) return { error: (data && data.message) || `Eroare FiscalCloud (${res.status})` };
  return { rows: (data.data && data.data.data) || [] };
}

function toHex(buf) {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function fcResolveSubdivisionId(name, env) {
  const result = await fiscalCloudRequest('GET', `/api/v1/subdivisions?filter=${encodeURIComponent('name=' + name)}`, env);
  if (result.error) return { error: result.error };
  const row = result.rows[0];
  return row ? { id: row.id } : { error: `Niciun punct de lucru „${name}” în FiscalCloud.` };
}

async function fcGetFiscalDeviceIds(subdivisionId, env) {
  const result = await fiscalCloudRequest('GET', `/api/v1/fiscaldevices?filter=${encodeURIComponent('subdivisionId=' + subdivisionId)}&count=100`, env);
  if (result.error) return { error: result.error };
  return { ids: result.rows.map(r => r.id) };
}

// O zi întreagă (00:00:00–23:59:59), în ora locală înregistrată de dispozitivul fiscal.
async function fcGetCardTotal(deviceIds, dateStr, env) {
  if (!deviceIds.length) return { value: 0 };
  const deviceFilter = '(' + deviceIds.map(id => `FiscalDeviceId=${id}`).join('|') + ')';
  const filter = [deviceFilter, 'type=ZReport', `dateTime>=${dateStr} 00:00:00`, `dateTime<=${dateStr} 23:59:59`].join(',');
  const result = await fiscalCloudRequest('GET', `/api/v1/reports/full?filter=${encodeURIComponent(filter)}&count=200`, env);
  if (result.error) return { error: result.error };
  let cardTotal = 0;
  for (const report of result.rows) {
    for (const p of (report.payments || [])) {
      // "Card" = orice metodă de plată care NU e numerar, la fel cum MoySklad desparte doar
      // cash vs non-cash (proceedsCash / proceedsNoCash) — simetric cu partea de MoySklad.
      if (!/numerar|cash/i.test(p.typeName || '')) cardTotal += Number(p.amount) || 0;
    }
  }
  return { value: cardTotal };
}

async function getBankCardTotal(storeName, dateStr, env) {
  const sub = await fcResolveSubdivisionId(storeName, env);
  if (sub.error) return { value: null, error: sub.error };
  const devices = await fcGetFiscalDeviceIds(sub.id, env);
  if (devices.error) return { value: null, error: devices.error };
  const total = await fcGetCardTotal(devices.ids, dateStr, env);
  if (total.error) return { value: null, error: total.error };
  return { value: total.value };
}

// Diagnostic manual — deschide-l în browser (?fc_debug=1) ca să confirmi că numele din
// RECONCILE_STORES corespund exact cu "name" din subdivisions, și ca să vezi ce dispozitive
// fiscale (fiscaldevices) sunt legate de fiecare punct de lucru.
async function handleFiscalCloudDebug(corsHeaders, env) {
  const subdivisions = await fiscalCloudRequest('GET', '/api/v1/subdivisions?count=100', env);
  const devices = await fiscalCloudRequest('GET', '/api/v1/fiscaldevices?count=100', env);
  return json({ subdivisions, devices }, 200, corsHeaders);
}

function formatReconcileMessage(report) {
  const lines = [`📊 Verificare card — ${report.date}`, ''];
  for (const s of report.stores) {
    lines.push(`🏪 ${s.name}`);
    if (s.error) { lines.push(`⚠️ ${s.error}`, ''); continue; }
    lines.push(`💳 MoySklad (casă): ${s.cardMoySklad.toFixed(2)} lei`);
    if (s.cardBank == null) {
      lines.push(`🏦 Card FiscalCloud: indisponibil${s.cardBankError ? ' — ' + s.cardBankError : ''}`);
    } else {
      const diff = s.cardBank - s.cardMoySklad;
      lines.push(`🏦 Card FiscalCloud: ${s.cardBank.toFixed(2)} lei`);
      lines.push(Math.abs(diff) < 0.01 ? '✅ Sumele coincid' : `❌ Diferență: ${diff.toFixed(2)} lei`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function sendTelegramMessage(text, env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    return { ok: false, error: 'Lipsesc secretele TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID pe Worker.' };
  }
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text })
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok && !!data.ok, detail: data };
}

// ================= HELPER =================
function extractId(href) {
  if (!href) return null;
  return href.split('/').pop().split('?')[0];
}
async function fetchAllBarcodes(baseHeaders) {
  const map = {};
  let offset = 0;
  const limit = 1000;
  while (true) {
    const res = await msFetch(`${API}/entity/product?limit=${limit}&offset=${offset}&filter=archived=false`, { headers: baseHeaders });
    if (!res.ok) return { error: 'Eroare la citirea produselor din MoySklad', status: res.status, detail: await res.text() };
    const data = await res.json();
    const rows = data.rows || [];
    for (const p of rows) {
      if (p.barcodes && p.barcodes.length) {
        const codes = p.barcodes.map(b => Object.values(b)[0]).filter(Boolean);
        if (codes.length) map[p.id] = codes;
      }
    }
    if (rows.length < limit) break;
    offset += limit;
    if (offset > 200000) break;
  }
  return { map };
}

function json(obj, status, corsHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}
