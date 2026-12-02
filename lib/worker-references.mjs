import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { withBrowser } from './worker-browser.mjs';
import {
  fileExists,
  readJsonSafe,
  resolveWithinDir,
  shortHash,
  slugify,
  toPosixRel,
  withFileLock,
  writeJsonAtomic,
} from './worker-utils.mjs';

const DEFAULT_TIMEOUT_MS = 4500;
const MAX_REDIRECTS = 2;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MIN_IMAGE_BYTES = 1024;
const MIN_CONVERTED_PNG_BYTES = 128;
const MAX_INPUT_PIXELS = 4096 * 4096;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const MAX_REFERENCES_PER_FINDING = 2;

const PUBLIC_FETCH_HEADERS = Object.freeze({
  accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
  'user-agent': 'ReviewStudioReferenceBot/1.0 (+public-design-gallery-preview)',
});

const IMAGE_FETCH_HEADERS = Object.freeze({
  accept: 'image/png,image/jpeg;q=0.9,*/*;q=0.1',
  'user-agent': 'ReviewStudioReferenceBot/1.0 (+public-design-gallery-preview)',
});

export const OFFLINE_DESIGN_HEURISTICS =
  'No live visual reference previews were retrieved for this run. Rely on the attached target screenshots and homepage brand brief: establish a clear focal hierarchy, disciplined spacing rhythm, distinct primary vs secondary CTA separation, clean responsive reflow at 390px, and purposeful reduced-motion-safe interactions. Leave option.references as an empty array [].';

export const CURATED_REFERENCES = Object.freeze([
  {
    id: 'framer-architecture-gallery',
    title: 'Framer Community Gallery — Architecture',
    url: 'https://www.framer.com/community/gallery/categories/architecture/',
    source: 'framer',
    keywords: [
      'hero',
      'architecture',
      'editorial',
      'grid',
      'layout',
      'portfolio',
      'gallery',
      'typography',
      'whitespace',
      'spacing',
      'studio',
      'showcase',
      'visual',
      'hierarchy',
    ],
  },
  {
    id: 'framer-community-gallery',
    title: 'Framer Community Gallery',
    url: 'https://www.framer.com/community/gallery/',
    source: 'framer',
    keywords: [
      'header',
      'nav',
      'navigation',
      'pricing',
      'card',
      'cards',
      'bento',
      'saas',
      'product',
      'cta',
      'button',
      'form',
      'footer',
      'responsive',
      'mobile',
    ],
  },
  {
    id: 'awwwards-locomotive',
    title: 'Awwwards — Locomotive',
    url: 'https://www.awwwards.com/sites/locomotive',
    source: 'awwwards',
    keywords: [
      'motion',
      'animation',
      'interaction',
      'hover',
      'transition',
      'editorial',
      'brand',
      'contrast',
      'header',
      'hero',
      'typography',
      'footer',
      'scroll',
    ],
  },
]);

const ALLOWED_IMAGE_HOSTS_BY_SOURCE = Object.freeze({
  framer: ['www.framer.com', 'framer.com', 'framerusercontent.com'],
  awwwards: ['www.awwwards.com', 'awwwards.com', 'assets.awwwards.com'],
  figma: ['www.figma.com', 'figma.com', 's3-alpha.figma.com', 's3-alpha-sig.figma.com', 'cdn.figma.com'],
});

const GENERIC_LOGO_OR_SOCIAL_PATTERN =
  /(?:^|[/_.-])(og[-_]?image|twitter[-_]?card|social[-_]?share|share[-_]?image|favicon|apple-touch-icon|logo|wordmark|brandmark|avatar|avatars|thumb_user|user_\d+|user\d+|badge|sprite|icon|placeholder)(?:[/_.-]|$)|\/default\/user\b|\/avatar\/|\b(?:32x32|48x48|64x64|70x70|80x80)\b/i;

const BOT_CHALLENGE_PATTERNS = [
  /just a moment[\s\S]{0,400}cloudflare/i,
  /attention required[\s\S]{0,400}cloudflare/i,
  /verify you are human/i,
  /are you a human/i,
  /cf-challenge|challenge-platform|challenges\.cloudflare\.com/i,
  /\b(hcaptcha|recaptcha|turnstile|datadome|perimeterx)\b/i,
  /enable javascript and cookies to continue/i,
  /<title[^>]*>\s*(access denied|just a moment|attention required|bot verification)\b/i,
];

const jobReferenceCache = new Map();

