#!/usr/bin/env node
/**
 * build.mjs — Gerador estático do Mercadão do Vini (Node.js puro, ZERO dependências)
 *
 * O que este script faz:
 * 1. Lê ofertas.json e src/template.html.
 * 2. Valida todas as ofertas (IDs duplicados, URLs, preços e datas) — se houver erro, cancela o build.
 * 3. Desativa automaticamente ofertas com expiresAt vencido (horário de Brasília).
 * 4. Avisa no log se alguma oferta ativa tiver checkedAt com mais de 3 dias.
 * 5. Atualiza brand.badge com a data de hoje (dd/mm) e o contador "N ofertas ativas" no HTML/SEO.
 * 6. Injeta os dados entre // EMBEDDED_INITIAL_DATA_START e // EMBEDDED_INITIAL_DATA_END.
 * 7. Regenera o JSON-LD (SEO), sitemap.xml (com lastmod de hoje), robots.txt e copia og-cover.jpg para dist/.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Caminhos principais
const OFERTAS_PATH = path.join(__dirname, 'ofertas.json');
const TEMPLATE_PATH = fs.existsSync(path.join(__dirname, 'src', 'template.html'))
  ? path.join(__dirname, 'src', 'template.html')
  : path.join(__dirname, 'template.html');
const PUBLIC_DIR = fs.existsSync(path.join(__dirname, 'public', 'og-cover.jpg'))
  ? path.join(__dirname, 'public')
  : __dirname;
const DIST_DIR = path.join(__dirname, 'dist');

// ---------------------------------------------------------------------------
// Funções auxiliares de data no horário de Brasília (America/Sao_Paulo)
// ---------------------------------------------------------------------------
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
    isoDate: `${map.year}-${map.month}-${map.day}`, // ex.: 2026-12-10
    ddmm: `${map.day}/${map.month}`,                // ex.: 10/12
  };
}

function parseExpiresAt(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  // Se for só data (YYYY-MM-DD), vale até 23:59:59 no horário de Brasília (UTC-3)
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const ms = Date.parse(`${trimmed}T23:59:59-03:00`);
    return Number.isNaN(ms) ? NaN : ms;
  }

  // Se já vier com hora/timezone ISO
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? NaN : ms;
}

function daysBetweenIsoDates(olderIso, newerIso) {
  const olderMs = Date.parse(`${olderIso}T00:00:00Z`);
  const newerMs = Date.parse(`${newerIso}T00:00:00Z`);
  if (Number.isNaN(olderMs) || Number.isNaN(newerMs)) return null;
  return Math.floor((newerMs - olderMs) / 86400000);
}

// Escapa caracteres especiais para HTML e JSON dentro de <script>
function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj).replace(/<\//g, '<\\/');
}

// ---------------------------------------------------------------------------
// 1. Leitura dos arquivos de entrada
// ---------------------------------------------------------------------------
console.log('🚀 Iniciando build do Mercadão do Vini...\n');

if (!fs.existsSync(OFERTAS_PATH)) {
  console.error('❌ Erro: arquivo ofertas.json não encontrado na raiz do projeto.');
  process.exit(1);
}
if (!fs.existsSync(TEMPLATE_PATH)) {
  console.error('❌ Erro: arquivo src/template.html não encontrado.');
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

// ---------------------------------------------------------------------------
// 2. Validação rigorosa do ofertas.json (se falhar, NÃO gera dist/)
// ---------------------------------------------------------------------------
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

// Verifica se o template ainda tem os marcadores obrigatórios
const DATA_MARKER_REGEX =
  /(\/\/ EMBEDDED_INITIAL_DATA_START\s*const INITIAL_DATA = )[\s\S]*?(;\s*\/\/ EMBEDDED_INITIAL_DATA_END)/;
if (!DATA_MARKER_REGEX.test(templateHtml)) {
  errors.push(
    'Marcadores // EMBEDDED_INITIAL_DATA_START e // EMBEDDED_INITIAL_DATA_END não encontrados em src/template.html.'
  );
}

if (Array.isArray(data?.offers)) {
  const seenIds = new Set();

  data.offers.forEach((offer, idx) => {
    const label = `Oferta #${idx + 1} (${offer?.id || 'sem id'} - ${offer?.title || 'sem título'})`;

    // ID obrigatório e único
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

    // Título e loja obrigatórios
    if (typeof offer.title !== 'string' || !offer.title.trim()) {
      errors.push(`${label}: campo "title" obrigatório.`);
    }
    if (typeof offer.store !== 'string' || !offer.store.trim()) {
      errors.push(`${label}: campo "store" obrigatório.`);
    }

    // URL válida (http ou https)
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

    // Preços válidos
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

    // Valida formato de expiresAt (quando preenchido)
    if (offer.expiresAt) {
      const expMs = parseExpiresAt(offer.expiresAt);
      if (Number.isNaN(expMs)) {
        errors.push(`${label}: "expiresAt" inválido "${offer.expiresAt}". Use YYYY-MM-DD ou data ISO.`);
      }
    }

    // Valida formato de checkedAt (quando preenchido)
    if (offer.checkedAt && !/^\d{4}-\d{2}-\d{2}$/.test(String(offer.checkedAt).trim())) {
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
// 3. Desativa ofertas vencidas (expiresAt) e checa ofertas antigas (checkedAt > 3 dias)
// ---------------------------------------------------------------------------
const now = new Date();
const today = getBrasiliaDateParts(now);
const expiredNow = [];
const staleChecked = [];

for (const offer of data.offers) {
  if (offer.active && offer.expiresAt) {
    const expMs = parseExpiresAt(offer.expiresAt);
    if (expMs !== null && now.getTime() > expMs) {
      offer.active = false;
      offer.featured = false;
      expiredNow.push(`${offer.title} [${offer.id}] (venceu em ${offer.expiresAt})`);
    }
  }

  if (offer.active) {
    if (!offer.checkedAt) {
      staleChecked.push(`${offer.title} [${offer.id}] (sem data em checkedAt)`);
    } else {
      const ageDays = daysBetweenIsoDates(offer.checkedAt, today.isoDate);
      if (ageDays !== null && ageDays > 3) {
        staleChecked.push(`${offer.title} [${offer.id}] (conferido há ${ageDays} dias — ${offer.checkedAt})`);
      }
    }
  }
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
// 4. Atualiza badge com a data de hoje e calcula métricas dinâmicas
// ---------------------------------------------------------------------------
const activeOffers = data.offers.filter((o) => Boolean(o.active));
const activeCount = activeOffers.length;

// Calcula o maior desconto real entre as ofertas ativas
let maxDiscount = 0;
for (const o of activeOffers) {
  let pct = 0;
  if (Number(o.originalPrice) > 0 && Number(o.promoPrice) > 0) {
    pct = Math.round(((Number(o.originalPrice) - Number(o.promoPrice)) / Number(o.originalPrice)) * 100);
  } else if (typeof o.tag === 'string') {
    const m = o.tag.match(/(\d+)\s*%/);
    if (m) pct = Number(m[1]);
  }
  if (pct > maxDiscount && pct <= 99) maxDiscount = pct;
}
if (maxDiscount === 0) maxDiscount = 90;

// Atualiza brand.badge preservando o texto antes da data
const currentBadge = String(data.brand.badge || 'Promoções de hoje').trim();
if (/\d{2}\/\d{2}/.test(currentBadge)) {
  data.brand.badge = currentBadge.replace(/\d{2}\/\d{2}/, today.ddmm);
} else {
  data.brand.badge = `${currentBadge} • ${today.ddmm}`;
}

const siteUrl = String(data.brand.siteUrl || 'https://mercadodovini.netlify.app').replace(/\/+$/, '');
const brandName = String(data.brand.name || 'Mercadão do Vini').trim();

// ---------------------------------------------------------------------------
// 5. Regenera JSON-LD (WebSite + ItemList com ofertas ativas)
// ---------------------------------------------------------------------------
const jsonLdGraph = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'WebSite',
      name: brandName,
      url: `${siteUrl}/`,
      description: data.brand.subtitle || '',
      inLanguage: 'pt-BR',
    },
    {
      '@type': 'ItemList',
      name: `Promoções de jogos de PC — ${brandName}`,
      numberOfItems: activeCount,
      itemListElement: activeOffers.map((o, index) => {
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
    },
  ],
};

// ---------------------------------------------------------------------------
// 6. Monta o HTML final preservando os marcadores e atualizando SEO dinâmico
// ---------------------------------------------------------------------------
let html = templateHtml;

// 6a. Injeta INITIAL_DATA entre os marcadores (usando função para evitar interpretação de $&)
const serializedData = safeJsonForScript(data);
html = html.replace(DATA_MARKER_REGEX, (_, prefix, suffix) => `${prefix}${serializedData}${suffix}`);

// 6b. Atualiza <title> com a contagem dinâmica de ofertas ativas
const dynamicTitle = `${brandName} — ${activeCount} ofertas ativas de jogos de PC`;
html = html.replace(/<title>[\s\S]*?<\/title>/i, () => `<title>${escapeHtmlAttr(dynamicTitle)}</title>`);

// 6c. Atualiza og:title e twitter:title com o maior desconto real
const socialTitle = `${brandName} — ${activeCount} ofertas de jogos de PC até ${maxDiscount}% OFF`;
html = html.replace(
  /(<meta\s+property="og:title"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtmlAttr(socialTitle)}${p2}`
);
html = html.replace(
  /(<meta\s+name="twitter:title"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtmlAttr(socialTitle)}${p2}`
);

// 6d. Atualiza meta description, og:description e twitter:description com a contagem e desconto reais
const dynamicDesc = `Compare promoções verificadas de jogos e keys digitais para PC na Nuuvem e Instant Gaming. ${activeCount} ofertas ativas com ativação Steam e descontos de até ${maxDiscount}% OFF.`;
html = html.replace(
  /(<meta\s+name="description"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtmlAttr(dynamicDesc)}${p2}`
);
html = html.replace(
  /(<meta\s+property="og:description"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtmlAttr(dynamicDesc)}${p2}`
);
html = html.replace(
  /(<meta\s+name="twitter:description"\s+content=")[^"]*(")/i,
  (_, p1, p2) => `${p1}${escapeHtmlAttr(dynamicDesc)}${p2}`
);

// 6e. Atualiza JSON-LD estático
const JSONLD_REGEX = /(<script\s+id="seoJsonLd"\s+type="application\/ld\+json">)[\s\S]*?(<\/script>)/i;
if (JSONLD_REGEX.test(html)) {
  const serializedJsonLd = safeJsonForScript(jsonLdGraph);
  html = html.replace(JSONLD_REGEX, (_, p1, p2) => `${p1}${serializedJsonLd}${p2}`);
} else {
  warnings.push('Bloco <script id="seoJsonLd"> não encontrado no template; JSON-LD não foi atualizado.');
}

// ---------------------------------------------------------------------------
// 7. Gera a pasta dist/ pronta para publicar
// ---------------------------------------------------------------------------
fs.rmSync(DIST_DIR, { recursive: true, force: true });
fs.mkdirSync(DIST_DIR, { recursive: true });

// dist/index.html
fs.writeFileSync(path.join(DIST_DIR, 'index.html'), html, 'utf8');

// dist/og-cover.jpg (se existir em public/)
const ogSrc = path.join(PUBLIC_DIR, 'og-cover.jpg');
if (fs.existsSync(ogSrc)) {
  fs.copyFileSync(ogSrc, path.join(DIST_DIR, 'og-cover.jpg'));
} else {
  warnings.push('public/og-cover.jpg não encontrado.');
}

// dist/robots.txt
const robotsContent = `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
fs.writeFileSync(path.join(DIST_DIR, 'robots.txt'), robotsContent, 'utf8');

// dist/sitemap.xml com lastmod do dia (horário de Brasília)
const sitemapContent = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${siteUrl}/</loc>
    <lastmod>${today.isoDate}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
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
console.log(`  • Saída gerada:    dist/index.html, dist/sitemap.xml, dist/robots.txt, dist/og-cover.jpg`);
