#!/usr/bin/env node
/**
 * build.mjs — Gerador estático completo da Central Key (Node.js puro)
 *
 * Funcionalidades completas (Objetivo 1 + Objetivo 2a..2f):
 * 1. Valida ofertas.json (IDs duplicados, URLs, preços, datas) — bloqueia build se houver erro.
 * 2. Desativa ofertas com expiresAt vencido (horário de Brasília) e avisa checkedAt > 3 dias.
 * 3. Mantém histórico de preços (historico-precos.json) e marca "Menor preço registrado".
 * 4. Atualiza badge, <title>, meta descriptions e JSON-LD da Home preservando EMBEDDED_INITIAL_DATA.
 * 5. Gera páginas estáticas por categoria (/categoria/<slug>/) e por loja (/loja/<slug>/)
 *    para grupos com >= 3 ofertas ativas, usando CSS compilado (/styles.css), safeUrl(),
 *    rel="sponsored noopener noreferrer", evento GTM offer_click e links no rodapé + sitemap.xml.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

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

function formatCheckedRelative(checkedAt, now = new Date()) {
  const raw = String(checkedAt || '').trim();
  if (!raw) return '';
  let ts = NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    ts = Date.parse(`${raw}T07:00:00-03:00`);
  } else {
    ts = Date.parse(raw);
  }
  if (Number.isNaN(ts)) return '';
  const diffHours = Math.max(1, Math.floor((now.getTime() - ts) / 3600000));
  if (diffHours < 24) return `Atualizado há ${diffHours} ${diffHours === 1 ? 'hora' : 'horas'}`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays === 1) return 'Atualizado há 1 dia';
  return `Atualizado há ${diffDays} dias`;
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

    if (host.includes('nuuvem.com')) {
      const rakutenId = String(brand.rakutenId || '').trim();
      const rakutenMid = String(brand.rakutenNuuvemMid || '46796').trim();
      if (rakutenId && !host.includes('linksynergy.com')) {
        applyParams(brand.nuuvemParams);
        return `https://click.linksynergy.com/deeplink?id=${encodeURIComponent(rakutenId)}&mid=${encodeURIComponent(rakutenMid)}&murl=${encodeURIComponent(u.toString())}`;
      }
      applyParams(brand.nuuvemParams);
    } else if (host.includes('instant-gaming.com')) {
      applyParams(brand.instantGamingParams);
    } else if (Array.isArray(brand.customStores)) {
      for (const cs of brand.customStores) {
        if (cs?.domain && host.includes(String(cs.domain).toLowerCase())) {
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

  // Atualiza histórico de preços (Objetivo 2c)
  const promo = Number(offer.promoPrice);
  if (promo > 0) {
    const rec = priceHistory[offer.id] || {
      lowestPrice: promo,
      lowestAt: offer.checkedAt || today.isoDate,
      history: [],
    };
    const lastEntry = rec.history[rec.history.length - 1];
    if (!lastEntry || Number(lastEntry.price) !== promo) {
      rec.history.push({ price: promo, date: today.isoDate });
    }
    if (promo < Number(rec.lowestPrice)) {
      rec.lowestPrice = promo;
      rec.lowestAt = today.isoDate;
    }
    priceHistory[offer.id] = rec;

    offer.lowestPrice = Number(rec.lowestPrice);
    offer.lowestAt = rec.lowestAt;
    offer.isLowestPrice = Boolean(offer.active) && promo <= Number(rec.lowestPrice);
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

// ---------------------------------------------------------------------------
// 4. Métricas dinâmicas e agrupamento por categoria e loja (mínimo 3 ofertas)
// ---------------------------------------------------------------------------
const activeOffers = data.offers.filter((o) => Boolean(o.active));
const activeCount = activeOffers.length;
const maxDiscount = Math.max(0, ...activeOffers.map(calcDiscount)) || 90;

const currentBadge = String(data.brand.badge || 'Promoções de hoje').trim();
if (/\d{2}\/\d{2}/.test(currentBadge)) {
  data.brand.badge = currentBadge.replace(/\d{2}\/\d{2}/, today.ddmm);
} else {
  data.brand.badge = `${currentBadge} • ${today.ddmm}`;
}

const siteUrl = String(data.brand.siteUrl || 'https://centralkey.pages.dev').replace(/\/+$/, '');
const brandName = String(data.brand.name || 'Central Key').trim();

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

function buildItemListJsonLd(listName, offers) {
  return {
    '@type': 'ItemList',
    name: listName,
    numberOfItems: offers.length,
    itemListElement: offers.map((o, index) => {
      const product = {
        '@type': 'Product',
        name: o.title,
        category: `Video Games > ${o.category || 'Outro'}`,
        offers: {
          '@type': 'Offer',
          priceCurrency: 'BRL',
          price: Number(o.promoPrice).toFixed(2),
          availability: 'https://schema.org/InStock',
          url: `${siteUrl}/#oferta-${o.id}`,
          seller: {
            '@type': 'Organization',
            name: o.store,
          },
        },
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

function renderCollectionPage(page) {
  const isStore = page.type === 'loja';
  const sortedOffers = [...page.offers].sort((a, b) => calcDiscount(b) - calcDiscount(a));
  const pageMaxOff = Math.max(0, ...sortedOffers.map(calcDiscount));
  const lowestPrice = Math.min(...sortedOffers.map((o) => Number(o.promoPrice)));
  const canonicalUrl = `${siteUrl}${page.path}`;

  const pageTitle = isStore
    ? `Ofertas na ${page.name} (${sortedOffers.length} promoções) — ${brandName}`
    : `Jogos de ${page.name} em promoção (${sortedOffers.length} ofertas) — ${brandName}`;

  const pageHeading = isStore
    ? `Ofertas ativas na ${page.name}`
    : `Jogos de ${page.name} em promoção para PC`;

  const pageDescription = isStore
    ? `Confira ${sortedOffers.length} ofertas ativas na ${page.name} para PC a partir de ${formatBRL(lowestPrice)} e descontos de até ${pageMaxOff}% OFF. Atualizado em ${today.ddmm}.`
    : `Confira ${sortedOffers.length} jogos de ${page.name} para PC em promoção na Nuuvem e Instant Gaming a partir de ${formatBRL(lowestPrice)} e até ${pageMaxOff}% OFF. Atualizado em ${today.ddmm}.`;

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
    .map((o) => {
      const disc = calcDiscount(o);
      const outUrl = safeUrl(o.url, data.brand);
      const hasOrig = Number(o.originalPrice) > Number(o.promoPrice);
      const priceLabel = `${o.approxPrice ? '~' : ''}${formatBRL(o.promoPrice)}`;
      const checkedLabel = formatCheckedRelative(o.checkedAt, now);

      return `
      <article class="bg-[#111827] border border-slate-800/90 rounded-2xl overflow-hidden flex flex-col hover:border-violet-500/40 transition">
        <div class="relative aspect-[616/353] bg-slate-900 overflow-hidden">
          ${
            o.image
              ? `<img src="${escapeHtml(o.image)}" alt="${escapeHtml(o.title)}" loading="lazy" decoding="async" width="616" height="353" class="w-full h-full object-cover" />`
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
              <a href="/#oferta-${escapeHtml(o.id)}" class="py-2.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition" title="Ver na vitrine principal">
                Detalhes
              </a>
            </div>
          </div>
        </div>
      </article>`;
    })
    .join('\n');

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />

  <!-- Google Tag Manager -->
  <script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':
  new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],
  j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src=
  'https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);
  })(window,document,'script','dataLayer','GTM-P6BCB9P9');</script>
  <!-- End Google Tag Manager -->

  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDescription)}" />
  <meta name="robots" content="index, follow" />
  <meta name="theme-color" content="#090d16" />
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%237c3aed'/%3E%3Cpath d='M21 24h22a9 9 0 0 1 8.8 10.8l-1.6 8a5.5 5.5 0 0 1-9.3 2.8L37 42H27l-3.9 3.6a5.5 5.5 0 0 1-9.3-2.8l-1.6-8A9 9 0 0 1 21 24Z' fill='%23fff'/%3E%3C/svg%3E" />

  <meta property="og:type" content="website" />
  <meta property="og:locale" content="pt_BR" />
  <meta property="og:site_name" content="${escapeHtml(brandName)}" />
  <meta property="og:title" content="${escapeHtml(pageTitle)}" />
  <meta property="og:description" content="${escapeHtml(pageDescription)}" />
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
  <meta property="og:image" content="${escapeHtml(siteUrl)}/og-cover.jpg" />

  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}" />
  <meta name="twitter:description" content="${escapeHtml(pageDescription)}" />
  <meta name="twitter:image" content="${escapeHtml(siteUrl)}/og-cover.jpg" />

  <script type="application/ld+json">${safeJsonForScript(pageJsonLd)}</script>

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
    <nav aria-label="Navegação" class="text-xs text-slate-400 mb-4 flex items-center gap-2">
      <a href="/" class="hover:text-white transition">Início</a>
      <span>/</span>
      <span>${isStore ? 'Lojas' : 'Categorias'}</span>
      <span>/</span>
      <span class="text-slate-200 font-medium">${escapeHtml(page.name)}</span>
    </nav>

    <section class="mb-8 bg-[#0f1629] border border-slate-800/80 rounded-2xl p-6">
      <span class="inline-flex items-center gap-1.5 text-xs font-semibold text-violet-300 bg-violet-500/15 border border-violet-500/30 px-3 py-1 rounded-full mb-3">
        ${escapeHtml(data.brand.badge)}
      </span>
      <h1 class="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">${escapeHtml(pageHeading)}</h1>
      <p class="text-sm text-slate-300 mt-2 max-w-3xl">${escapeHtml(pageDescription)}</p>
    </section>

    <section class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
      ${cardsHtml}
    </section>
  </main>

  <footer class="bg-[#0c111d] border-t border-slate-800/80 py-7 mt-auto">
    <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
      <p class="text-sm font-bold text-white">${escapeHtml(brandName)}</p>
      <p class="text-xs text-slate-400 leading-relaxed mt-1 max-w-3xl">
        Transparência (links de afiliado): esta vitrine participa de programas de afiliados (Nuuvem, Instant Gaming e lojas parceiras). Ao comprar pelos nossos links, podemos receber uma comissão sem nenhum custo extra para você. Preços e estoques podem variar conforme a loja e o câmbio.
      </p>
    </div>
    ${buildFooterNavHtml()}
  </footer>

  <script>
    window.dataLayer = window.dataLayer || [];
    document.addEventListener('click', function (ev) {
      const link = ev.target.closest('a.offer-out-link');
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
  </script>
</body>
</html>`;
}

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

const serializedData = safeJsonForScript(data);
html = html.replace(DATA_MARKER_REGEX, (_, prefix, suffix) => `${prefix}${serializedData}${suffix}`);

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

const dynamicDesc = `Compare promoções verificadas de jogos e keys digitais para PC na Nuuvem e Instant Gaming. ${activeCount} ofertas ativas com ativação Steam e descontos de até ${maxDiscount}% OFF.`;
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

fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

fs.writeFileSync(path.join(DIST_DIR, 'index.html'), html, 'utf8');

const ogSrc = path.join(PUBLIC_DIR, 'og-cover.jpg');
if (fs.existsSync(ogSrc)) {
  fs.copyFileSync(ogSrc, path.join(DIST_DIR, 'og-cover.jpg'));
} else {
  warnings.push('og-cover.jpg não encontrado.');
}

const allSubpages = [...categoryPages, ...storePages];
for (const page of allSubpages) {
  const dir = path.join(DIST_DIR, page.type, page.slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), renderCollectionPage(page), 'utf8');
}

const robotsContent = `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
fs.writeFileSync(path.join(DIST_DIR, 'robots.txt'), robotsContent, 'utf8');

const sitemapUrls = [
  { loc: `${siteUrl}/`, priority: '1.0' },
  ...allSubpages.map((p) => ({ loc: `${siteUrl}${p.path}`, priority: '0.8' })),
];

const sitemapContent = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapUrls
  .map(
    (u) => `  <url>
    <loc>${u.loc}</loc>
    <lastmod>${today.isoDate}</lastmod>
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
console.log(`  • Badge:           ${data.brand.badge}`);
console.log(`  • Ofertas ativas:  ${activeCount} de ${data.offers.length} (até ${maxDiscount}% OFF)`);
console.log(`  • Menor preço reg: ${lowestCount} oferta(s)`);
console.log(`  • Categorias (≥3): ${categoryPages.map((p) => `${p.name} (${p.offers.length})`).join(', ') || 'nenhuma'}`);
console.log(`  • Lojas (≥3):      ${storePages.map((p) => `${p.name} (${p.offers.length})`).join(', ') || 'nenhuma'}`);
console.log(`  • Sitemap URLs:    ${sitemapUrls.length} página(s)`);