export function clearReferenceCache(jobKey = null) {
  if (!jobKey) {
    jobReferenceCache.clear();
    return;
  }
  const prefix = `${String(jobKey)}::`;
  for (const key of jobReferenceCache.keys()) {
    if (key.startsWith(prefix)) {
      jobReferenceCache.delete(key);
    }
  }
}

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80:')
  ) {
    return true;
  }
  // Reject any raw IPv4 or IPv6 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    return true;
  }
  return false;
}

export function validateReferenceUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;

  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return null;

  const pathname = parsed.pathname.replace(/\/{2,}/g, '/');

  if (host === 'www.framer.com' || host === 'framer.com') {
    if (pathname === '/community/gallery' || pathname.startsWith('/community/gallery/')) {
      const canonicalPath = pathname.endsWith('/') ? pathname : `${pathname}/`;
      const url = `https://www.framer.com${canonicalPath}`;
      const segs = canonicalPath.split('/').filter(Boolean);
      const label = segs.length > 2 ? segs[segs.length - 1].replace(/[-_]+/g, ' ') : 'Community Gallery';
      return {
        id: `framer-${shortHash(url, 8)}`,
        source: 'framer',
        url,
        title: `Framer Gallery — ${label.replace(/\b\w/g, (c) => c.toUpperCase())}`,
      };
    }
    return null;
  }

  if (host === 'www.awwwards.com' || host === 'awwwards.com') {
    if (pathname === '/sites' || pathname.startsWith('/sites/')) {
      const url = `https://www.awwwards.com${pathname === '/sites' ? '/sites/' : pathname}`;
      const segs = pathname.split('/').filter(Boolean);
      const label = segs.length > 1 ? segs[segs.length - 1].replace(/[-_]+/g, ' ') : 'Awarded Sites';
      return {
        id: `awwwards-${shortHash(url, 8)}`,
        source: 'awwwards',
        url,
        title: `Awwwards — ${label.replace(/\b\w/g, (c) => c.toUpperCase())}`,
      };
    }
    return null;
  }

  if (host === 'www.figma.com' || host === 'figma.com') {
    if (pathname.startsWith('/design/') || pathname.startsWith('/community/file/')) {
      const url = `https://www.figma.com${pathname}`;
      const segs = pathname.split('/').filter(Boolean);
      const rawName = segs[segs.length - 1] || 'Figma Reference';
      const cleanName = decodeURIComponent(rawName).replace(/[-_]+/g, ' ').slice(0, 60);
      return {
        id: `figma-${shortHash(url, 8)}`,
        source: 'figma',
        url,
        title: `Figma — ${cleanName}`,
      };
    }
    return null;
  }

  return null;
}

export function isAllowedImageUrlForSource(rawUrl, source) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return false;

  const allowed = ALLOWED_IMAGE_HOSTS_BY_SOURCE[source] || [];
  return allowed.some((allowedHost) => host === allowedHost || host.endsWith(`.${allowedHost}`));
}

export function detectBotChallenge(status, htmlOrText = '', headers = null) {
  if (status === 403 || status === 429) {
    return { blocked: true, reason: `http-${status}` };
  }
  const cfMitigated = headers && typeof headers.get === 'function' ? headers.get('cf-mitigated') : null;
  if (cfMitigated && /challenge/i.test(cfMitigated)) {
    return { blocked: true, reason: 'bot-challenge' };
  }
  const sample = String(htmlOrText || '').slice(0, 12000);
  if (status === 503 && /cloudflare|challenge|captcha/i.test(sample)) {
    return { blocked: true, reason: 'bot-challenge' };
  }
  for (const pattern of BOT_CHALLENGE_PATTERNS) {
    if (pattern.test(sample)) {
      return { blocked: true, reason: 'bot-challenge' };
    }
  }
  return { blocked: false, reason: null };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/gi, '&')
    .replace(/&#38;/g, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;/gi, "'");
}

const FRAMER_VERIFIED_BLOB_HOST = 'y4pdgnepgswqffpt.public.blob.vercel-storage.com';
const FRAMER_VERIFIED_BLOB_MEDIA_PATH_RE =
  /^\/media\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpe?g|webp|avif)$/i;

