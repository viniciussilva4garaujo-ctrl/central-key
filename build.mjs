#!/usr/bin/env node
/**
 * build.mjs — Gerador estático completo da Central Key (Node.js puro)
 *
 * Funcionalidades:
 * 1. Valida ofertas.json (IDs duplicados, URLs, preços, datas) — bloqueia build se houver erro.
 * 2. Desativa ofertas com expiresAt vencido (horário de Brasília) e avisa checkedAt > 3 dias.
 * 3. Opcionalmente oculta ofertas antigas via OCULTAR_APOS_DIAS (0 = desativado).
 * 4. Mantém histórico de preços (historico-precos.json, máx. 365 registros/oferta)
 *    e marca "Menor preço registrado" apenas quando há comprovação no histórico.
 * 5. Calcula lastChecked, badge honesto, maior desconto e lojas presentes nas ofertas.
 * 6. Pré-renderiza #offersGrid e contadores na Home, reescreve SEO/canonical/JSON-LD com siteUrl.
 * 7. Gera páginas estáticas /categoria/<slug>/, /loja/<slug>/, /privacidade/ e /404.html,
 *    com Consent Mode v2, banner de cookies, robots.txt, sitemap.xml e _headers.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Número de dias após checkedAt para ocultar ofertas ativas no build (0 = desativado)
const OCULTAR_APOS_DIAS = 0;

const OFERTAS_PATH = path.join(__dirname, 'ofertas.json');
const HISTORICO_PATH = path.join(__dirname, 'historico-precos.json');
const TEMPLATE_PATH = fs.existsSync(path.join(__dirname, 'template.html'))
  ? path.join(__dirname, 'template.html')
  : path.join(__dirname, 'src', 'template.html');
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'og-cover.jpg'))
  ? __dirname
  : path.join(__dirname, 'public');
const DIST_DIR = path.join(__dirname, 'dist');
const MIN_OFFERS_FOR_PAGE = 3;
const MAX_HISTORY_ENTRIES = 365;
const DEFAULT_SITE_URL = 'https://centralkey.jsvpromo.workers.dev';

function getBrasiliaDateParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    isoDate: `${map.year}-${map.month}-${map.day}`,
    ddmm: `${map.day}/${map.month}`,
  };
}

function parseExpiresAt(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T23:59:59-03:00`);
    return Number.isNaN(ms) ? NaN : ms;
  }

  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? NaN : ms;
}

function daysBetweenIsoDates(olderIso, newerIso) {
  const olderMs = Date.parse(`${olderIso}T00:00:00Z`);
  const newerMs = Date.parse(`${newerIso}T00:00:00Z`);
  if (Number.isNaN(olderMs) || Number.isNaN(newerMs)) return null;
  return Math.floor((newerMs - olderMs) / 86400000);
}

function formatIsoToDdMm(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  return `${m[3]}/${m[2]}`;
}

function formatCheckedDate(checkedAt) {
  const ddmm = formatIsoToDdMm(String(checkedAt || '').trim());
  return ddmm ? `Conferido em ${ddmm}` : '';
}

function slugify(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/<\//g, '<\\/');
}

function formatBRL(value) {
  const n = Number(value) || 0;
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function calcDiscount(offer) {
  const orig = Number(offer.originalPrice || 0);
  const promo = Number(offer.promoPrice || 0);
  if (orig > 0 && promo > 0 && promo < orig) {
    return Math.round(((orig - promo) / orig) * 100);
  }
  if (typeof offer.tag === 'string') {
    const m = offer.tag.match(/(\d+)\s*%/);
    if (m) return Number(m[1]);
  }
  return 0;
}

function formatStoreList(offers) {
  const counts = new Map();
  for (const o of offers) {
    const st = String(o.store || '').trim();
    if (st) counts.set(st, (counts.get(st) || 0) + 1);
  }
  const stores = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name);

  if (stores.length === 0) return 'lojas parceiras';
  if (stores.length === 1) return stores[0];
  if (stores.length === 2) return `${stores[0]} e ${stores[1]}`;
  return `${stores.slice(0, -1).join(', ')} e ${stores[stores.length - 1]}`;
}

// ATENÇÃO: esta lógica de validação de domínio e afiliação deve permanecer idêntica à do template.html
function safeUrl(rawUrl, brand) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '#';
    const host = u.hostname.toLowerCase();

    const applyParams = (paramStr) => {
      if (!paramStr) return;
      const clean = String(paramStr).replace(/^[?&]+/, '');
      const sp = new URLSearchParams(clean);
      for (const [k, v] of sp.entries()) {
        if (!u.searchParams.has(k)) u.searchParams.set(k, v);
      }
    };

    if (/(^|\.)nuuvem\.com$/i.test(host)) {
      const rakutenId = String(brand.rakutenId || '').trim();
      const rakutenMid = String(brand.rakutenNuuvemMid || '46796').trim();
      if (rakutenId && !/(^|\.)linksynergy\.com$/i.test(host)) {
        applyParams(brand.nuuvemParams);
        return `https://click.linksynergy.com/deeplink?id=${encodeURIComponent(rakutenId)}&mid=${encodeURIComponent(rakutenMid)}&murl=${encodeURIComponent(u.toString())}`;
      }
      applyParams(brand.nuuvemParams);
    } else if (/(^|\.)instant-gaming\.com$/i.test(host)) {
      applyParams(brand.instantGamingParams);
    } else if (Array.isArray(brand.customStores)) {
      for (const cs of brand.customStores) {
        const domain = String(cs?.domain || '').trim().toLowerCase().replace(/^\.+/, '');
        if (domain && (host === domain || host.endsWith(`.${domain}`))) {
          applyParams(cs.params);
          break;
        }
      }
    }
    return u.toString();
  } catch {
    return '#';
  }
}

console.log('🚀 Iniciando build da Central Key...\n');

if (!fs.existsSync(OFERTAS_PATH)) {
  console.error('❌ Erro: arquivo ofertas.json não encontrado na raiz do projeto.');
  process.exit(1);
}
if (!fs.existsSync(TEMPLATE_PATH)) {
  console.error('❌ Erro: arquivo template.html (ou src/template.html) não encontrado.');
  process.exit(1);
}

let data;
try {
  data = JSON.parse(fs.readFileSync(OFERTAS_PATH, 'utf8'));
} catch (err) {
  console.error(`❌ Erro ao ler ofertas.json (JSON inválido): ${err.message}`);
  process.exit(1);
}

const templateHtml = fs.readFileSync(TEMPLATE_PATH, 'utf8');

const errors = [];
const warnings = [];

if (!data || typeof data !== 'object' || Array.isArray(data)) {
  errors.push('A raiz do ofertas.json precisa ser um objeto { "brand": {...}, "offers": [...] }.');
}
if (!data?.brand || typeof data.brand !== 'object') {
  errors.push('O campo "brand" está ausente ou inválido no ofertas.json.');
}
if (!Array.isArray(data?.offers)) {
  errors.push('O campo "offers" está ausente ou não é uma lista (array).');
}

const DATA_MARKER_REGEX =
  /(\/\/ EMBEDDED_INITIAL_DATA_START\s*const INITIAL_DATA = )[\s\S]*?(;\s*\/\/ EMBEDDED_INITIAL_DATA_END)/;
if (!DATA_MARKER_REGEX.test(templateHtml)) {
  errors.push(
    'Marcadores // EMBEDDED_INITIAL_DATA_START e // EMBEDDED_INITIAL_DATA_END não encontrados no template.'
  );
}

if (Array.isArray(data?.offers)) {
  const seenIds = new Set();

  data.offers.forEach((offer, idx) => {
    const label = `Oferta #${idx + 1} (${offer?.id || 'sem id'} - ${offer?.title || 'sem título'})`;

    if (!offer || typeof offer !== 'object') {
      errors.push(`${label}: item inválido.`);
      return;
    }
    if (typeof offer.id !== 'string' || !offer.id.trim()) {
      errors.push(`${label}: campo "id" obrigatório.`);
    } else if (seenIds.has(offer.id)) {
      errors.push(`${label}: ID duplicado "${offer.id}".`);
    } else {
      seenIds.add(offer.id);
    }

    if (typeof offer.title !== 'string' || !offer.title.trim()) {
      errors.push(`${label}: campo "title" obrigatório.`);
    }
    if (typeof offer.store !== 'string' || !offer.store.trim()) {
      errors.push(`${label}: campo "store" obrigatório.`);
    }

    if (typeof offer.url !== 'string' || !offer.url.trim()) {
      errors.push(`${label}: campo "url" obrigatório.`);
    } else {
      try {
        const parsed = new URL(offer.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          errors.push(`${label}: URL precisa começar com http:// ou https:// (${offer.url}).`);
        }
      } catch {
        errors.push(`${label}: URL inválida "${offer.url}".`);
      }
    }

    const promo = Number(offer.promoPrice);
    const orig = Number(offer.originalPrice ?? 0);

    if (!Number.isFinite(promo) || promo < 0) {
      errors.push(`${label}: "promoPrice" inválido (${offer.promoPrice}).`);
    } else if (offer.active && promo === 0) {
      errors.push(`${label}: oferta ativa não pode ter "promoPrice" igual a 0.`);
    }

    if (!Number.isFinite(orig) || orig < 0) {
      errors.push(`${label}: "originalPrice" inválido (${offer.originalPrice}).`);
    } else if (orig > 0 && Number.isFinite(promo) && promo > orig) {
      errors.push(`${label}: "promoPrice" (${promo}) está maior que "originalPrice" (${orig}).`);
    }

    if (offer.expiresAt) {
      const expMs = parseExpiresAt(offer.expiresAt);
      if (Number.isNaN(expMs)) {
        errors.push(`${label}: "expiresAt" inválido "${offer.expiresAt}". Use YYYY-MM-DD ou data ISO.`);
      }
    }

    if (offer.checkedAt && !/^\d{4}-\d{2}-\d{2}/.test(String(offer.checkedAt).trim())) {
      errors.push(`${label}: "checkedAt" inválido "${offer.checkedAt}". Use YYYY-MM-DD (ex.: 2026-12-10).`);
    }
  });
}

if (errors.length > 0) {
  console.error(`❌ Build cancelado! Encontrados ${errors.length} erro(s) no ofertas.json:\n`);
  errors.forEach((e) => console.error(`  • ${e}`));
  console.error('\nCorrija os erros acima e rode novamente. A pasta dist/ não foi publicada.');
  process.exit(1);
}

console.log(`✅ Validação OK: ${data.offers.length} ofertas conferidas sem erros.`);

// ---------------------------------------------------------------------------
// 3. Desativa vencidas, checa checkedAt > 3 dias e atualiza histórico de preços
// ---------------------------------------------------------------------------
const now = new Date();
const today = getBrasiliaDateParts(now);
const expiredNow = [];
const staleChecked = [];
const hiddenByAge = [];

let priceHistory = {};
if (fs.existsSync(HISTORICO_PATH)) {
  try {
    priceHistory = JSON.parse(fs.readFileSync(HISTORICO_PATH, 'utf8'));
  } catch {
    warnings.push('historico-precos.json estava inválido e foi recriado.');
    priceHistory = {};
  }
}

let lowestCount = 0;

for (const offer of data.offers) {
  if (offer.active && offer.expiresAt) {
    const expMs = parseExpiresAt(offer.expiresAt);
    if (expMs !== null && now.getTime() > expMs) {
      offer.active = false;
      offer.featured = false;
      expiredNow.push(`${offer.title} [${offer.id}] (venceu em ${offer.expiresAt})`);
    }
  }

  // Atualiza histórico de preços (máximo 365 registros por oferta)
  const promo = Number(offer.promoPrice);
  if (promo > 0) {
    const rec = priceHistory[offer.id] || {
      lowestPrice: promo,
      lowestAt: offer.checkedAt || today.isoDate,
      history: [],
    };
    if (!Array.isArray(rec.history)) rec.history = [];

    const lastEntry = rec.history[rec.history.length - 1];
    if (!lastEntry || Number(lastEntry.price) !== promo) {
      rec.history.push({ price: promo, date: today.isoDate });
    }
    if (rec.history.length > MAX_HISTORY_ENTRIES) {
      rec.history = rec.history.slice(-MAX_HISTORY_ENTRIES);
    }
    if (promo < Number(rec.lowestPrice)) {
      rec.lowestPrice = promo;
      rec.lowestAt = today.isoDate;
    }
    priceHistory[offer.id] = rec;

    offer.lowestPrice = Number(rec.lowestPrice);
    offer.lowestAt = rec.lowestAt;

    // Selo honesto: ativa, preço exato, >= 2 registros, preço <= menor histórico e existe registro anterior maior
    const hasHigherPrevious = rec.history.some((entry) => Number(entry.price) > promo);
    offer.isLowestPrice =
      Boolean(offer.active) &&
      !offer.approxPrice &&
      rec.history.length >= 2 &&
      promo <= Number(rec.lowestPrice) &&
      hasHigherPrevious;

    if (offer.isLowestPrice) lowestCount++;
  } else {
    offer.isLowestPrice = false;
  }

  if (offer.active) {
    if (!offer.checkedAt) {
      staleChecked.push(`${offer.title} [${offer.id}] (sem data em checkedAt)`);
    } else {
      const checkedIso = String(offer.checkedAt).slice(0, 10);
      const ageDays = daysBetweenIsoDates(checkedIso, today.isoDate);
      if (ageDays !== null && ageDays > 3) {
        staleChecked.push(`${offer.title} [${offer.id}] (conferido há ${ageDays} dias — ${checkedIso})`);
      }
      if (OCULTAR_APOS_DIAS > 0 && ageDays !== null && ageDays > OCULTAR_APOS_DIAS) {
        hiddenByAge.push(offer.id);
      }
    }
  }
}

// Persiste histórico atualizado quando o ambiente permite escrita
try {
  fs.writeFileSync(HISTORICO_PATH, JSON.stringify(priceHistory, null, 2), 'utf8');
} catch {
  // Em ambientes somente leitura, segue normalmente em memória
}

if (expiredNow.length > 0) {
  console.log(`\n⏰ ${expiredNow.length} oferta(s) vencida(s) desativada(s) automaticamente:`);
  expiredNow.forEach((item) => console.log(`  • ${item}`));
}

if (staleChecked.length > 0) {
  console.warn(`\n⚠️  AVISO: ${staleChecked.length} oferta(s) ativa(s) com checkedAt com mais de 3 dias:`);
  staleChecked.forEach((item) => console.warn(`  • ${item}`));
  console.warn('   (O build continua normalmente — revise esses preços quando puder.)');
}

if (!String(data.brand.contactEmail || '').trim()) {
  warnings.push('brand.contactEmail está vazio no ofertas.json; a página /privacidade/ exibirá aviso de contato não configurado.');
}

// ---------------------------------------------------------------------------
// 4. Filtra ofertas visíveis, calcula lastChecked, badge honesto e métricas
// ---------------------------------------------------------------------------
const hiddenSet = new Set(hiddenByAge);
const visibleOffersForData = data.offers.filter((o) => !hiddenSet.has(o.id));
const activeOffers = visibleOffersForData.filter((o) => Boolean(o.active));
const activeCount = activeOffers.length;
const maxDiscount = activeOffers.length > 0 ? Math.max(0, ...activeOffers.map(calcDiscount)) : 0;
const lowestActivePrice =
  activeOffers.length > 0 ? Math.min(...activeOffers.map((o) => Number(o.promoPrice))) : 0;

// Maior checkedAt entre ofertas ativas visíveis
const checkedDates = activeOffers
  .map((o) => String(o.checkedAt || '').slice(0, 10))
  .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
  .sort();
const lastChecked = checkedDates.length > 0 ? checkedDates[checkedDates.length - 1] : today.isoDate;
const lastCheckedDdmm = formatIsoToDdMm(lastChecked) || today.ddmm;

data.brand.badge =
  lastChecked === today.isoDate
    ? `Promoções de hoje • ${today.ddmm}`
    : `Preços conferidos em ${lastCheckedDdmm}`;

// Substitui "até XX% OFF" no subtítulo pelo maior desconto real calculado
if (typeof data.brand.subtitle === 'string' && maxDiscount > 0) {
  data.brand.subtitle = data.brand.subtitle.replace(/até\s+\d+\s*%\s*OFF/i, `até ${maxDiscount}% OFF`);
}

const siteUrl = String(data.brand.siteUrl || DEFAULT_SITE_URL).replace(/\/+$/, '');
const brandName = String(data.brand.name || 'Central Key').trim();
const homeStoresText = formatStoreList(activeOffers);

// ---------------------------------------------------------------------------
// 5. Agrupamento por categoria e loja (mínimo 3 ofertas)
// ---------------------------------------------------------------------------
const categoryMap = new Map();
const storeMap = new Map();

for (const o of activeOffers) {
  const cat = String(o.category || '').trim();
  if (cat && cat.toLowerCase() !== 'outro') {
    if (!categoryMap.has(cat)) categoryMap.set(cat, []);
    categoryMap.get(cat).push(o);
  }
  const st = String(o.store || '').trim();
  if (st) {
    if (!storeMap.has(st)) storeMap.set(st, []);
    storeMap.get(st).push(o);
  }
}

const categoryPages = [...categoryMap.entries()]
  .filter(([, list]) => list.length >= MIN_OFFERS_FOR_PAGE)
  .sort((a, b) => b[1].length - a[1].length)
  .map(([name, offers]) => ({
    type: 'categoria',
    name,
    slug: slugify(name),
    path: `/categoria/${slugify(name)}/`,
    offers,
  }));

const storePages = [...storeMap.entries()]
  .filter(([, list]) => list.length >= MIN_OFFERS_FOR_PAGE)
  .sort((a, b) => b[1].length - a[1].length)
  .map(([name, offers]) => ({
    type: 'loja',
    name,
    slug: slugify(name),
    path: `/loja/${slugify(name)}/`,
    offers,
  }));

// ---------------------------------------------------------------------------
// 6. Blocos compartilhados (cards, Consent Mode v2, banner de cookies, rodapé)
// ---------------------------------------------------------------------------
function buildConsentHeadSnippet() {
  return `  <!-- Google Consent Mode v2 (padrão negado antes do GTM) -->
  <script>
    window.dataLayer = window.dataLayer || [];
    function gtag(){dataLayer.push(arguments);}
    gtag('consent', 'default', {
      analytics_storage: 'denied',
      ad_storage: 'denied',
      ad_user_data: 'denied',
      ad_personalization: 'denied',
      wait_for_update: 500
    });
    try {
      if (localStorage.getItem('ck_cookie_consent_v1') === 'granted') {
        gtag('consent', 'update', {
          analytics_storage: 'granted',
          ad_storage: 'granted',
          ad_user_data: 'granted',
          ad_personalization: 'granted'
        });
      }
    } catch (e) {}
  </script>

  <!-- Google Tag Manager -->
  <script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
  new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
  j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
  'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
  })(window,document,'script','dataLayer','GTM-P6BCB9P9');</script>
  <!-- End Google Tag Manager -->`;
}

function buildCookieBannerHtmlAndScript() {
  return `  <!-- Banner simples de cookies (Consent Mode v2) -->
  <div id="cookieBanner" role="region" aria-label="Preferências de cookies" class="hidden fixed bottom-4 inset-x-4 sm:left-auto sm:right-5 sm:max-w-md z-50 bg-[#111827] border border-slate-700/90 rounded-2xl p-4 shadow-2xl">
    <p class="text-xs text-slate-200 leading-relaxed">
      Usamos cookies para medir acessos e melhorar a vitrine. Ao clicar em lojas parceiras, elas também podem usar cookies de afiliação. Veja a <a href="/privacidade/" class="text-violet-300 hover:text-violet-200 underline">Política de Privacidade</a>.
    </p>
    <div class="mt-3 flex items-center justify-end gap-2">
      <button type="button" id="cookieRejectBtn" class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-semibold text-slate-200 transition">
        Recusar
      </button>
      <button type="button" id="cookieAcceptBtn" class="px-3.5 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-xs font-bold text-white transition">
        Aceitar
      </button>
    </div>
  </div>
  <script>
    (function () {
      var KEY = 'ck_cookie_consent_v1';
      var banner = document.getElementById('cookieBanner');
      var acceptBtn = document.getElementById('cookieAcceptBtn');
      var rejectBtn = document.getElementById('cookieRejectBtn');
      var openBtn = document.querySelector('[data-action="open-cookie-banner"]');

      function setConsent(status) {
        try { localStorage.setItem(KEY, status); } catch (e) {}
        if (typeof window.gtag === 'function') {
          window.gtag('consent', 'update', {
            analytics_storage: status,
            ad_storage: status,
            ad_user_data: status,
            ad_personalization: status
          });
        }
        if (banner) banner.classList.add('hidden');
      }

      try {
        var saved = localStorage.getItem(KEY);
        if (!saved && banner) banner.classList.remove('hidden');
      } catch (e) {
        if (banner) banner.classList.remove('hidden');
      }

      if (acceptBtn) acceptBtn.addEventListener('click', function () { setConsent('granted'); });
      if (rejectBtn) rejectBtn.addEventListener('click', function () { setConsent('denied'); });
      if (openBtn) openBtn.addEventListener('click', function () {
        if (banner) banner.classList.remove('hidden');
      });
    })();
  </script>`;
}

function buildFooterLegalLinksHtml() {
  return `      <div class="mt-4 flex flex-wrap items-center gap-4 text-xs text-slate-400">
        <a href="/privacidade/" class="hover:text-white underline decoration-slate-700 underline-offset-4 transition">Política de Privacidade</a>
        <button type="button" data-action="open-cookie-banner" class="hover:text-white underline decoration-slate-700 underline-offset-4 transition">Alterar cookies</button>
      </div>`;
}

function buildFooterNavHtml() {
  if (categoryPages.length === 0 && storePages.length === 0) return '';

  const catLinks = categoryPages
    .map(
      (p) =>
        `<a href="${p.path}" class="inline-flex items-center gap-1.5 text-xs text-slate-300 hover:text-white px-2.5 py-1.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-800 hover:border-violet-500/40 transition">${escapeHtml(p.name)} <span class="text-slate-500">(${p.offers.length})</span></a>`
    )
    .join('\n          ');

  const storeLinks = storePages
    .map(
      (p) =>
        `<a href="${p.path}" class="inline-flex items-center gap-1.5 text-xs text-slate-300 hover:text-white px-2.5 py-1.5 rounded-lg bg-slate-900/90 hover:bg-slate-800 border border-slate-800 hover:border-violet-500/40 transition">${escapeHtml(p.name)} <span class="text-slate-500">(${p.offers.length})</span></a>`
    )
    .join('\n          ');

  return `
    <!-- Links estáticos de SEO por categoria e por loja (gerados pelo build.mjs) -->
    <nav aria-label="Categorias e lojas" class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 mt-6 border-t border-slate-800/70 grid grid-cols-1 md:grid-cols-2 gap-5">
      ${
        catLinks
          ? `<div>
        <p class="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2.5">Explorar por categoria</p>
        <div class="flex flex-wrap gap-2">
          ${catLinks}
        </div>
      </div>`
          : ''
      }
      ${
        storeLinks
          ? `<div>
        <p class="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-2.5">Explorar por loja</p>
        <div class="flex flex-wrap gap-2">
          ${storeLinks}
        </div>
      </div>`
          : ''
      }
    </nav>`;
}

function buildOfferCardHtml(o, { isFirst = false, isHome = false } = {}) {
  const disc = calcDiscount(o);
  const outUrl = safeUrl(o.url, data.brand);
  const hasOrig = Number(o.originalPrice) > Number(o.promoPrice);
  const priceLabel = `${o.approxPrice ? '~' : ''}${formatBRL(o.promoPrice)}`;
  const checkedLabel = formatCheckedDate(o.checkedAt);
  const loadingAttr = isFirst ? 'loading="eager" fetchpriority="high"' : 'loading="lazy"';
  const detailsHref = isHome ? `#oferta-${escapeHtml(o.id)}` : `/#oferta-${escapeHtml(o.id)}`;

  return `
      <article class="bg-[#111827] border border-slate-800/90 rounded-2xl overflow-hidden flex flex-col hover:border-violet-500/40 transition">
        <div class="relative aspect-[616/353] bg-slate-900 overflow-hidden">
          ${
            o.image
              ? `<img src="${escapeHtml(o.image)}" alt="${escapeHtml(o.title)}" ${loadingAttr} decoding="async" width="616" height="353" class="w-full h-full object-cover" />`
              : `<div class="w-full h-full flex items-center justify-center text-slate-600 text-xs">Sem capa</div>`
          }
          ${
            disc > 0
              ? `<span class="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-lg bg-emerald-500 text-slate-950 font-extrabold text-xs shadow">-${disc}% OFF</span>`
              : ''
          }
          <span class="absolute top-2.5 right-2.5 px-2.5 py-1 rounded-lg bg-slate-950/85 border border-slate-700/80 text-slate-200 font-semibold text-[11px]">${escapeHtml(o.store)}</span>
        </div>
        <div class="p-4 flex flex-col flex-1 gap-3">
          <div>
            <h2 class="text-base font-bold text-white leading-snug line-clamp-2">${escapeHtml(o.title)}</h2>
            ${o.description ? `<p class="text-xs text-slate-400 mt-1.5 line-clamp-2">${escapeHtml(o.description)}</p>` : ''}
          </div>
          <div class="mt-auto pt-2 border-t border-slate-800/80">
            <div class="flex items-baseline justify-between gap-2 mb-3">
              <div>
                ${hasOrig ? `<span class="block text-xs text-slate-500 line-through">${formatBRL(o.originalPrice)}</span>` : ''}
                <span class="text-xl font-extrabold text-emerald-400">${escapeHtml(priceLabel)}</span>
                ${o.eurRef ? `<span class="block text-[11px] text-slate-400">ref. ${escapeHtml(o.eurRef)} (varia conforme câmbio)</span>` : ''}
                ${o.isLowestPrice ? `<span class="block text-[11px] font-semibold text-amber-300 mt-0.5">🏆 Menor preço registrado</span>` : ''}
              </div>
              ${checkedLabel ? `<span class="text-[11px] text-slate-500 text-right">${escapeHtml(checkedLabel)}</span>` : ''}
            </div>
            <div class="flex items-center gap-2">
              <a href="${escapeHtml(outUrl)}" target="_blank" rel="sponsored noopener noreferrer"
                 data-offer-id="${escapeHtml(o.id)}" data-store="${escapeHtml(o.store)}" data-price="${Number(o.promoPrice).toFixed(2)}" data-discount="${disc}"
                 class="offer-out-link flex-1 text-center py-2.5 px-3 rounded-xl bg-violet-600 hover:bg-violet-500 text-white font-bold text-sm transition">
                Ver na ${escapeHtml(o.store)}
              </a>
              <a href="${detailsHref}" class="py-2.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition" title="Ver na vitrine principal">
                Detalhes
              </a>
            </div>
          </div>
        </div>
      </article>`;
}

function buildItemListJsonLd(listName, offers) {
  return {
    '@type': 'ItemList',
    name: listName,
    numberOfItems: offers.length,
    itemListElement: offers.map((o, index) => {
      const checkedIso = String(o.checkedAt || '').slice(0, 10);
      const ageDays = /^\d{4}-\d{2}-\d{2}$/.test(checkedIso)
        ? daysBetweenIsoDates(checkedIso, today.isoDate)
        : null;

      const offerLd = {
        '@type': 'Offer',
        priceCurrency: 'BRL',
        price: Number(o.promoPrice).toFixed(2),
        url: `${siteUrl}/#oferta-${o.id}`,
        seller: {
          '@type': 'Organization',
          name: o.store,
        },
      };

      // Só informa availability quando checkedAt tem até 3 dias
      if (ageDays !== null && ageDays <= 3) {
        offerLd.availability = 'https://schema.org/InStock';
      }

      const product = {
        '@type': 'Product',
        name: o.title,
        category: `Video Games > ${o.category || 'Outro'}`,
        offers: offerLd,
      };
      if (o.description) product.description = o.description;
      if (o.image && /^https?:\/\//i.test(o.image)) product.image = o.image;
      return {
        '@type': 'ListItem',
        position: index + 1,
        item: product,
      };
    }),
  };
}

function renderSubpageShell({
  title,
  description,
  canonicalUrl,
  robots = 'index, follow',
  jsonLd = null,
  breadcrumbHtml = '',
  mainHtml = '',
  extraScript = '',
}) {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />

${buildConsentHeadSnippet()}

  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}" />
  <meta name="robots" content="${escapeHtml(robots)}" />
  <meta name="theme-color" content="#090d16" />
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%237c3aed'/%3E%3Cpath d='M21 24h22a9 9 0 0 1 8.8 10.8l-1.6 8a5.5 5.5 0 0 1-9.3 2.8L37 42H27l-3.9 3.6a5.5 5.5 0 0 1-9.3-2.8l-1.6-8A9 9 0 0 1 21 24Z' fill='%23fff'/%3E%3C/svg%3E" />

  <meta property="og:type" content="website" />
  <meta property="og:locale" content="pt_BR" />
  <meta property="og:site_name" content="${escapeHtml(brandName)}" />
  <meta property="og:title" content="${escapeHtml(title)}" />
  <meta property="og:description" content="${escapeHtml(description)}" />
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
  <meta property="og:image" content="${escapeHtml(siteUrl)}/og-cover.jpg" />

  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(title)}" />
  <meta name="twitter:description" content="${escapeHtml(description)}" />
  <meta name="twitter:image" content="${escapeHtml(siteUrl)}/og-cover.jpg" />

  ${jsonLd ? `<script type="application/ld+json">${safeJsonForScript(jsonLd)}</script>` : ''}

  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&display=swap" rel="stylesheet" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body class="min-h-screen flex flex-col">
  <noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-P6BCB9P9" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>

  <header class="sticky top-0 z-30 bg-[#090d16]/90 backdrop-blur border-b border-slate-800/80">
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
      <a href="/" class="flex items-center gap-2.5 text-white font-extrabold text-base tracking-tight">
        <span class="w-8 h-8 rounded-xl bg-violet-600 inline-flex items-center justify-center text-sm">🎮</span>
        <span>${escapeHtml(brandName)}</span>
      </a>
      <a href="/" class="text-xs font-semibold text-slate-300 hover:text-white px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-800 transition">
        ← Ver todas as ${activeCount} ofertas
      </a>
    </div>
  </header>

  <main class="max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8 flex-1">
    ${breadcrumbHtml}
    ${mainHtml}
  </main>

  <footer class="bg-[#0c111d] border-t border-slate-800/80 py-7 mt-auto">
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <p class="text-sm font-bold text-white">${escapeHtml(brandName)}</p>
      <p class="text-xs text-slate-400 leading-relaxed mt-1 max-w-3xl">
        Transparência (links de afiliado): esta vitrine participa de programas de afiliados (Nuuvem, Instant Gaming e lojas parceiras). Ao comprar pelos nossos links, podemos receber uma comissão sem nenhum custo extra para você. Preços e estoques podem variar conforme a loja e o câmbio.
      </p>
${buildFooterLegalLinksHtml()}
    </div>
    ${buildFooterNavHtml()}
  </footer>

${buildCookieBannerHtmlAndScript()}
${extraScript}
</body>
</html>`;
}

function renderCollectionPage(page) {
  const isStore = page.type === 'loja';
  const sortedOffers = [...page.offers].sort((a, b) => calcDiscount(b) - calcDiscount(a));
  const pageMaxOff = Math.max(0, ...sortedOffers.map(calcDiscount));
  const lowestPrice = Math.min(...sortedOffers.map((o) => Number(o.promoPrice)));
  const canonicalUrl = `${siteUrl}${page.path}`;
  const storesLabel = formatStoreList(sortedOffers);

  const pageTitle = isStore
    ? `Ofertas na ${page.name} (${sortedOffers.length} promoções) — ${brandName}`
    : `Jogos de ${page.name} em promoção (${sortedOffers.length} ofertas) — ${brandName}`;

  const pageHeading = isStore
    ? `Ofertas ativas na ${page.name}`
    : `Jogos de ${page.name} em promoção para PC`;

  const pageDescription = isStore
    ? `Confira ${sortedOffers.length} ofertas ativas na ${page.name} para PC a partir de ${formatBRL(lowestPrice)} e descontos de até ${pageMaxOff}% OFF. Conferido em ${lastCheckedDdmm}.`
    : `Confira ${sortedOffers.length} jogos de ${page.name} para PC em promoção na ${storesLabel} a partir de ${formatBRL(lowestPrice)} e até ${pageMaxOff}% OFF. Conferido em ${lastCheckedDdmm}.`;

  const pageJsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: brandName, item: `${siteUrl}/` },
          { '@type': 'ListItem', position: 2, name: page.name, item: canonicalUrl },
        ],
      },
      buildItemListJsonLd(`${pageHeading} — ${brandName}`, sortedOffers),
    ],
  };

  const cardsHtml = sortedOffers
    .map((o, idx) => buildOfferCardHtml(o, { isFirst: idx === 0, isHome: false }))
    .join('\n');

  const breadcrumbHtml = `
    <nav aria-label="Navegação" class="text-xs text-slate-400 mb-4 flex items-center gap-2">
      <a href="/" class="hover:text-white transition">Início</a>
      <span>/</span>
      <span>${isStore ? 'Lojas' : 'Categorias'}</span>
      <span>/</span>
      <span class="text-slate-200 font-medium">${escapeHtml(page.name)}</span>
    </nav>`;

  const mainHtml = `
    <section class="mb-8 bg-[#0f1629] border border-slate-800/80 rounded-2xl p-6">
      <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-300 bg-violet-500/15 border border-violet-500/30 px-3 py-1 rounded-full mb-3">
        ${escapeHtml(data.brand.badge)}
      </span>
      <h1 class="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">${escapeHtml(pageHeading)}</h1>
      <p class="text-sm text-slate-300 mt-2 max-w-3xl">${escapeHtml(pageDescription)}</p>
    </section>

    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
      ${cardsHtml}
    </section>`;

  const extraScript = `
  <script>
    window.dataLayer = window.dataLayer || [];
    document.addEventListener('click', function (ev) {
      var link = ev.target.closest('a.offer-out-link');
      if (!link) return;
      window.dataLayer.push({
        event: 'offer_click',
        offer_id: link.dataset.offerId || '',
        store: link.dataset.store || '',
        price: Number(link.dataset.price || 0),
        discount: Number(link.dataset.discount || 0),
        page_type: '${page.type}',
        page_slug: '${page.slug}'
      });
    });
  </script>`;

  return renderSubpageShell({
    title: pageTitle,
    description: pageDescription,
    canonicalUrl,
    jsonLd: pageJsonLd,
    breadcrumbHtml,
    mainHtml,
    extraScript,
  });
}

function renderPrivacyPage() {
  const contactEmail = String(data.brand.contactEmail || '').trim();
  const canonicalUrl = `${siteUrl}/privacidade/`;
  const contactHtml = contactEmail
    ? `<a href="mailto:${escapeHtml(contactEmail)}" class="text-violet-300 hover:text-violet-200 underline">${escapeHtml(contactEmail)}</a>`
    : `<span class="text-amber-300">Canal de contato ainda não configurado pelo responsável pelo site.</span>`;

  const breadcrumbHtml = `
    <nav aria-label="Navegação" class="text-xs text-slate-400 mb-4 flex items-center gap-2">
      <a href="/" class="hover:text-white transition">Início</a>
      <span>/</span>
      <span class="text-slate-200 font-medium">Política de Privacidade</span>
    </nav>`;

  const mainHtml = `
    <article class="max-w-3xl bg-[#0f1629] border border-slate-800/80 rounded-2xl p-6 sm:p-8 space-y-6">
      <div class="rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-3 text-xs text-amber-200">
        <strong>Texto-modelo (LGPD):</strong> este documento serve como modelo informativo padrão e deve ser revisado conforme a operação final do site.
      </div>

      <header>
        <h1 class="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">Política de Privacidade</h1>
        <p class="text-xs text-slate-400 mt-1">Última atualização: ${escapeHtml(today.ddmm)}/${escapeHtml(today.year)} • ${escapeHtml(brandName)}</p>
      </header>

      <section class="space-y-2 text-sm text-slate-300 leading-relaxed">
        <h2 class="text-base font-bold text-white">1. Quais dados pessoais tratamos</h2>
        <ul class="list-disc pl-5 space-y-1.5">
          <li><strong>E-mail para alertas de ofertas:</strong> quando o formulário de cadastro estiver ativo e você optar por informar seu endereço de e-mail (processado via Web3Forms).</li>
          <li><strong>Cookies de medição e análise (Google Tag Manager / Analytics):</strong> dados pseudonimizados de navegação e cliques em ofertas, carregados em modo negado por padrão e ativados apenas mediante seu consentimento no banner de cookies.</li>
          <li><strong>Cookies das lojas parceiras (afiliação):</strong> ao clicar em um link de oferta para lojas parceiras — como Nuuvem (via Rakuten Advertising) e Instant Gaming — a loja de destino pode registrar cookies próprios para contabilizar a indicação de afiliado e concluir sua compra.</li>
        </ul>
      </section>

      <section class="space-y-2 text-sm text-slate-300 leading-relaxed">
        <h2 class="text-base font-bold text-white">2. Finalidade e base legal (LGPD)</h2>
        <p>Os dados são tratados para enviar alertas de promoções solicitados por você, medir o desempenho da vitrine e garantir o funcionamento dos links de afiliação. O tratamento de e-mail e de cookies analíticos ocorre com base no <strong>consentimento do titular</strong> (art. 7º, I, da Lei nº 13.709/2018 — LGPD), que pode ser revogado a qualquer momento.</p>
      </section>

      <section class="space-y-2 text-sm text-slate-300 leading-relaxed">
        <h2 class="text-base font-bold text-white">3. Seus direitos como titular</h2>
        <p>Nos termos do art. 18 da LGPD, você pode solicitar a confirmação da existência de tratamento, acesso aos dados, correção, eliminação dos dados tratados com consentimento, informações sobre compartilhamento e revogação do consentimento. Para gerenciar cookies neste navegador, clique em <em>Alterar cookies</em> no rodapé.</p>
      </section>

      <section class="space-y-2 text-sm text-slate-300 leading-relaxed">
        <h2 class="text-base font-bold text-white">4. Retenção e contato</h2>
        <p>Os endereços de e-mail são mantidos apenas enquanto houver interesse no recebimento de alertas ou até solicitação de exclusão. As preferências de cookies ficam armazenadas localmente no seu navegador (<code>localStorage</code>).</p>
        <p>Contato do responsável para solicitações de privacidade: ${contactHtml}</p>
      </section>
    </article>`;

  return renderSubpageShell({
    title: `Política de Privacidade — ${brandName}`,
    description: `Saiba como a ${brandName} trata e-mail, cookies de medição e links de afiliado em conformidade com a LGPD.`,
    canonicalUrl,
    breadcrumbHtml,
    mainHtml,
  });
}

function render404Page() {
  const catButtons = categoryPages
    .map(
      (p) =>
        `<a href="${p.path}" class="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200 hover:text-white px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-800 hover:border-violet-500/40 transition">${escapeHtml(p.name)} (${p.offers.length})</a>`
    )
    .join('\n          ');

  const mainHtml = `
    <section class="max-w-2xl mx-auto text-center bg-[#0f1629] border border-slate-800/80 rounded-2xl p-8 sm:p-10 space-y-5">
      <p class="text-xs font-bold uppercase tracking-widest text-violet-400">Erro 404</p>
      <h1 class="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">Página não encontrada</h1>
      <p class="text-sm text-slate-300">O link que você acessou não existe ou foi atualizado. Volte para a vitrine principal ou explore uma categoria abaixo.</p>
      <div class="pt-2">
        <a href="/" class="inline-flex items-center justify-center px-5 py-2.5 rounded-xl bg-violet-600 hover:bg-violet-500 text-white font-bold text-sm transition">
          Ir para a página inicial
        </a>
      </div>
      ${
        catButtons
          ? `<div class="pt-5 border-t border-slate-800/80">
        <p class="text-xs font-semibold text-slate-400 mb-3">Categorias em destaque</p>
        <div class="flex flex-wrap justify-center gap-2">
          ${catButtons}
        </div>
      </div>`
          : ''
      }
    </section>`;

  return renderSubpageShell({
    title: `Página não encontrada — ${brandName}`,
    description: `Página não encontrada na ${brandName}. Volte para a vitrine de jogos de PC em promoção.`,
    canonicalUrl: `${siteUrl}/404.html`,
    robots: 'noindex, follow',
    mainHtml,
  });
}

// ---------------------------------------------------------------------------
// 7. Monta index.html da Home (dados embutidos + grid pré-renderizado + SEO)
// ---------------------------------------------------------------------------
const homeJsonLd = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      name: brandName,
      url: `${siteUrl}/`,
      description: data.brand.subtitle || '',
      inLanguage: 'pt-BR',
    },
    buildItemListJsonLd(`Promoções de jogos de PC — ${brandName}`, activeOffers),
  ],
};

let html = templateHtml;

// Mantém todas as ofertas visíveis (respeitando OCULTAR_APOS_DIAS quando > 0) no payload embutido
const embeddedData = {
  brand: data.brand,
  offers: visibleOffersForData,
};
const serializedData = safeJsonForScript(embeddedData);
html = html.replace(DATA_MARKER_REGEX, (_, prefix, suffix) => `${prefix}${serializedData}${suffix}`);

// Reescreve domínio fixo antigo e tags canônicas/OG com siteUrl
html = html.replace(/https:\/\/centralkey\.pages\.dev/gi, siteUrl);
html = html.replace(/(<link\s+rel="canonical"\s+href=")[^"]*(")/i, (_, p1, p2) => `${p1}${escapeHtml(siteUrl)}/${p2}`);
html = html.replace(/(<meta\s+property="og:url"\s+content=")[^"]*(")/i, (_, p1, p2) => `${p1}${escapeHtml(siteUrl)}/${p2}`);
html = html.replace(/(<meta\s+property="og:image"\s+content=")[^"]*(")/i, (_, p1, p2) => `${p1}${escapeHtml(siteUrl)}/og-cover.jpg${p2}`);
html = html.replace(/(<meta\s+name="twitter:image"\s+content=")[^"]*(")/i, (_, p1, p2) => `${p1}${escapeHtml(siteUrl)}/og-cover.jpg${p2}`);

const dynamicTitle = `${brandName} — ${activeCount} ofertas ativas de jogos de PC`;
html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtml(dynamicTitle)}</title>`);

const socialTitle = `${brandName} — ${activeCount} ofertas de jogos de PC até ${maxDiscount}% OFF`;
html = html.replace(
  /(<meta\s+property="og:title"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtml(socialTitle)}${p2}`
);
html = html.replace(
  /(<meta\s+name="twitter:title"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtml(socialTitle)}${p2}`
);

const dynamicDesc = `Compare promoções verificadas de jogos e keys digitais para PC na ${homeStoresText}. ${activeCount} ofertas ativas com ativação Steam e descontos de até ${maxDiscount}% OFF.`;
html = html.replace(
  /(<meta\s+name="description"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtml(dynamicDesc)}${p2}`
);
html = html.replace(
  /(<meta\s+property="og:description"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtml(dynamicDesc)}${p2}`
);
html = html.replace(
  /(<meta\s+name="twitter:description"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtml(dynamicDesc)}${p2}`
);

// Atualiza texto estático do badge e subtítulo do hero no HTML
if (/(<span[^>]*id="heroBadgeText"[^>]*>)[\s\S]*?(<\/span>)/i.test(html)) {
  html = html.replace(
    /(<span[^>]*id="heroBadgeText"[^>]*>)[\s\S]*?(<\/span>)/i,
    (_, p1, p2) => `${p1}${escapeHtml(data.brand.badge)}${p2}`
  );
} else {
  warnings.push('Elemento #heroBadgeText não encontrado no template; badge estático não foi atualizado.');
}

if (data.brand.subtitle && /(<p[^>]*id="heroSubtitle"[^>]*>)[\s\S]*?(<\/p>)/i.test(html)) {
  html = html.replace(
    /(<p[^>]*id="heroSubtitle"[^>]*>)[\s\S]*?(<\/p>)/i,
    (_, p1, p2) => `${p1}${escapeHtml(data.brand.subtitle)}${p2}`
  );
}

// Preenche contadores estáticos da Home
const statReplacements = [
  ['statActiveCount', String(activeCount)],
  ['statMaxDiscount', `${maxDiscount}%`],
  ['statLowestPrice', formatBRL(lowestActivePrice)],
];
for (const [statId, statVal] of statReplacements) {
  const re = new RegExp(`(<[a-z0-9]+[^>]*id="${statId}"[^>]*>)[\\s\\S]*?(<\\/[a-z0-9]+>)`, 'i');
  if (re.test(html)) {
    html = html.replace(re, (_, p1, p2) => `${p1}${escapeHtml(statVal)}${p2}`);
  } else {
    warnings.push(`Contador #${statId} não encontrado no template.`);
  }
}

// Pré-renderiza cards da Home entre os marcadores BUILD:OFFERS_GRID_START / END
const GRID_MARKER_REGEX = /(<!-- BUILD:OFFERS_GRID_START -->)[\s\S]*?(<!-- BUILD:OFFERS_GRID_END -->)/;
if (GRID_MARKER_REGEX.test(html)) {
  const homeSortedOffers = [...activeOffers].sort((a, b) => {
    if (Boolean(a.featured) !== Boolean(b.featured)) return a.featured ? -1 : 1;
    return calcDiscount(b) - calcDiscount(a);
  });
  const homeCardsHtml = homeSortedOffers
    .map((o, idx) => buildOfferCardHtml(o, { isFirst: idx === 0, isHome: true }))
    .join('\n');
  html = html.replace(GRID_MARKER_REGEX, (_, p1, p2) => `${p1}\n${homeCardsHtml}\n      ${p2}`);
} else {
  warnings.push('Marcadores <!-- BUILD:OFFERS_GRID_START --> / <!-- BUILD:OFFERS_GRID_END --> não encontrados; grid estático da Home não foi preenchido.');
}

// Esconde seção da newsletter no HTML estático quando newsletterAccessKey estiver vazia
if (!String(data.brand.newsletterAccessKey || '').trim()) {
  html = html.replace(
    /(<section[^>]*id="newsletterSection"[^>]*class=")([^"]*)(")/i,
    (_, p1, cls, p3) => (/\bhidden\b/.test(cls) ? `${p1}${cls}${p3}` : `${p1}${cls} hidden${p3}`)
  );
}

const JSONLD_REGEX = /(<script\s+id="seoJsonLd"\s+type="application\/ld\+json">)[\s\S]*?(<\/script>)/i;
if (JSONLD_REGEX.test(html)) {
  const serializedJsonLd = safeJsonForScript(homeJsonLd);
  html = html.replace(JSONLD_REGEX, (_, p1, p2) => `${p1}${serializedJsonLd}${p2}`);
} else {
  warnings.push('Bloco <script id="seoJsonLd"> não encontrado no template; JSON-LD não foi atualizado.');
}

const footerNavHtml = buildFooterNavHtml();
if (footerNavHtml && /<\/footer>/i.test(html)) {
  html = html.replace(/<\/footer>/i, () => `${footerNavHtml}\n  </footer>`);
}

// ---------------------------------------------------------------------------
// 8. Escreve dist/ completo
// ---------------------------------------------------------------------------
fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

fs.writeFileSync(path.join(DIST_DIR, 'index.html'), html, 'utf8');

const ogSrc = path.join(PUBLIC_DIR, 'og-cover.jpg');
if (fs.existsSync(ogSrc)) {
  fs.copyFileSync(ogSrc, path.join(DIST_DIR, 'og-cover.jpg'));
} else {
  warnings.push('og-cover.jpg não encontrado.');
}

const headersSrc = path.join(__dirname, '_headers');
if (fs.existsSync(headersSrc)) {
  fs.copyFileSync(headersSrc, path.join(DIST_DIR, '_headers'));
} else {
  warnings.push('_headers não encontrado na raiz do projeto.');
}

const allSubpages = [...categoryPages, ...storePages];
for (const page of allSubpages) {
  const dir = path.join(DIST_DIR, page.type, page.slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), renderCollectionPage(page), 'utf8');
}

// Página de Política de Privacidade (/privacidade/index.html)
const privDir = path.join(DIST_DIR, 'privacidade');
fs.mkdirSync(privDir, { recursive: true });
fs.writeFileSync(path.join(privDir, 'index.html'), renderPrivacyPage(), 'utf8');

// Página 404 para Cloudflare Workers (dist/404.html)
fs.writeFileSync(path.join(DIST_DIR, '404.html'), render404Page(), 'utf8');

const robotsContent = `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
fs.writeFileSync(path.join(DIST_DIR, 'robots.txt'), robotsContent, 'utf8');

const sitemapUrls = [
  { loc: `${siteUrl}/`, priority: '1.0' },
  ...allSubpages.map((p) => ({ loc: `${siteUrl}${p.path}`, priority: '0.8' })),
  { loc: `${siteUrl}/privacidade/`, priority: '0.5' },
];

const sitemapContent = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapUrls
  .map(
    (u) => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${lastChecked}</lastmod>
    <changefreq>daily</changefreq>
    <priority>${u.priority}</priority>
  </url>`
  )
  .join('\n')}
</urlset>
`;
fs.writeFileSync(path.join(DIST_DIR, 'sitemap.xml'), sitemapContent, 'utf8');

if (warnings.length > 0) {
  console.warn('\n⚠️  Avisos adicionais:');
  warnings.forEach((w) => console.warn(`  • ${w}`));
}

console.log('\n🎉 Build concluído com sucesso!');
console.log(`  • Data (Brasília): ${today.ddmm} (${today.isoDate})`);
console.log(`  • Última conf.:    ${lastCheckedDdmm} (${lastChecked})`);
console.log(`  • Badge:           ${data.brand.badge}`);
console.log(`  • Ofertas ativas:  ${activeCount} de ${data.offers.length} (até ${maxDiscount}% OFF)`);
console.log(`  • Menor preço reg: ${lowestCount} oferta(s)`);
console.log(`  • Categorias (≥3): ${categoryPages.map((p) => `${p.name} (${p.offers.length})`).join(', ') || 'nenhuma'}`);
console.log(`  • Lojas (≥3):      ${storePages.map((p) => `${p.name} (${p.offers.length})`).join(', ') || 'nenhuma'}`);
console.log(`  • Sitemap URLs:    ${sitemapUrls.length} página(s)`);