function isSafeFramerOptimizerUrl(parsed) {
  if (!/^\/creators-assets\/_next\/image\/?$/i.test(parsed.pathname)) {
    return true;
  }
  const nestedRaw = parsed.searchParams.get('url');
  if (!nestedRaw || typeof nestedRaw !== 'string') return false;
  const trimmed = nestedRaw.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('data:')) return false;
  if (trimmed.startsWith('/')) {
    return !isLikelyGenericLogoUrl(`https://www.framer.com${trimmed}`);
  }
  let nested;
  try {
    nested = new URL(trimmed);
  } catch {
    return false;
  }
  if (nested.protocol !== 'https:' || nested.username || nested.password) return false;
  if (nested.port && nested.port !== '443') return false;
  const host = nested.hostname.toLowerCase();
  if (isPrivateOrLocalHost(host)) return false;
  if (host === FRAMER_VERIFIED_BLOB_HOST) {
    return FRAMER_VERIFIED_BLOB_MEDIA_PATH_RE.test(nested.pathname);
  }
  const allowed = ALLOWED_IMAGE_HOSTS_BY_SOURCE.framer;
  return allowed.some((allowedHost) => host === allowedHost || host.endsWith(`.${allowedHost}`));
}

function parseRequestedImageWidth(urlStr) {
  try {
    const parsed = new URL(urlStr);
    const wParam = parsed.searchParams.get('w') || parsed.searchParams.get('width');
    if (wParam && /^\d+$/.test(wParam)) return Number(wParam);
  } catch {
    // ignore
  }
  return null;
}

function isLikelyGenericLogoUrl(urlStr) {
  let checkTarget = urlStr;
  try {
    const parsed = new URL(urlStr);
    const embedded = parsed.searchParams.get('url');
    checkTarget = `${parsed.pathname} ${embedded || ''}`;
  } catch {
    // fallback to raw string
  }
  if (/\.svg(?:\?|$)/i.test(checkTarget) || /\.ico(?:\?|$)/i.test(checkTarget)) {
    return true;
  }
  return GENERIC_LOGO_OR_SOCIAL_PATTERN.test(checkTarget);
}

function extractMetaContent(html, propertyName) {
  const escaped = propertyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reA = new RegExp(
    `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["'][^>]*>`,
    'i'
  );
  const reB = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`,
    'i'
  );
  const m = reA.exec(html) || reB.exec(html);
  return m ? decodeHtmlEntities(m[1]).trim() : null;
}

function extractSourcedTitle(html, fallbackTitle) {
  const rawHtml = String(html || '').slice(0, 65536);
  const ogTitle = extractMetaContent(rawHtml, 'og:title');
  if (ogTitle && ogTitle.length >= 2) {
    return ogTitle.replace(/\s+/g, ' ').slice(0, 120);
  }
  const titleMatch = /<title[^>]*>([^<]+)<\/title>/i.exec(rawHtml);
  if (titleMatch) {
    const cleaned = decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
    if (cleaned.length >= 2) return cleaned.slice(0, 120);
  }
  return fallbackTitle;
}

export function extractPreviewImageUrls(html, source, pageUrl) {
  const rawHtml = String(html || '').slice(0, MAX_HTML_BYTES);
  const candidates = [];
  const seen = new Set();

  const addCandidate = (raw, priority = 10) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = decodeHtmlEntities(raw)
      .trim()
      .replace(/\s+\d+(?:\.\d+)?[wx],?$/i, '')
      .replace(/,+$/, '');
    if (!cleaned || cleaned.startsWith('data:')) return;
    let absUrl;
    let parsed;
    try {
      parsed = new URL(cleaned, pageUrl);
      absUrl = parsed.toString();
    } catch {
      return;
    }
    if (!isAllowedImageUrlForSource(absUrl, source)) return;
    if (source === 'framer' && !isSafeFramerOptimizerUrl(parsed)) return;
    if (isLikelyGenericLogoUrl(absUrl)) return;
    const width = parseRequestedImageWidth(absUrl);
    if (width !== null && width < 384) return;
    if (seen.has(absUrl)) return;
    seen.add(absUrl);
    const widthDistance = width !== null ? Math.abs(width - 1140) : 900;
    candidates.push({ url: absUrl, priority, widthDistance });
  };

  if (source === 'framer') {
    const nextImgRe = /(?:https:\/\/www\.framer\.com)?\/creators-assets\/_next\/image\/?\?[^"'\s<>)]+/gi;
    for (const match of rawHtml.matchAll(nextImgRe)) {
      addCandidate(match[0], 1);
    }
    const userContentRe = /https:\/\/[a-z0-9.-]*framerusercontent\.com\/images\/[^"'\s<>)]+/gi;
    for (const match of rawHtml.matchAll(userContentRe)) {
      addCandidate(match[0], 2);
    }
  } else if (source === 'awwwards') {
    let isIndividualSitePage = false;
    try {
      const parsedPage = new URL(pageUrl);
      isIndividualSitePage = /^\/sites\/[^/]+/i.test(parsedPage.pathname);
    } catch {
      // ignore
    }
    if (isIndividualSitePage) {
      const ogImage = extractMetaContent(rawHtml, 'og:image');
      if (ogImage) {
        addCandidate(ogImage, 0);
      }
    }
    const screenshotRe =
      /https:\/\/assets\.awwwards\.com\/awards\/screenshots\/[^"'\s<>)]+\.(?:png|jpe?g|webp)(?:\?[^"'\s<>)]*)?/gi;
    for (const match of rawHtml.matchAll(screenshotRe)) {
      addCandidate(match[0], 1);
    }
    const submissionRe =
      /https:\/\/assets\.awwwards\.com\/awards\/submissions\/[^"'\s<>)]+\.(?:png|jpe?g|webp)(?:\?[^"'\s<>)]*)?/gi;
    for (const match of rawHtml.matchAll(submissionRe)) {
      addCandidate(match[0], 2);
    }
    const mediaRe =
      /https:\/\/assets\.awwwards\.com\/awards\/(?:sites_of_the_day|media|element)\/[^"'\s<>)]+\.(?:png|jpe?g|webp)(?:\?[^"'\s<>)]*)?/gi;
    for (const match of rawHtml.matchAll(mediaRe)) {
      addCandidate(match[0], 3);
    }
  }

  candidates.sort((a, b) => a.priority - b.priority || a.widthDistance - b.widthDistance);
  return candidates.map((c) => c.url).slice(0, 4);
}

function combineSignals(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Reference fetch timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new Error('Aborted'));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason || new Error('Aborted'));
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

function raceWithSignal(promise, abortSignal) {
  if (!abortSignal) return promise;
  if (abortSignal.aborted) {
    return Promise.reject(abortSignal.reason || new Error('Request aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortSignal.reason || new Error('Request aborted'));
    abortSignal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        abortSignal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function readBoundedBuffer(res, maxBytes, abortSignal) {
  const lenHeader = res?.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
  if (lenHeader && /^\d+$/.test(lenHeader.trim()) && Number(lenHeader) > maxBytes) {
    await res?.body?.cancel?.().catch?.(() => {});
    return { ok: false, reason: 'response-too-large' };
  }
  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await raceWithSignal(reader.read(), abortSignal);
        if (done) break;
        if (!value) continue;
        const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        total += chunk.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: 'response-too-large' };
        }
        chunks.push(chunk);
      }
      return { ok: true, buffer: Buffer.concat(chunks, total) };
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }
  if (typeof res?.arrayBuffer === 'function') {
    const arrBuf = await raceWithSignal(res.arrayBuffer(), abortSignal);
    const buf = Buffer.from(arrBuf);
    if (buf.length > maxBytes) return { ok: false, reason: 'response-too-large' };
    return { ok: true, buffer: buf };
  }
  if (typeof res?.text === 'function') {
    const txt = await raceWithSignal(res.text(), abortSignal);
    const buf = Buffer.from(String(txt || ''), 'utf8');
    if (buf.length > maxBytes) return { ok: false, reason: 'response-too-large' };
    return { ok: true, buffer: buf };
  }
  return { ok: true, buffer: Buffer.alloc(0) };
}

async function fetchWithValidatedRedirects(
  url,
  { headers, fetcher, timeoutMs, signal, validateTarget, readBody = false, maxBytes = MAX_HTML_BYTES }
) {
  const guard = combineSignals(timeoutMs, signal);
  let currentUrl = url;
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const res = await raceWithSignal(
        fetcher(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers,
          signal: guard.signal,
        }),
        guard.signal
      );

      const status = Number(res?.status || 0);
      if (status >= 300 && status < 400) {
        await res?.body?.cancel?.().catch?.(() => {});
        const loc = res?.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
        if (!loc || hop === MAX_REDIRECTS) {
          return { ok: false, reason: 'redirect-denied', status };
        }
        let nextUrl;
        try {
          nextUrl = new URL(loc, currentUrl).toString();
        } catch {
          return { ok: false, reason: 'redirect-denied', status };
        }
        if (!validateTarget(nextUrl)) {
          return { ok: false, reason: 'redirect-denied', status };
        }
        currentUrl = nextUrl;
        continue;
      }

      if (!readBody) {
        return { ok: true, response: res, headers: res?.headers || null, finalUrl: currentUrl, status };
      }

      const bodyRes = await readBoundedBuffer(res, maxBytes, guard.signal);
      if (!bodyRes.ok) {
        return { ok: false, reason: bodyRes.reason, status };
      }
      return {
        ok: true,
        headers: res?.headers || null,
        finalUrl: currentUrl,
        status,
        buffer: bodyRes.buffer,
      };
    }
    return { ok: false, reason: 'redirect-denied', status: 0 };
  } finally {
    guard.cleanup();
  }
}

function isPngBuffer(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  );
}

function isJpegBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

async function normalizeVisionCompatibleImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
    return { ok: false, reason: 'invalid-image-size' };
  }
  if (isPngBuffer(buf)) {
    if (buf.length < MIN_IMAGE_BYTES) return { ok: false, reason: 'invalid-image-size' };
    return { ok: true, buffer: buf, ext: '.png' };
  }
  if (isJpegBuffer(buf)) {
    if (buf.length < MIN_IMAGE_BYTES) return { ok: false, reason: 'invalid-image-size' };
    return { ok: true, buffer: buf, ext: '.jpg' };
  }
  try {
    const pipeline = sharp(buf, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' });
    const meta = await pipeline.metadata();
    if (!meta?.width || !meta?.height || meta.width < 64 || meta.height < 64) {
      return { ok: false, reason: 'invalid-image-dimensions' };
    }
    if (meta.width * meta.height > MAX_INPUT_PIXELS) {
      return { ok: false, reason: 'image-too-large' };
    }
    const converted = await pipeline
      .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
    if (!isPngBuffer(converted) || converted.length < MIN_CONVERTED_PNG_BYTES || converted.length > MAX_IMAGE_BYTES) {
      return { ok: false, reason: 'invalid-image-size' };
    }
    return { ok: true, buffer: converted, ext: '.png' };
  } catch {
    return { ok: false, reason: 'unsupported-image-format' };
  }
}

async function downloadValidatedImage(imageUrl, { source, artifactsDir, slugBase, fetcher, timeoutMs, signal }) {
  if (!isAllowedImageUrlForSource(imageUrl, source)) {
    return { ok: false, reason: 'disallowed-image-host' };
  }
  if (isLikelyGenericLogoUrl(imageUrl)) {
    return { ok: false, reason: 'generic-logo-rejected' };
  }

  const fetched = await fetchWithValidatedRedirects(imageUrl, {
    headers: IMAGE_FETCH_HEADERS,
    fetcher,
    timeoutMs,
    signal,
    readBody: true,
    maxBytes: MAX_IMAGE_BYTES,
    validateTarget: (nextUrl) => isAllowedImageUrlForSource(nextUrl, source) && !isLikelyGenericLogoUrl(nextUrl),
  });
  if (!fetched.ok) {
    return { ok: false, reason: fetched.reason };
  }

  if (fetched.status === 403 || fetched.status === 429) {
    return { ok: false, reason: `http-${fetched.status}` };
  }
  if (fetched.status < 200 || fetched.status >= 300) {
    return { ok: false, reason: `http-${fetched.status}` };
  }

  const contentType =
    fetched.headers && typeof fetched.headers.get === 'function' ? fetched.headers.get('content-type') || '' : '';
  if (contentType && !/^image\/(png|jpe?g|webp|avif|gif|tiff)/i.test(contentType)) {
    return { ok: false, reason: 'non-image-content' };
  }

  const normalized = await normalizeVisionCompatibleImage(fetched.buffer);
  if (!normalized.ok) {
    return { ok: false, reason: normalized.reason };
  }

  const relPath = `references/${slugBase}-${shortHash(imageUrl, 8)}${normalized.ext}`;
  const absPath = resolveWithinDir(artifactsDir, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, normalized.buffer);

  return {
    ok: true,
    previewImageRel: toPosixRel(artifactsDir, absPath),
    previewImageAbs: absPath,
  };
}

async function defaultBrowserCapture({ url, source, artifactsDir, slugBase, timeoutMs }) {
  const relPath = `references/${slugBase}-${shortHash(url, 8)}.png`;
  const absPath = resolveWithinDir(artifactsDir, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });

  return withBrowser(async (browser) => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: PUBLIC_FETCH_HEADERS['user-agent'],
    });
    const page = await context.newPage();
    try {
      await page.route('**/*', async (route) => {
        const reqUrl = route.request().url();
        const isNav = route.request().isNavigationRequest();
        const allowed = isNav
          ? Boolean(validateReferenceUrl(reqUrl))
          : isAllowedImageUrlForSource(reqUrl, source) || Boolean(validateReferenceUrl(reqUrl));
        if (!allowed) {
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
      });

      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      const status = response ? response.status() : 0;
      const finalUrl = page.url();
      if (!validateReferenceUrl(finalUrl)) {
        return { ok: false, reason: 'redirect-denied' };
      }

      const pageText = await page.evaluate(() => `${document.title || ''}\n${(document.body?.innerText || '').slice(0, 4000)}`).catch(() => '');
      const challenge = detectBotChallenge(status, pageText, response?.headers ? { get: (k) => response.headers()[k.toLowerCase()] } : null);
      if (challenge.blocked) {
        return { ok: false, reason: challenge.reason };
      }
      if (status < 200 || status >= 300) {
        return { ok: false, reason: `http-${status}` };
      }

      await page.screenshot({ path: absPath, fullPage: false, timeout: timeoutMs });
      return {
        ok: true,
        previewImageRel: toPosixRel(artifactsDir, absPath),
        previewImageAbs: absPath,
      };
    } catch {
      return { ok: false, reason: 'browser-failed' };
    } finally {
      await context.close().catch(() => {});
    }
  });
}

async function fetchSingleReference(ref, { artifactsDir, fetcher, browserRunner, timeoutMs, signal }) {
  const slugBase = slugify(ref.id || ref.title, 'ref', 36);
  const buildFallback = (reason) => ({
    id: ref.id,
    title: ref.title,
    url: ref.url,
    source: ref.source,
    status: 'failed',
    basis: 'unavailable',
    liveVisited: false,
    failureReason: reason,
    previewImageRel: null,
    previewImageAbs: null,
  });

  try {
    if (ref.source === 'figma') {
      const oembedUrl = `https://www.figma.com/api/oembed?url=${encodeURIComponent(ref.url)}`;
      const fetched = await fetchWithValidatedRedirects(oembedUrl, {
        headers: { accept: 'application/json', 'user-agent': PUBLIC_FETCH_HEADERS['user-agent'] },
        fetcher,
        timeoutMs,
        signal,
        readBody: true,
        maxBytes: MAX_JSON_BYTES,
        validateTarget: (nextUrl) => nextUrl.startsWith('https://www.figma.com/'),
      });
      if (!fetched.ok) return buildFallback(fetched.reason);
      if (fetched.status === 403 || fetched.status === 429) return buildFallback(`http-${fetched.status}`);
      if (fetched.status < 200 || fetched.status >= 300) return buildFallback(`http-${fetched.status}`);

      let payload = null;
      try {
        payload = JSON.parse(fetched.buffer.toString('utf8'));
      } catch {
        payload = null;
      }
      const thumbUrl = payload?.thumbnail_url;
      if (!thumbUrl || typeof thumbUrl !== 'string') {
        return buildFallback('no-oembed-thumbnail');
      }

      const img = await downloadValidatedImage(thumbUrl, {
        source: 'figma',
        artifactsDir,
        slugBase,
        fetcher,
        timeoutMs,
        signal,
      });
      if (!img.ok) return buildFallback(img.reason);

      return {
        id: ref.id,
        title: String(payload?.title || ref.title).trim(),
        url: ref.url,
        source: 'figma',
        status: 'fetched',
        basis: 'oembed-thumbnail',
        liveVisited: true,
        failureReason: null,
        previewImageRel: img.previewImageRel,
        previewImageAbs: img.previewImageAbs,
      };
    }

    // Framer gallery or Awwwards site: fetch public HTML first with validated redirects
    const fetched = await fetchWithValidatedRedirects(ref.url, {
      headers: PUBLIC_FETCH_HEADERS,
      fetcher,
      timeoutMs,
      signal,
      readBody: true,
      maxBytes: MAX_HTML_BYTES,
      validateTarget: (nextUrl) => Boolean(validateReferenceUrl(nextUrl)),
    });
    if (!fetched.ok) return buildFallback(fetched.reason);

    const html = fetched.buffer.toString('utf8');
    const challenge = detectBotChallenge(fetched.status, html, fetched.headers || null);
    if (challenge.blocked) {
      return buildFallback(challenge.reason);
    }
    if (fetched.status < 200 || fetched.status >= 300) {
      return buildFallback(`http-${fetched.status}`);
    }

    const sourcedTitle = extractSourcedTitle(html, ref.title);
    const previewUrls = extractPreviewImageUrls(html, ref.source, fetched.finalUrl || ref.url);
    for (const candidateUrl of previewUrls) {
      const img = await downloadValidatedImage(candidateUrl, {
        source: ref.source,
        artifactsDir,
        slugBase,
        fetcher,
        timeoutMs,
        signal,
      });
      if (img.ok) {
        return {
          id: ref.id,
          title: sourcedTitle,
          url: ref.url,
          source: ref.source,
          status: 'fetched',
          basis: 'live-preview',
          liveVisited: true,
          failureReason: null,
          previewImageRel: img.previewImageRel,
          previewImageAbs: img.previewImageAbs,
        };
      }
    }

    // Only attempt bounded Playwright capture if explicitly provided or HTML succeeded without challenge
    if (typeof browserRunner === 'function') {
      const cap = await browserRunner({
        url: ref.url,
        source: ref.source,
        artifactsDir,
        slugBase,
        timeoutMs,
        signal,
      });
      if (cap?.ok && cap.previewImageAbs) {
        return {
          id: ref.id,
          title: sourcedTitle,
          url: ref.url,
          source: ref.source,
          status: 'fetched',
          basis: 'live-preview',
          liveVisited: true,
          failureReason: null,
          previewImageRel: cap.previewImageRel || toPosixRel(artifactsDir, cap.previewImageAbs),
          previewImageAbs: cap.previewImageAbs,
        };
      }
      return buildFallback(cap?.reason || 'no-preview');
    }

    return buildFallback('no-preview');
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (/timed out|timeout|abort/i.test(msg)) {
      return buildFallback('timeout');
    }
    return buildFallback('offline');
  }
}

async function getOrFetchCachedReference(ref, opts) {
  const jobKey = opts.jobId ? String(opts.jobId) : path.resolve(opts.artifactsDir);
  const cacheKey = `${jobKey}::${ref.url}`;

  if (jobReferenceCache.has(cacheKey)) {
    return jobReferenceCache.get(cacheKey);
  }

  const inFlight = (async () => {
    const cacheIndexAbs = resolveWithinDir(opts.artifactsDir, 'references/cache-index.json');
    const diskCache = (await readJsonSafe(cacheIndexAbs, null)) || {};
    const diskEntry = diskCache[ref.url];
    if (diskEntry && diskEntry.status === 'fetched' && diskEntry.previewImageRel) {
      const abs = resolveWithinDir(opts.artifactsDir, diskEntry.previewImageRel);
      if (await fileExists(abs)) {
        try {
          const cachedBuf = await fs.readFile(abs);
          const extLower = path.extname(abs).toLowerCase();
          if ((extLower === '.png' && isPngBuffer(cachedBuf)) || ((extLower === '.jpg' || extLower === '.jpeg') && isJpegBuffer(cachedBuf))) {
            return {
              ...diskEntry,
              previewImageAbs: abs,
            };
          }
          const normalized = await normalizeVisionCompatibleImage(cachedBuf);
          if (normalized.ok) {
            const nextRel = `${diskEntry.previewImageRel.replace(/\.[^./]+$/, '')}${normalized.ext}`;
            const nextAbs = resolveWithinDir(opts.artifactsDir, nextRel);
            await fs.writeFile(nextAbs, normalized.buffer);
            const upgraded = { ...diskEntry, previewImageRel: toPosixRel(opts.artifactsDir, nextAbs) };
            await withFileLock(cacheIndexAbs, async () => {
              const latest = (await readJsonSafe(cacheIndexAbs, null)) || {};
              latest[ref.url] = upgraded;
              await writeJsonAtomic(cacheIndexAbs, latest);
            }).catch(() => {});
            return { ...upgraded, previewImageAbs: nextAbs };
          }
        } catch {
          // Fall through to re-fetch if cached file is unreadable or corrupt
        }
      }
    }

    const result = await fetchSingleReference(ref, opts);
    await withFileLock(cacheIndexAbs, async () => {
      const latest = (await readJsonSafe(cacheIndexAbs, null)) || {};
      latest[ref.url] = {
        id: result.id,
        title: result.title,
        url: result.url,
        source: result.source,
        status: result.status,
        basis: result.basis,
        liveVisited: result.liveVisited,
        failureReason: result.failureReason,
        previewImageRel: result.previewImageRel,
        cachedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(cacheIndexAbs, latest);
    }).catch(() => {});

    return result;
  })();

  jobReferenceCache.set(cacheKey, inFlight);
  return inFlight;
}

export function selectReferencesForFinding({ finding = {}, brief = '', jobReferenceUrls = [] } = {}) {
  const haystack = `${finding.section || ''} ${finding.issue || ''} ${finding.impact || ''} ${brief || ''}`.toLowerCase();

  const customRefs = [];
  const seenUrls = new Set();
  for (const raw of Array.isArray(jobReferenceUrls) ? jobReferenceUrls : []) {
    const validated = validateReferenceUrl(raw);
    if (!validated || seenUrls.has(validated.url)) continue;
    seenUrls.add(validated.url);
    const curatedMatch = CURATED_REFERENCES.find((c) => c.url === validated.url);
    customRefs.push(curatedMatch ? { ...curatedMatch } : { ...validated });
  }

  const scoredCurated = CURATED_REFERENCES.map((entry, idx) => {
    let score = 0;
    for (const kw of entry.keywords) {
      if (haystack.includes(kw)) score += 2;
    }
    return { entry, score, idx };
  }).sort((a, b) => b.score - a.score || a.idx - b.idx);

  const selected = [];
  for (const ref of customRefs) {
    if (selected.length >= MAX_REFERENCES_PER_FINDING) break;
    selected.push(ref);
  }

  for (const { entry } of scoredCurated) {
    if (selected.length >= MAX_REFERENCES_PER_FINDING) break;
    if (seenUrls.has(entry.url)) continue;
    // Prefer source diversity when pairing a 2nd reference
    if (selected.length === 1 && selected[0].source === entry.source) {
      const diverse = scoredCurated.find((item) => !seenUrls.has(item.entry.url) && item.entry.source !== selected[0].source);
      if (diverse) {
        seenUrls.add(diverse.entry.url);
        selected.push({ ...diverse.entry });
        continue;
      }
    }
    seenUrls.add(entry.url);
    selected.push({ ...entry });
  }

  return selected;
}

export async function resolveFindingReferences({
  finding = {},
  brief = '',
  jobReferenceUrls = [],
  artifactsDir,
  jobId = null,
  signal = null,
  transport = null,
  fetcher = null,
  browserRunner = null,
  enableBrowserFallback = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!artifactsDir) {
    return { consulted: [], images: [], manifest: [], offlineHeuristics: OFFLINE_DESIGN_HEURISTICS };
  }

  const effectiveFetcher = typeof transport === 'function' ? transport : typeof fetcher === 'function' ? fetcher : globalThis.fetch;
  const effectiveBrowser =
    typeof browserRunner === 'function' ? browserRunner : enableBrowserFallback ? defaultBrowserCapture : null;
  const boundedTimeout = Math.max(200, Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 15000));

  const selected = selectReferencesForFinding({ finding, brief, jobReferenceUrls });
  const resolved = await Promise.all(
    selected.map((ref) =>
      getOrFetchCachedReference(ref, {
        artifactsDir,
        jobId,
        fetcher: effectiveFetcher,
        browserRunner: effectiveBrowser,
        timeoutMs: boundedTimeout,
        signal,
      })
    )
  );

  // Live-only citations: include ONLY references whose live visual preview was actually retrieved
  const consulted = [];
  const images = [];
  const manifest = [];
  for (const item of resolved) {
    if (item.status !== 'fetched' || !item.liveVisited || !item.previewImageAbs) continue;
    if (!(await fileExists(item.previewImageAbs))) continue;
    consulted.push(item);
    images.push(item.previewImageAbs);
    manifest.push({
      id: item.id,
      title: item.title,
      url: item.url,
      source: item.source,
      basis: item.basis,
      liveVisited: true,
      attachedImageIndex: images.length,
      notes: `Live visual preview retrieved (${item.basis}) from ${item.url}.`,
    });
  }

  return {
    consulted,
    images,
    manifest,
    offlineHeuristics: consulted.length === 0 ? OFFLINE_DESIGN_HEURISTICS : '',
  };
}

export function normalizeOptionReferences(rawReferences, consultedReferences = []) {
  if (!Array.isArray(rawReferences) || rawReferences.length === 0) return [];
  if (!Array.isArray(consultedReferences) || consultedReferences.length === 0) return [];

  const byUrl = new Map();
  const byId = new Map();
  for (const ref of consultedReferences) {
    if (!ref || !ref.url || ref.liveVisited === false) continue;
    byUrl.set(ref.url.toLowerCase(), ref);
    if (ref.id) byId.set(String(ref.id).toLowerCase(), ref);
  }

  const normalized = [];
  const seen = new Set();
  for (const item of rawReferences) {
    if (!item || typeof item !== 'object') continue;
    const rawUrl = String(item.url || '').trim();
    const validated = validateReferenceUrl(rawUrl);
    const matched =
      (validated && byUrl.get(validated.url.toLowerCase())) ||
      byUrl.get(rawUrl.toLowerCase()) ||
      (item.id ? byId.get(String(item.id).toLowerCase()) : null);
    if (!matched) continue;
    if (seen.has(matched.url)) continue;

    const insight = String(item.insight || '').trim().slice(0, 420);
    if (!insight) continue;

    seen.add(matched.url);
    normalized.push({
      title: matched.title,
      url: matched.url,
      source: matched.source,
      insight,
    });
    if (normalized.length >= MAX_REFERENCES_PER_FINDING) break;
  }

  return normalized;
}
