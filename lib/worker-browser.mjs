import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  assertHttpUrl,
  assertLoopbackUrl,
  fileExists,
  normalizeRoutePath,
  redactSecrets,
  resolveWithinDir,
  routeToSlug,
  shortHash,
  toPosixRel,
} from './worker-utils.mjs';

export const DESKTOP_VIEWPORT = Object.freeze({ width: 1440, height: 900 });
export const MOBILE_VIEWPORT = Object.freeze({ width: 390, height: 844 });
const SKIPPED_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|pdf|zip|gz|tar|mp4|webm|mp3|wav|woff2?|ttf|eot|css|js|mjs|json|xml|map|txt)$/i;

async function launchChromium() {
  const { chromium } = await import('playwright');
  return chromium.launch({
    headless: true,
    args: ['--disable-dev-shm-usage', '--no-first-run'],
  });
}

export async function withBrowser(fn) {
  const browser = await launchChromium();
  try {
    return await fn(browser);
  } finally {
    await browser.close().catch(() => {});
  }
}

async function settlePage(page) {
  await page.waitForLoadState('networkidle', { timeout: 3500 }).catch(() => {});
  await page
    .evaluate(async () => {
      try {
        if (document.fonts && document.fonts.ready) {
          await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2500))]);
        }
      } catch {
        // Ignore font wait failure
      }
      const imgs = Array.from(document.images || []).slice(0, 40);
      await Promise.race([
        Promise.all(
          imgs.map((img) =>
            img.complete
              ? Promise.resolve()
              : new Promise((r) => {
                  img.addEventListener('load', r, { once: true });
                  img.addEventListener('error', r, { once: true });
                })
          )
        ),
        new Promise((r) => setTimeout(r, 2500)),
      ]);
    })
    .catch(() => {});
}

export const LONG_PAGE_HEIGHT_THRESHOLD = 9000;
export const LONG_PAGE_SECTION_BATCH_SIZE = 7;
export const MAX_SLICE_CAPTURE_HEIGHT = 4500;

async function takeBoundedScreenshot(page, absPath) {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const height = await page.evaluate(() => document.documentElement?.scrollHeight || 900).catch(() => 900);
  if (height > LONG_PAGE_HEIGHT_THRESHOLD) {
    const vp = page.viewportSize() || DESKTOP_VIEWPORT;
    await page.screenshot({
      path: absPath,
      clip: { x: 0, y: 0, width: vp.width, height: LONG_PAGE_HEIGHT_THRESHOLD },
    });
  } else {
    await page.screenshot({ path: absPath, fullPage: true });
  }
}

export function planLongPageSlices(routeCapture, options = {}) {
  const maxSectionsPerSlice = Math.max(1, Number(options.maxSectionsPerSlice) || LONG_PAGE_SECTION_BATCH_SIZE);
  const heightThreshold = Math.max(900, Number(options.heightThreshold) || LONG_PAGE_HEIGHT_THRESHOLD);
  const maxBandHeight = Math.max(900, Number(options.maxBandHeight) || MAX_SLICE_CAPTURE_HEIGHT);

  const rawSections = Array.isArray(routeCapture?.dom?.sections)
    ? routeCapture.dom.sections
    : Array.isArray(routeCapture?.sections)
      ? routeCapture.sections
      : [];

  const sortedSections = rawSections
    .map((section, originalIndex) => ({
      section,
      originalIndex,
      y: Math.max(0, Number(section?.rect?.y) || 0),
      h: Math.max(0, Number(section?.rect?.height) || 0),
    }))
    .sort((a, b) => (a.y !== b.y ? a.y - b.y : a.originalIndex - b.originalIndex));

  const maxSectionBottom = sortedSections.reduce((max, item) => Math.max(max, item.y + item.h), 0);
  const estimatedHeight = Math.max(
    Number(routeCapture?.dom?.scrollHeight) || 0,
    Number(routeCapture?.dom?.documentHeight) || 0,
    Number(routeCapture?.metrics?.scrollHeight) || 0,
    maxSectionBottom,
    DESKTOP_VIEWPORT.height
  );

  const isLongPage = sortedSections.length > maxSectionsPerSlice || estimatedHeight > heightThreshold;
  if (!isLongPage) {
    return {
      isLongPage: false,
      estimatedHeight,
      totalSections: sortedSections.length,
      slices: [
        {
          index: 0,
          total: 1,
          label: 'Full page',
          sectionStart: 0,
          sectionEnd: sortedSections.length,
          sections: sortedSections.map((item) => item.section),
          yStart: 0,
          yEnd: estimatedHeight,
          useWholePageImages: true,
        },
      ],
    };
  }

  const groups = [];
  if (sortedSections.length === 0) {
    for (let y = 0; y < estimatedHeight; y += maxBandHeight) {
      groups.push({
        items: [],
        yStart: y,
        yEnd: Math.min(estimatedHeight, y + maxBandHeight),
      });
    }
  } else {
    let current = [];
    let bandStart = sortedSections[0].y;
    let bandEnd = sortedSections[0].y + sortedSections[0].h;

    for (const item of sortedSections) {
      const nextEnd = Math.max(bandEnd, item.y + item.h);
      const exceedsCount = current.length >= maxSectionsPerSlice;
      const exceedsHeight = current.length > 0 && nextEnd - bandStart > maxBandHeight;
      if (exceedsCount || exceedsHeight) {
        groups.push({ items: current, yStart: bandStart, yEnd: Math.max(bandEnd, bandStart + 1) });
        current = [item];
        bandStart = item.y;
        bandEnd = item.y + item.h;
      } else {
        if (current.length === 0) {
          bandStart = item.y;
          bandEnd = item.y + item.h;
        } else {
          bandEnd = nextEnd;
        }
        current.push(item);
      }
    }
    if (current.length > 0) {
      groups.push({ items: current, yStart: bandStart, yEnd: Math.max(bandEnd, bandStart + 1) });
    }
  }

  let offset = 0;
  const total = groups.length;
  const slices = groups.map((group, index) => {
    const sections = group.items.map((item) => item.section);
    const sectionStart = offset;
    const sectionEnd = offset + sections.length;
    offset = sectionEnd;
    const firstName = sections[0]?.sectionName || `Region ${index + 1}`;
    const lastName = sections[sections.length - 1]?.sectionName || firstName;
    const label =
      sections.length > 1 && firstName !== lastName
        ? `Slice ${index + 1}/${total}: ${firstName} -> ${lastName}`
        : `Slice ${index + 1}/${total}: ${firstName}`;
    return {
      index,
      total,
      label,
      sectionStart,
      sectionEnd,
      sections,
      yStart: Math.max(0, Math.round(group.yStart)),
      yEnd: Math.max(Math.round(group.yStart) + 1, Math.round(group.yEnd)),
      useWholePageImages: false,
    };
  });

  return {
    isLongPage: true,
    estimatedHeight,
    totalSections: sortedSections.length,
    slices,
  };
}

async function measureSliceRegionOnPage(page, slice, totalSlices) {
  const selectors = (slice.sections || []).map((s) => s?.selector).filter(Boolean);
  return page
    .evaluate(
      ({ selectors: sels, fallbackStart, fallbackEnd, sliceIndex, total }) => {
        const scrollHeight = Math.max(
          document.documentElement?.scrollHeight || 0,
          document.body?.scrollHeight || 0,
          window.innerHeight || 900
        );
        let minTop = Infinity;
        let maxBottom = -Infinity;
        for (const sel of sels) {
          try {
            const el = document.querySelector(sel);
            if (!el) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const top = rect.top + window.scrollY;
            const bottom = rect.bottom + window.scrollY;
            if (top < minTop) minTop = top;
            if (bottom > maxBottom) maxBottom = bottom;
          } catch {
            // Ignore invalid selector
          }
        }
        if (Number.isFinite(minTop) && Number.isFinite(maxBottom) && maxBottom > minTop) {
          const yStart = Math.max(0, Math.min(Math.floor(minTop), Math.max(0, scrollHeight - 1)));
          const yEnd = Math.max(yStart + 1, Math.min(Math.ceil(maxBottom), scrollHeight));
          return { yStart, yEnd, scrollHeight };
        }
        const safeTotal = Math.max(1, total || 1);
        const propStart = Math.floor((sliceIndex / safeTotal) * scrollHeight);
        const propEnd = Math.ceil(((sliceIndex + 1) / safeTotal) * scrollHeight);
        const useFallback =
          Number.isFinite(fallbackStart) &&
          Number.isFinite(fallbackEnd) &&
          fallbackEnd > fallbackStart &&
          fallbackEnd <= scrollHeight * 1.25;
        const yStart = Math.max(
          0,
          Math.min(Math.floor(useFallback ? fallbackStart : propStart), Math.max(0, scrollHeight - 1))
        );
        const yEnd = Math.max(
          yStart + 1,
          Math.min(Math.ceil(useFallback ? fallbackEnd : propEnd), scrollHeight)
        );
        return { yStart, yEnd, scrollHeight };
      },
      {
        selectors,
        fallbackStart: slice.yStart,
        fallbackEnd: slice.yEnd,
        sliceIndex: slice.index,
        total: totalSlices,
      }
    )
    .catch(() => ({
      yStart: Math.max(0, Number(slice.yStart) || 0),
      yEnd: Math.max(1, Number(slice.yEnd) || DESKTOP_VIEWPORT.height),
      scrollHeight: Math.max(Number(slice.yEnd) || DESKTOP_VIEWPORT.height, DESKTOP_VIEWPORT.height),
    }));
}

async function takeVerticalRegionScreenshot(page, absPath, { yStart, yEnd }) {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const vp = page.viewportSize() || DESKTOP_VIEWPORT;
  await page
    .evaluate(async (targetY) => {
      window.scrollTo(0, targetY);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const imgs = Array.from(document.images || [])
        .filter((img) => {
          const rect = img.getBoundingClientRect();
          return rect.bottom >= -200 && rect.top <= window.innerHeight + 600;
        })
        .slice(0, 20);
      await Promise.race([
        Promise.all(
          imgs.map((img) =>
            img.complete
              ? Promise.resolve()
              : new Promise((r) => {
                  img.addEventListener('load', r, { once: true });
                  img.addEventListener('error', r, { once: true });
                })
          )
        ),
        new Promise((r) => setTimeout(r, 800)),
      ]);
    }, yStart)
    .catch(() => {});

  const metrics = await page
    .evaluate(() => ({
      scrollY: Math.round(window.scrollY || 0),
      scrollHeight: Math.max(
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0,
        window.innerHeight || 900
      ),
      innerWidth: Math.round(window.innerWidth || 0),
      innerHeight: Math.round(window.innerHeight || 0),
    }))
    .catch(() => ({
      scrollY: yStart,
      scrollHeight: Math.max(yEnd, vp.height),
      innerWidth: vp.width,
      innerHeight: vp.height,
    }));

  const width = Math.max(1, Math.min(vp.width, metrics.innerWidth || vp.width));
  const viewportHeight = Math.max(1, metrics.innerHeight || vp.height);
  const desiredHeight = Math.max(1, yEnd - yStart);
  const offsetInViewport = Math.max(0, Math.min(yStart - metrics.scrollY, Math.max(0, viewportHeight - 1)));
  const remainingDoc = Math.max(1, metrics.scrollHeight - (metrics.scrollY + offsetInViewport));
  const clipHeight = Math.max(
    1,
    Math.min(Math.max(desiredHeight, Math.min(viewportHeight, remainingDoc)), MAX_SLICE_CAPTURE_HEIGHT, remainingDoc)
  );
  const clipY =
    offsetInViewport + clipHeight <= viewportHeight
      ? offsetInViewport
      : Math.max(0, Math.min(offsetInViewport, Math.max(0, viewportHeight - 1)));

  try {
    await page.screenshot({
      path: absPath,
      clip: { x: 0, y: clipY, width, height: clipHeight },
    });
  } catch {
    await page.screenshot({ path: absPath });
  }
}

export async function captureRouteRegionScreenshots(
  browser,
  { baseUrl, routePath, artifactsDir, relDir = 'routes', slices = [] }
) {
  if (!Array.isArray(slices) || slices.length === 0) return [];
  const base = assertHttpUrl(baseUrl, 'baseUrl');
  const normPath = normalizeRoutePath(routePath);
  const targetUrl = new URL(normPath, base).toString();
  const slug = routeToSlug(normPath);
  const out = slices.map((slice) => ({
    index: slice.index,
    desktop: null,
    mobile: null,
    desktopRegion: null,
    mobileRegion: null,
  }));

  const captureViewport = async (viewport, key) => {
    const context = await browser.newContext({ viewport });
    try {
      const page = await context.newPage();
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await settlePage(page);
      for (let i = 0; i < slices.length; i += 1) {
        const region = await measureSliceRegionOnPage(page, slices[i], slices.length);
        const relPath = `screenshots/${relDir}/${slug}-slice-${i + 1}-${key}.png`;
        const absPath = resolveWithinDir(artifactsDir, relPath);
        await takeVerticalRegionScreenshot(page, absPath, region);
        out[i][key] = toPosixRel(artifactsDir, absPath);
        out[i][`${key}Region`] = { yStart: region.yStart, yEnd: region.yEnd };
      }
    } finally {
      await context.close().catch(() => {});
    }
  };

  await captureViewport(DESKTOP_VIEWPORT, 'desktop');
  await captureViewport(MOBILE_VIEWPORT, 'mobile');
  return out;
}

function detectBlockedStatus({ status, requestedPath, finalUrl, title, textSample, hasPasswordForm }) {
  if (status === 401 || status === 403) {
    return { blocked: true, note: `HTTP ${status} restricted page` };
  }
  const lowerText = `${title} ${textSample}`.toLowerCase();
  if (
    /verify you are human|captcha|recaptcha|hcaptcha|turnstile|access denied|checking your browser/i.test(lowerText)
  ) {
    return { blocked: true, note: 'Anti-bot or CAPTCHA gate encountered' };
  }
  try {
    const finalPath = normalizeRoutePath(finalUrl);
    if (
      finalPath !== requestedPath &&
      /\/(login|signin|sign-in|auth|sso|oauth)\b/i.test(finalPath)
    ) {
      return { blocked: true, note: `Redirected to authentication route (${finalPath})` };
    }
  } catch {
    // Ignore parse issue
  }
  if (hasPasswordForm && /sign in|log in|password required/i.test(lowerText) && textSample.length < 400) {
    return { blocked: true, note: 'Authentication wall detected' };
  }
  return { blocked: false, note: null };
}

async function extractPageTelemetry(page, origin) {
  return page.evaluate((baseOrigin) => {
    const cleanText = (str, max = 260) =>
      String(str || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);

    const buildSelector = (el) => {
      if (!el || el.nodeType !== 1) return 'body';
      if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) return `#${el.id}`;
      const testId = el.getAttribute('data-testid');
      if (testId && /^[\w-]+$/.test(testId)) return `[data-testid="${testId}"]`;
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== document.body && depth < 5) {
        const tag = cur.tagName.toLowerCase();
        if (cur.id && /^[a-zA-Z][\w-]*$/.test(cur.id)) {
          parts.unshift(`#${cur.id}`);
          break;
        }
        const parent = cur.parentElement;
        if (!parent) {
          parts.unshift(tag);
          break;
        }
        const sameTagSiblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTagSiblings.length === 1) {
          parts.unshift(tag);
        } else {
          const idx = sameTagSiblings.indexOf(cur) + 1;
          parts.unshift(`${tag}:nth-of-type(${idx})`);
        }
        cur = parent;
        depth += 1;
      }
      return parts.join(' > ') || 'body';
    };

    const getStyleSummary = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const cs = getComputedStyle(el);
      return {
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        lineHeight: cs.lineHeight,
        color: cs.color,
        backgroundColor: cs.backgroundColor,
      };
    };

    const loadedFonts = [];
    const failedFonts = [];
    if (document.fonts) {
      for (const f of document.fonts) {
        const family = String(f.family || '').replace(/^["']|["']$/g, '');
        if (!family) continue;
        if (f.status === 'loaded' && !loadedFonts.includes(family)) loadedFonts.push(family);
        if (f.status === 'error' && !failedFonts.includes(family)) failedFonts.push(family);
      }
    }

    const images = Array.from(document.images || []).map((img) => ({
      src: img.currentSrc || img.getAttribute('src') || '',
      alt: img.getAttribute('alt'),
      broken: !img.complete || img.naturalWidth === 0,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      renderWidth: Math.round(img.getBoundingClientRect().width),
      renderHeight: Math.round(img.getBoundingClientRect().height),
    }));

    const stylesheets = Array.from(document.querySelectorAll('link[rel~="stylesheet"]')).map(
      (l) => l.getAttribute('href') || ''
    );
    const scripts = Array.from(document.querySelectorAll('script[src]')).map((s) => s.getAttribute('src') || '');

    const links = [];
    const seenLinks = new Set();
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const rawHref = (a.getAttribute('href') || '').trim();
      if (!rawHref || rawHref.startsWith('#') || /^(mailto:|tel:|javascript:)/i.test(rawHref)) continue;
      try {
        const u = new URL(rawHref, window.location.href);
        if (u.origin !== baseOrigin) continue;
        const p = `${u.pathname}${u.search}`;
        if (!seenLinks.has(p)) {
          seenLinks.add(p);
          links.push(p);
        }
      } catch {
        // Ignore malformed href
      }
    }

    const ctas = Array.from(
      document.querySelectorAll('a, button, [role="button"], input[type="submit"]')
    )
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        const text = cleanText(el.innerText || el.getAttribute('aria-label') || el.getAttribute('value') || '', 80);
        return {
          tag: el.tagName.toLowerCase(),
          text,
          href: el.getAttribute('href') || '',
          selector: buildSelector(el),
          visible: rect.width > 0 && rect.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none',
          aboveFold: rect.top >= 0 && rect.top < window.innerHeight,
          backgroundColor: cs.backgroundColor,
          color: cs.color,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      })
      .filter((c) => c.visible && c.text)
      .slice(0, 20);

    const candidateEls = [];
    const addCandidate = (el) => {
      if (!el || el.nodeType !== 1 || candidateEls.includes(el)) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 24) return;
      candidateEls.push(el);
    };

    for (const sel of ['header', 'nav', '[role="banner"]', '[role="navigation"]']) {
      document.querySelectorAll(sel).forEach(addCandidate);
    }
    const main = document.querySelector('main') || document.body;
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'LINK', 'META', 'TEMPLATE']);
    const getChildBlocks = (container) =>
      Array.from(container?.children || []).filter((el) => !skipTags.has(el.tagName));
    let directBlocks = getChildBlocks(main);
    for (let depth = 0; depth < 3 && directBlocks.length === 1; depth += 1) {
      const nested = getChildBlocks(directBlocks[0]);
      if (nested.length === 0) break;
      directBlocks = nested;
    }
    directBlocks.forEach(addCandidate);
    for (const sel of ['footer', '[role="contentinfo"]']) {
      document.querySelectorAll(sel).forEach(addCandidate);
    }

    const maxCandidateSections = 120;
    const candidateSectionTruncated = candidateEls.length > maxCandidateSections;
    const sections = candidateEls.slice(0, maxCandidateSections).map((el, index) => {
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || '';
      const rect = el.getBoundingClientRect();
      const heading = el.querySelector('h1, h2, h3');
      const headingText = cleanText(heading?.textContent || '', 100);
      const navLinks = Array.from(el.querySelectorAll('a'))
        .map((a) => cleanText(a.textContent, 30).toLowerCase())
        .filter(Boolean)
        .slice(0, 10);

      let landmark = tag;
      if (tag === 'header' || role === 'banner') landmark = 'header';
      else if (tag === 'nav' || role === 'navigation') landmark = 'nav';
      else if (tag === 'footer' || role === 'contentinfo') landmark = 'footer';

      let sectionName = headingText;
      if (!sectionName) {
        if (landmark === 'header') sectionName = 'Site Header';
        else if (landmark === 'nav') sectionName = 'Navigation';
        else if (landmark === 'footer') sectionName = 'Site Footer';
        else if (index === 0 || el.querySelector('h1')) sectionName = 'Hero Section';
        else sectionName = el.getAttribute('aria-label') || el.id || `Section ${index + 1}`;
      }

      const classTokens = Array.from(el.classList || [])
        .filter((c) => !/^(active|open|show|visible|hidden|is-)/i.test(c))
        .slice(0, 4)
        .sort()
        .join('.');

      const signaturePayload = JSON.stringify({
        landmark,
        tag,
        id: el.id || '',
        classes: classTokens,
        navLinks: landmark === 'header' || landmark === 'nav' || landmark === 'footer' ? navLinks : navLinks.slice(0, 4),
        heading: landmark === 'header' || landmark === 'footer' ? '' : headingText.toLowerCase(),
      });

      const clone = el.cloneNode(true);
      clone.querySelectorAll('script, style').forEach((n) => n.remove());
      const htmlSnippet = (clone.outerHTML || '').replace(/\s+/g, ' ').slice(0, 1600);

      const sectionRecord = {
        selector: buildSelector(el),
        sectionName: cleanText(sectionName, 80),
        landmark,
        signaturePayload,
        headingText,
        textSnippet: cleanText(el.innerText || el.textContent || '', 300),
        htmlSnippet,
        interactiveCount: el.querySelectorAll('a, button, input, select, textarea').length,
        rect: {
          x: Math.round(rect.x + window.scrollX),
          y: Math.round(rect.y + window.scrollY),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
      if (candidateSectionTruncated && index === maxCandidateSections - 1) {
        sectionRecord.candidateCapNote = `Capped at ${maxCandidateSections} of ${candidateEls.length} candidate sections`;
      }
      return sectionRecord;
    });

    const forms = Array.from(document.querySelectorAll('form')).map((form) => {
      const inputs = Array.from(form.querySelectorAll('input:not([type="hidden"]), textarea, select'));
      const unlabeled = inputs.filter((inp) => {
        const id = inp.id;
        const hasForLabel = id ? Boolean(document.querySelector(`label[for="${CSS.escape(id)}"]`)) : false;
        const hasWrapLabel = Boolean(inp.closest('label'));
        const hasAria = Boolean(inp.getAttribute('aria-label') || inp.getAttribute('aria-labelledby'));
        return !hasForLabel && !hasWrapLabel && !hasAria;
      }).length;
      const hasSubmit = Boolean(form.querySelector('button[type="submit"], button:not([type]), input[type="submit"]'));
      return {
        selector: buildSelector(form),
        inputCount: inputs.length,
        unlabeledCount: unlabeled,
        hasSubmit,
      };
    });

    const headerEl = document.querySelector('header, [role="banner"]');
    const headerHeight = headerEl ? Math.round(headerEl.getBoundingClientRect().height) : 0;

    const motionNodes = Array.from(document.querySelectorAll('*'))
      .slice(0, 150)
      .filter((el) => {
        const cs = getComputedStyle(el);
        return (
          (cs.transitionDuration && cs.transitionDuration !== '0s') ||
          (cs.animationName && cs.animationName !== 'none')
        );
      }).length;

    const paletteSet = new Set();
    for (const el of [document.body, headerEl, ...Array.from(document.querySelectorAll('a, button, section, h1, h2')).slice(0, 20)]) {
      if (!el) continue;
      const cs = getComputedStyle(el);
      if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') paletteSet.add(cs.backgroundColor);
      if (cs.color) paletteSet.add(cs.color);
    }

    return {
      title: document.title || '',
      description: document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
      lang: document.documentElement?.getAttribute('lang') || '',
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      scrollWidth: document.documentElement?.scrollWidth || window.innerWidth,
      scrollHeight: document.documentElement?.scrollHeight || window.innerHeight,
      overflowX: (document.documentElement?.scrollWidth || 0) > window.innerWidth + 1,
      hasPasswordForm: Boolean(document.querySelector('input[type="password"]')),
      textSample: cleanText(document.body?.innerText || '', 600),
      loadedFonts,
      failedFonts,
      typography: {
        body: getStyleSummary('body'),
        h1: getStyleSummary('h1'),
        h2: getStyleSummary('h2'),
        nav: getStyleSummary('nav, header a'),
        button: getStyleSummary('button, .btn, a[role="button"]'),
      },
      palette: Array.from(paletteSet).slice(0, 12),
      headerHeight,
      motionNodeCount: motionNodes,
      ctas,
      images,
      stylesheets,
      scripts,
      forms,
      sections,
      links,
    };
  }, origin);
}

export async function captureSingleRoute(browser, { baseUrl, routePath, artifactsDir, relDir, recordVideo = false }) {
  const origin = new URL(baseUrl).origin;
  const normPath = normalizeRoutePath(routePath);
  const fullUrl = new URL(normPath, origin).toString();
  const slug = routeToSlug(normPath);

  const desktopRel = `${relDir}/${slug}-desktop.png`;
  const mobileRel = `${relDir}/${slug}-mobile.png`;
  const desktopAbs = resolveWithinDir(artifactsDir, desktopRel);
  const mobileAbs = resolveWithinDir(artifactsDir, mobileRel);

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  const desktopCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
  const mobileCtx = await browser.newContext({
    viewport: MOBILE_VIEWPORT,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });

  try {
    const dPage = await desktopCtx.newPage();
    dPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(redactSecrets(msg.text().slice(0, 240)));
    });
    dPage.on('pageerror', (err) => {
      pageErrors.push(redactSecrets(String(err?.message || err).slice(0, 240)));
    });
    dPage.on('response', (res) => {
      if (res.status() >= 400) {
        failedRequests.push({
          url: redactSecrets(res.url()),
          status: res.status(),
          resourceType: res.request().resourceType(),
        });
      }
    });
    dPage.on('requestfailed', (req) => {
      const reason = req.failure()?.errorText || 'failed';
      if (!/ERR_ABORTED/i.test(reason)) {
        failedRequests.push({
          url: redactSecrets(req.url()),
          status: 0,
          resourceType: req.resourceType(),
          reason,
        });
      }
    });

    let response;
    try {
      response = await dPage.goto(fullUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    } catch (err) {
      return {
        path: normPath,
        url: fullUrl,
        status: 'error',
        httpStatus: 0,
        note: `Navigation failed: ${redactSecrets(err.message)}`,
        before: null,
        desktop: null,
        mobile: null,
        consoleErrors,
        pageErrors,
        failedRequests,
        links: [],
        sections: [],
      };
    }

    await settlePage(dPage);
    const httpStatus = response ? response.status() : 0;
    const finalUrl = dPage.url();
    const desktopTelemetry = await extractPageTelemetry(dPage, origin);

    const blockedInfo = detectBlockedStatus({
      status: httpStatus,
      requestedPath: normPath,
      finalUrl,
      title: desktopTelemetry.title,
      textSample: desktopTelemetry.textSample,
      hasPasswordForm: desktopTelemetry.hasPasswordForm,
    });

    if (blockedInfo.blocked) {
      return {
        path: normPath,
        url: fullUrl,
        finalUrl,
        status: 'blocked',
        httpStatus,
        note: blockedInfo.note,
        before: null,
        desktop: desktopTelemetry,
        mobile: null,
        consoleErrors,
        pageErrors,
        failedRequests,
        links: [],
        sections: [],
      };
    }

    if (httpStatus >= 400) {
      return {
        path: normPath,
        url: fullUrl,
        finalUrl,
        status: 'error',
        httpStatus,
        note: `HTTP ${httpStatus}`,
        before: null,
        desktop: desktopTelemetry,
        mobile: null,
        consoleErrors,
        pageErrors,
        failedRequests,
        links: [],
        sections: [],
      };
    }

    await takeBoundedScreenshot(dPage, desktopAbs);

    const measureMotion = async () =>
      dPage
        .evaluate(() => {
          const parseMs = (val) => {
            const first = String(val || '0s').split(',')[0].trim();
            const num = parseFloat(first) || 0;
            return first.endsWith('ms') ? num : num * 1000;
          };
          const buildSel = (el) => {
            if (!el || el.nodeType !== 1) return 'body';
            if (el.id && /^[a-zA-Z][\w-]*$/.test(el.id)) return `#${el.id}`;
            const cls = Array.from(el.classList || []).slice(0, 2).join('.');
            return cls ? `${el.tagName.toLowerCase()}.${cls}` : el.tagName.toLowerCase();
          };
          const regionOf = (el) => {
            const r = el.closest('header, nav, main, section, article, footer, [id]');
            return r ? buildSel(r) : 'document';
          };
          let activeCount = 0;
          let infiniteCount = 0;
          const samples = [];
          for (const el of Array.from(document.querySelectorAll('body *')).slice(0, 300)) {
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const cs = getComputedStyle(el);
            if (!cs.animationName || cs.animationName === 'none') continue;
            const durationMs = Math.round(parseMs(cs.animationDuration));
            if (durationMs <= 0) continue;
            const infinite = /infinite/i.test(cs.animationIterationCount || '');
            activeCount += 1;
            if (infinite) infiniteCount += 1;
            if (samples.length < 8) {
              samples.push({
                selector: buildSel(el),
                region: regionOf(el),
                animationName: cs.animationName,
                durationMs,
                iterationCount: cs.animationIterationCount || '1',
                infinite,
              });
            }
          }
          return { activeCount, infiniteCount, samples };
        })
        .catch(() => ({ activeCount: 0, infiniteCount: 0, samples: [] }));

    const standardMotion = await measureMotion();
    await dPage.emulateMedia({ reducedMotion: 'reduce' }).catch(() => {});
    await dPage.waitForTimeout(80).catch(() => {});
    const reducedMotion = await measureMotion();
    await dPage.emulateMedia({ reducedMotion: 'no-preference' }).catch(() => {});
    const persistentSamples = reducedMotion.samples.filter((s) => s.infinite || s.durationMs > 50);
    desktopTelemetry.motionEvidence = {
      standard: standardMotion,
      reduced: {
        ...reducedMotion,
        persistentCount: persistentSamples.length,
        persistentSamples,
        unresolvedReducedMotionDefect: persistentSamples.length > 0,
      },
    };

    const mPage = await mobileCtx.newPage();
    await mPage.goto(fullUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await settlePage(mPage);
    const mobileTelemetry = await extractPageTelemetry(mPage, origin);
    await takeBoundedScreenshot(mPage, mobileAbs);

    const sections = desktopTelemetry.sections.map((sec) => ({
      ...sec,
      signature: shortHash(sec.signaturePayload, 12),
    }));

    let videoRel = null;
    if (recordVideo) {
      const vRel = `${relDir}/${slug}-motion.webm`;
      const captured = await recordPageMotionVideo(browser, {
        url: fullUrl,
        artifactsDir,
        destRel: vRel,
        focusSelectors: desktopTelemetry.ctas.slice(0, 2).map((c) => c.selector),
      });
      if (captured) videoRel = vRel;
    }

    return {
      path: normPath,
      url: fullUrl,
      finalUrl,
      status: 'ok',
      httpStatus,
      note: null,
      before: {
        desktop: toPosixRel(artifactsDir, desktopAbs),
        mobile: toPosixRel(artifactsDir, mobileAbs),
        ...(videoRel ? { video: videoRel } : {}),
      },
      desktop: desktopTelemetry,
      mobile: mobileTelemetry,
      consoleErrors,
      pageErrors,
      failedRequests,
      links: desktopTelemetry.links,
      sections,
    };
  } finally {
    await desktopCtx.close().catch(() => {});
    await mobileCtx.close().catch(() => {});
  }
}

export async function recordPageMotionVideo(
  browser,
  { url, artifactsDir, destRel, applyVariant = null, focusSelectors = [], targetSelector = null }
) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rs-vid-'));
  const destAbs = resolveWithinDir(artifactsDir, destRel);
  let videoHandle = null;

  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    recordVideo: { dir: tempDir, size: { width: 1280, height: 720 } },
  });

  try {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    await settlePage(page);

    if (typeof applyVariant === 'function') {
      await applyVariant(page);
      await page.waitForTimeout(350);
    }

    if (targetSelector) {
      await page
        .evaluate((sel) => {
          const el = document.querySelector(sel);
          if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, targetSelector)
        .catch(() => {});
      await page.waitForTimeout(400);
    }

    for (const sel of focusSelectors.slice(0, 2)) {
      if (!sel) continue;
      const loc = page.locator(sel).first();
      if ((await loc.count().catch(() => 0)) > 0) {
        await loc.hover({ timeout: 1200 }).catch(() => {});
        await page.waitForTimeout(300);
      }
    }

    await page
      .evaluate(() => {
        window.scrollBy({ top: 320, behavior: 'smooth' });
      })
      .catch(() => {});
    await page.waitForTimeout(450);

    await page
      .evaluate(() => {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      })
      .catch(() => {});
    await page.waitForTimeout(350);

    videoHandle = page.video();
  } catch {
    videoHandle = null;
  } finally {
    await ctx.close().catch(() => {});
  }

  try {
    if (videoHandle) {
      const tmpVideoPath = await videoHandle.path();
      if (tmpVideoPath && (await fileExists(tmpVideoPath))) {
        await fs.mkdir(path.dirname(destAbs), { recursive: true });
        await fs.copyFile(tmpVideoPath, destAbs);
        return true;
      }
    }
    return false;
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function computeImageDiffRatio(browser, imgPathA, imgPathB) {
  if (!(await fileExists(imgPathA)) || !(await fileExists(imgPathB))) {
    return null;
  }
  const [bufA, bufB] = await Promise.all([fs.readFile(imgPathA), fs.readFile(imgPathB)]);
  if (bufA.equals(bufB)) {
    return { diffRatio: 0, exactMatch: true };
  }

  const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
  try {
    const page = await ctx.newPage();
    await page.setContent('<!doctype html><html><body></body></html>');
    const dataUrlA = `data:image/png;base64,${bufA.toString('base64')}`;
    const dataUrlB = `data:image/png;base64,${bufB.toString('base64')}`;

    return await page.evaluate(
      async ({ a, b }) => {
        const load = (src) =>
          new Promise((res, rej) => {
            const img = new Image();
            img.onload = () => res(img);
            img.onerror = rej;
            img.src = src;
          });
        const [imgA, imgB] = await Promise.all([load(a), load(b)]);
        const maxW = Math.min(Math.max(imgA.width, imgB.width), 720);
        const scaleA = maxW / Math.max(imgA.width, 1);
        const scaleB = maxW / Math.max(imgB.width, 1);
        const hA = Math.max(1, Math.round(imgA.height * scaleA));
        const hB = Math.max(1, Math.round(imgB.height * scaleB));
        const compH = Math.min(Math.max(hA, hB), 2400);

        const draw = (img, h) => {
          const c = document.createElement('canvas');
          c.width = maxW;
          c.height = compH;
          const ctx2d = c.getContext('2d');
          ctx2d.fillStyle = '#ffffff';
          ctx2d.fillRect(0, 0, maxW, compH);
          ctx2d.drawImage(img, 0, 0, maxW, h);
          return ctx2d.getImageData(0, 0, maxW, compH).data;
        };

        const dA = draw(imgA, hA);
        const dB = draw(imgB, hB);
        let diffPixels = 0;
        const total = maxW * compH;
        for (let i = 0; i < dA.length; i += 4) {
          const delta =
            Math.abs(dA[i] - dB[i]) +
            Math.abs(dA[i + 1] - dB[i + 1]) +
            Math.abs(dA[i + 2] - dB[i + 2]);
          if (delta > 36) diffPixels += 1;
        }
        return {
          diffRatio: Number((diffPixels / Math.max(total, 1)).toFixed(4)),
          exactMatch: false,
          widthA: imgA.width,
          heightA: imgA.height,
          widthB: imgB.width,
          heightB: imgB.height,
          heightDeltaRatio: Number((Math.abs(imgA.height - imgB.height) / Math.max(imgA.height, 1)).toFixed(4)),
        };
      },
      { a: dataUrlA, b: dataUrlB }
    );
  } catch {
    return { diffRatio: null, exactMatch: false };
  } finally {
    await ctx.close().catch(() => {});
  }
}

function detectSharedComponents(capturedRoutes) {
  const bySignature = new Map();

  for (const route of capturedRoutes) {
    if (route.status !== 'ok') continue;
    for (const sec of route.sections || []) {
      const isGlobalLandmark = sec.landmark === 'header' || sec.landmark === 'nav' || sec.landmark === 'footer';
      if (!bySignature.has(sec.signature)) {
        bySignature.set(sec.signature, {
          signature: sec.signature,
          landmark: sec.landmark,
          sectionName: sec.sectionName,
          isGlobalLandmark,
          routes: [],
          selectorsByRoute: {},
        });
      }
      const entry = bySignature.get(sec.signature);
      if (!entry.routes.includes(route.path)) {
        entry.routes.push(route.path);
        entry.selectorsByRoute[route.path] = sec.selector;
      }
    }
  }

  const sharedComponents = {};
  for (const entry of bySignature.values()) {
    if (entry.routes.length >= 2) {
      const key = `shared-${entry.landmark}-${entry.signature.slice(0, 8)}`;
      sharedComponents[key] = {
        componentKey: key,
        sectionName: entry.sectionName,
        landmark: entry.landmark,
        signature: entry.signature,
        routes: entry.routes,
        selectorsByRoute: entry.selectorsByRoute,
      };
    }
  }
  return sharedComponents;
}

function assetBaseName(urlOrPath) {
  try {
    const u = new URL(urlOrPath, 'http://localhost');
    return u.pathname.toLowerCase();
  } catch {
    return String(urlOrPath || '').toLowerCase();
  }
}

async function compareLiveVsLocal(browser, { liveUrl, localCaptures, allRoutes = [], artifactsDir }) {
  if (!liveUrl) {
    return { compared: false, note: 'No liveUrl provided; skipped live-vs-local parity check.' };
  }
  const parsedLive = assertHttpUrl(liveUrl, 'liveUrl');
  const liveBasePath =
    parsedLive.pathname && parsedLive.pathname !== '/'
      ? parsedLive.pathname.replace(/\/+$/, '')
      : '';
  const liveBaseUrl = `${parsedLive.origin}${liveBasePath}`;
  const resolveLiveRoutePath = (localPath) => {
    const normLocal = normalizeRoutePath(localPath);
    if (!liveBasePath) return normLocal === '/' && parsedLive.search ? `/${parsedLive.search}` : normLocal;
    if (normLocal === '/') return `${liveBasePath}${parsedLive.search || ''}`;
    if (normLocal === liveBasePath || normLocal.startsWith(`${liveBasePath}/`)) return normLocal;
    return `${liveBasePath}${normLocal}`;
  };

  const allOkLocal = localCaptures.filter((r) => r.status === 'ok');
  const okLocal = allOkLocal.slice(0, 3);
  if (okLocal.length === 0) {
    return { compared: false, note: 'No healthy local routes available for live parity comparison.' };
  }

  const comparedSet = new Set(okLocal.map((r) => normalizeRoutePath(r.path)));
  const untestedRoutes = Array.from(
    new Set(
      [
        ...allOkLocal.map((r) => normalizeRoutePath(r.path)),
        ...allRoutes.filter((r) => r.status !== 'blocked').map((r) => normalizeRoutePath(r.path)),
      ].filter((p) => !comparedSet.has(p))
    )
  );

  const routeDiffs = [];
  const missingAssetsOnLocal = [];
  const missingFontsOnLocal = new Set();

  for (const localRoute of okLocal) {
    const liveRoutePath = resolveLiveRoutePath(localRoute.path);
    const liveCapture = await captureSingleRoute(browser, {
      baseUrl: parsedLive.origin,
      routePath: liveRoutePath,
      artifactsDir,
      relDir: 'live',
      recordVideo: false,
    });

    if (liveCapture.status !== 'ok') {
      routeDiffs.push({
        path: localRoute.path,
        liveStatus: liveCapture.status,
        note: liveCapture.note || 'Live route could not be captured',
      });
      continue;
    }

    const localImgPaths = new Set(
      (localRoute.desktop?.images || []).filter((i) => !i.broken).map((i) => assetBaseName(i.src))
    );
    const localCssPaths = new Set((localRoute.desktop?.stylesheets || []).map(assetBaseName));

    for (const img of liveCapture.desktop?.images || []) {
      if (img.broken) continue;
      const base = assetBaseName(img.src);
      if (base && !localImgPaths.has(base)) {
        missingAssetsOnLocal.push({ route: localRoute.path, type: 'image', asset: base });
      }
    }
    for (const css of liveCapture.desktop?.stylesheets || []) {
      const base = assetBaseName(css);
      if (base && !localCssPaths.has(base)) {
        missingAssetsOnLocal.push({ route: localRoute.path, type: 'stylesheet', asset: base });
      }
    }
    for (const broken of localRoute.desktop?.images || []) {
      if (broken.broken) {
        missingAssetsOnLocal.push({ route: localRoute.path, type: 'broken-local-image', asset: broken.src });
      }
    }

    const localFonts = new Set((localRoute.desktop?.loadedFonts || []).map((f) => f.toLowerCase()));
    for (const font of liveCapture.desktop?.loadedFonts || []) {
      if (!localFonts.has(font.toLowerCase())) {
        missingFontsOnLocal.add(font);
      }
    }

    const desktopDiff = await computeImageDiffRatio(
      browser,
      resolveWithinDir(artifactsDir, liveCapture.before.desktop),
      resolveWithinDir(artifactsDir, localRoute.before.desktop)
    );
    const mobileDiff = await computeImageDiffRatio(
      browser,
      resolveWithinDir(artifactsDir, liveCapture.before.mobile),
      resolveWithinDir(artifactsDir, localRoute.before.mobile)
    );

    routeDiffs.push({
      path: localRoute.path,
      liveStatus: 'ok',
      liveDesktop: liveCapture.before.desktop,
      liveMobile: liveCapture.before.mobile,
      desktopPixelDiffRatio: desktopDiff?.diffRatio ?? null,
      mobilePixelDiffRatio: mobileDiff?.diffRatio ?? null,
      heightDeltaRatio: desktopDiff?.heightDeltaRatio ?? null,
      headerHeightDelta: Math.abs((liveCapture.desktop?.headerHeight || 0) - (localRoute.desktop?.headerHeight || 0)),
      sectionCountDelta: Math.abs((liveCapture.sections?.length || 0) - (localRoute.sections?.length || 0)),
      bodyFontMatch:
        (liveCapture.desktop?.typography?.body?.fontFamily || '') ===
        (localRoute.desktop?.typography?.body?.fontFamily || ''),
      h1FontMatch:
        (liveCapture.desktop?.typography?.h1?.fontFamily || '') ===
        (localRoute.desktop?.typography?.h1?.fontFamily || ''),
      localFailedRequests: localRoute.failedRequests.length,
    });
  }

  const comparedRoutes = okLocal.map((r) => r.path);
  const coverageNote =
    untestedRoutes.length > 0
      ? `Live parity compared ${comparedRoutes.length} route(s) against ${liveBaseUrl} (${comparedRoutes.join(', ')}); ${untestedRoutes.length} route(s) were not compared against live (${untestedRoutes.slice(0, 8).join(', ')}${untestedRoutes.length > 8 ? ', ...' : ''}).`
      : `Live parity compared all ${comparedRoutes.length} captured route(s) against ${liveBaseUrl} (${comparedRoutes.join(', ')}).`;

  return {
    compared: true,
    liveOrigin: parsedLive.origin,
    liveBasePath: liveBasePath || '/',
    liveBaseUrl,
    comparedRoutes,
    untestedRoutes,
    coverageNote,
    missingAssetsOnLocal: missingAssetsOnLocal.slice(0, 30),
    missingFontsOnLocal: Array.from(missingFontsOnLocal),
    routeDiffs,
  };
}

export async function discoverAndCaptureSite({
  localUrl,
  liveUrl = null,
  artifactsDir,
  maxRoutes = Number(process.env.REVIEW_STUDIO_MAX_ROUTES || 12),
  maxDiscoveredRoutes = Math.max(
    Number(process.env.REVIEW_STUDIO_MAX_DISCOVERED_ROUTES || 50),
    Number(process.env.REVIEW_STUDIO_MAX_ROUTES || 12)
  ),
  maxDepth = 3,
}) {
  const parsedLocal = assertLoopbackUrl(localUrl, 'localUrl');
  const origin = parsedLocal.origin;
  const startPath = normalizeRoutePath(`${parsedLocal.pathname}${parsedLocal.search}`);
  const discoveryCap = Math.max(maxRoutes, maxDiscoveredRoutes);

  return withBrowser(async (browser) => {
    const queue = [{ path: startPath, depth: 0 }];
    const visited = new Set([startPath]);
    const captures = [];
    const discoveredUnvisited = [];
    let droppedByCapCount = 0;
    const recordUnvisited = (routePath) => {
      if (captures.length + discoveredUnvisited.length < discoveryCap) {
        discoveredUnvisited.push(routePath);
      } else {
        droppedByCapCount += 1;
      }
    };

    // Seed with same-origin sitemap.xml if present
    try {
      const ctx = await browser.newContext();
      const res = await ctx.request.get(new URL('/sitemap.xml', origin).toString(), { timeout: 3000 });
      if (res.ok()) {
        const xml = await res.text();
        const locs = Array.from(xml.matchAll(/<loc>\s*([^<]+)\s*<\/loc>/gi)).map((m) => m[1].trim());
        for (const loc of locs.slice(0, maxRoutes * 2)) {
          try {
            const u = new URL(loc, origin);
            if (u.origin !== origin) continue;
            const p = normalizeRoutePath(`${u.pathname}${u.search}`);
            if (!SKIPPED_EXTENSIONS.test(p) && !visited.has(p)) {
              visited.add(p);
              queue.push({ path: p, depth: 1 });
            }
          } catch {
            // Ignore malformed loc
          }
        }
      }
      await ctx.close().catch(() => {});
    } catch {
      // Sitemap is optional
    }

    while (queue.length > 0) {
      const item = queue.shift();
      if (captures.length >= maxRoutes) {
        recordUnvisited(item.path);
        continue;
      }

      const capture = await captureSingleRoute(browser, {
        baseUrl: origin,
        routePath: item.path,
        artifactsDir,
        relDir: 'routes',
        recordVideo: captures.length === 0,
      });
      captures.push(capture);

      if (capture.status === 'ok' && item.depth < maxDepth) {
        for (const rawLink of capture.links || []) {
          const norm = normalizeRoutePath(rawLink);
          if (SKIPPED_EXTENSIONS.test(norm) || visited.has(norm)) continue;
          visited.add(norm);
          if (captures.length + queue.length >= maxRoutes) {
            recordUnvisited(norm);
          } else {
            queue.push({ path: norm, depth: item.depth + 1 });
          }
        }
      }
    }

    const routes = captures.map((c) => ({
      path: c.path,
      status: c.status,
      ...(c.note ? { note: c.note } : {}),
    }));

    for (const unvisitedPath of discoveredUnvisited) {
      routes.push({
        path: unvisitedPath,
        status: 'discovered',
        note: `Unvisited in initial baseline batch (maxRoutes ${maxRoutes}); eligible for incremental audit`,
      });
    }

    const sharedComponents = detectSharedComponents(captures);
    const routeScreens = {};
    for (const c of captures) {
      if (c.before) {
        routeScreens[c.path] = c.before;
      }
    }

    const sameLive =
      Boolean(liveUrl) &&
      new URL(liveUrl).origin === origin &&
      normalizeRoutePath(`${new URL(liveUrl).pathname}${new URL(liveUrl).search}`) === startPath;
    const parity = await compareLiveVsLocal(browser, {
      liveUrl: sameLive ? null : liveUrl,
      localCaptures: captures,
      allRoutes: routes,
      artifactsDir,
    });

    const homeCapture = captures.find((c) => c.path === startPath && c.status === 'ok') || captures.find((c) => c.status === 'ok') || null;
    const brand = homeCapture
      ? {
          title: homeCapture.desktop?.title || '',
          palette: homeCapture.desktop?.palette || [],
          typography: homeCapture.desktop?.typography || {},
          loadedFonts: homeCapture.desktop?.loadedFonts || [],
          ctas: (homeCapture.desktop?.ctas || []).slice(0, 6),
          headerHeight: homeCapture.desktop?.headerHeight || 0,
          motionNodeCount: homeCapture.desktop?.motionNodeCount || 0,
        }
      : {};

    return {
      routes,
      captures,
      sharedComponents,
      routeScreens,
      brand,
      parity,
      crawlCoverage: {
        crawledCount: captures.length,
        okCount: captures.filter((c) => c.status === 'ok').length,
        blockedCount: captures.filter((c) => c.status === 'blocked').length,
        errorCount: captures.filter((c) => c.status === 'error').length,
        discoveredUnvisitedCount: discoveredUnvisited.length,
        omittedByLimitCount: discoveredUnvisited.length + droppedByCapCount,
        droppedByCapCount,
        maxRoutes,
        maxDiscoveredRoutes: discoveryCap,
      },
    };
  });
}

async function injectVariantOnPage(page, variant, fallbackSelectors = []) {
  if (variant.css && variant.css.trim()) {
    await page.addStyleTag({ content: variant.css });
  }

  return page.evaluate(
    ({ targetSelector, fallbacks, replaceMode, html, js }) => {
      const errors = [];
      const explicitSelector = typeof targetSelector === 'string' ? targetSelector.trim() : '';
      const candidates = explicitSelector
        ? [explicitSelector]
        : (fallbacks || []).filter(Boolean);
      let target = null;
      let matchedSelector = null;

      for (const sel of candidates) {
        try {
          const found = document.querySelector(sel);
          if (found) {
            target = found;
            matchedSelector = sel;
            break;
          }
        } catch {
          // Invalid selector syntax; try next fallback
        }
      }

      if (!target) {
        return {
          applied: false,
          matchedSelector: null,
          errors: [
            explicitSelector
              ? `Explicit targetSelector "${explicitSelector}" not found in DOM`
              : 'No matching targetSelector found in DOM',
          ],
        };
      }

      try {
        if (replaceMode === 'outerHTML' && html && html.trim()) {
          const tpl = document.createElement('template');
          tpl.innerHTML = html.trim();
          const replacement = tpl.content.firstElementChild;
          if (replacement) {
            target.replaceWith(replacement);
            target = replacement;
          } else {
            target.outerHTML = html;
          }
        } else if (replaceMode === 'innerHTML' && html && html.trim()) {
          target.innerHTML = html;
        }
      } catch (err) {
        errors.push(`HTML apply error: ${err?.message || err}`);
      }

      if (js && js.trim()) {
        try {
          const fn = new Function('root', 'document', 'window', js);
          fn(target, document, window);
        } catch (err) {
          errors.push(`Variant JS error: ${err?.message || err}`);
        }
      }

      return { applied: true, matchedSelector, errors };
    },
    {
      targetSelector: variant.targetSelector,
      fallbacks: fallbackSelectors,
      replaceMode: variant.replaceMode || 'styleOnly',
      html: variant.html || '',
      js: variant.js || '',
    }
  );
}

export async function renderVariantPreviews({ localUrl, routePath, variants, fallbackSelectors = [], artifactsDir, relPrefix }) {
  const origin = assertLoopbackUrl(localUrl, 'localUrl').origin;
  const fullUrl = new URL(normalizeRoutePath(routePath), origin).toString();

  return withBrowser(async (browser) => {
    const rendered = [];

    for (const variant of variants) {
      const desktopRel = `${relPrefix}/${variant.id}-desktop.png`;
      const mobileRel = `${relPrefix}/${variant.id}-mobile.png`;
      const videoRel = `${relPrefix}/${variant.id}-motion.webm`;
      const desktopAbs = resolveWithinDir(artifactsDir, desktopRel);
      const mobileAbs = resolveWithinDir(artifactsDir, mobileRel);

      const dCtx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
      const mCtx = await browser.newContext({
        viewport: MOBILE_VIEWPORT,
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      });

      const pageErrors = [];
      let applyResult = { applied: false, matchedSelector: null, errors: [] };
      let mobileApplyResult = { applied: false, matchedSelector: null, errors: [] };

      try {
        const dPage = await dCtx.newPage();
        dPage.on('pageerror', (err) => pageErrors.push(redactSecrets(String(err?.message || err))));
        await dPage.goto(fullUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
        await settlePage(dPage);
        applyResult = await injectVariantOnPage(dPage, variant, fallbackSelectors);
        if (applyResult.applied) {
          await dPage.waitForTimeout(350);
          await takeBoundedScreenshot(dPage, desktopAbs);

          const mPage = await mCtx.newPage();
          mPage.on('pageerror', (err) => pageErrors.push(redactSecrets(String(err?.message || err))));
          await mPage.goto(fullUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await settlePage(mPage);
          mobileApplyResult = await injectVariantOnPage(mPage, variant, fallbackSelectors);
          if (mobileApplyResult.applied) {
            await mPage.waitForTimeout(350);
            await takeBoundedScreenshot(mPage, mobileAbs);
          }
        }
      } finally {
        await dCtx.close().catch(() => {});
        await mCtx.close().catch(() => {});
      }

      const appliedBoth = Boolean(applyResult.applied && mobileApplyResult.applied);
      const combinedErrors = [...applyResult.errors, ...mobileApplyResult.errors, ...pageErrors];
      let hasVideo = false;
      if (appliedBoth && combinedErrors.length === 0) {
        hasVideo = await recordPageMotionVideo(browser, {
          url: fullUrl,
          artifactsDir,
          destRel: videoRel,
          targetSelector: applyResult.matchedSelector || variant.targetSelector,
          focusSelectors: variant.motionFocusSelectors || [],
          applyVariant: async (page) => {
            await injectVariantOnPage(page, variant, fallbackSelectors);
          },
        });
      }

      rendered.push({
        variant,
        desktop: appliedBoth ? toPosixRel(artifactsDir, desktopAbs) : null,
        mobile: appliedBoth ? toPosixRel(artifactsDir, mobileAbs) : null,
        ...(hasVideo ? { video: videoRel } : {}),
        applied: appliedBoth,
        matchedSelector: applyResult.matchedSelector,
        errors: combinedErrors,
      });
    }

    return rendered;
  });
}

export async function verifyImplementedFinding({
  localUrl,
  finding,
  option,
  artifactsDir,
  rev = 0,
  selectorsByRoute = {},
  baselineCaptures = [],
}) {
  const origin = assertLoopbackUrl(localUrl, 'localUrl').origin;
  const routesToCheck = (Array.isArray(finding.routes) && finding.routes.length > 0 ? finding.routes : ['/']).slice(0, 5);
  const relDir = `qa/${finding.id}/rev-${rev}`;
  const baselineByRoute = new Map(
    (Array.isArray(baselineCaptures) ? baselineCaptures : [])
      .filter((c) => c && c.path)
      .map((c) => [normalizeRoutePath(c.path), c])
  );

  return withBrowser(async (browser) => {
    const routeReports = [];
    const hardFailures = [];
    const preexistingIssues = [];
    const warnings = [];

    for (let i = 0; i < routesToCheck.length; i += 1) {
      const routePath = normalizeRoutePath(routesToCheck[i]);
      const baseCap = baselineByRoute.get(routePath) || null;
      const basePageErrors = new Set(baseCap?.pageErrors || []);
      const baseBrokenImages = new Set(
        (baseCap?.desktop?.images || []).filter((img) => img.broken).map((img) => img.src)
      );
      const baseDesktopOverflowX = Boolean(baseCap?.desktop?.overflowX);
      const baseMobileOverflowX = Boolean(baseCap?.mobile?.overflowX);

      const capture = await captureSingleRoute(browser, {
        baseUrl: origin,
        routePath,
        artifactsDir,
        relDir,
        recordVideo: false,
      });

      const targetSel = selectorsByRoute[routePath] || finding.targetSelector || null;
      const brokenImages = (capture.desktop?.images || []).filter((img) => img.broken).map((img) => img.src);
      const newPageErrors = capture.pageErrors.filter((err) => !basePageErrors.has(err));
      const preexistingPageErrors = capture.pageErrors.filter((err) => basePageErrors.has(err));
      const newBrokenImages = brokenImages.filter((src) => !baseBrokenImages.has(src));
      const preexistingBrokenImages = brokenImages.filter((src) => baseBrokenImages.has(src));
      const desktopOverflowX = Boolean(capture.desktop?.overflowX);
      const mobileOverflowX = Boolean(capture.mobile?.overflowX);

      const routeSummary = {
        path: routePath,
        status: capture.status,
        httpStatus: capture.httpStatus,
        desktop: capture.before?.desktop || null,
        mobile: capture.before?.mobile || null,
        consoleErrors: capture.consoleErrors,
        pageErrors: capture.pageErrors,
        newPageErrors,
        brokenImages,
        newBrokenImages,
        desktopOverflowX,
        mobileOverflowX,
        baselineMatched: Boolean(baseCap),
        baselineHadDesktopOverflowX: baseDesktopOverflowX,
        baselineHadMobileOverflowX: baseMobileOverflowX,
        targetPresent: true,
      };

      if (capture.status !== 'ok') {
        hardFailures.push(`Route ${routePath} failed to load cleanly (${capture.status}: ${capture.note || capture.httpStatus}).`);
      }
      if (newPageErrors.length > 0) {
        hardFailures.push(`New uncaught page error on ${routePath}: ${newPageErrors[0]}`);
      } else if (preexistingPageErrors.length > 0) {
        preexistingIssues.push(`Preexisting page error on ${routePath}: ${preexistingPageErrors[0]}`);
      }
      if (newBrokenImages.length > 0) {
        hardFailures.push(`New broken image(s) on ${routePath}: ${newBrokenImages.slice(0, 3).join(', ')}`);
      } else if (preexistingBrokenImages.length > 0) {
        preexistingIssues.push(`Preexisting broken image(s) on ${routePath}: ${preexistingBrokenImages.slice(0, 3).join(', ')}`);
      }
      if (desktopOverflowX && !baseDesktopOverflowX) {
        hardFailures.push(`New desktop horizontal overflow regression detected at ${routePath}.`);
      } else if (desktopOverflowX && baseDesktopOverflowX) {
        preexistingIssues.push(`Preexisting desktop horizontal overflow at ${routePath} (baseline).`);
      }
      if (mobileOverflowX && !baseMobileOverflowX) {
        hardFailures.push(`New mobile horizontal overflow regression detected at ${routePath}.`);
      } else if (mobileOverflowX && baseMobileOverflowX) {
        preexistingIssues.push(`Preexisting mobile horizontal overflow at ${routePath} (baseline).`);
      }

      if (capture.status === 'ok') {
        const ctx = await browser.newContext({ viewport: DESKTOP_VIEWPORT });
        try {
          const page = await ctx.newPage();
          await page.goto(new URL(routePath, origin).toString(), { waitUntil: 'domcontentloaded', timeout: 20_000 });
          await settlePage(page);

          if (targetSel) {
            const targetVisible = await page
              .evaluate((sel) => {
                try {
                  const el = document.querySelector(sel);
                  if (!el) return false;
                  const rect = el.getBoundingClientRect();
                  const cs = getComputedStyle(el);
                  return rect.width > 0 && rect.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
                } catch {
                  return false;
                }
              }, targetSel)
              .catch(() => false);
            routeSummary.targetPresent = targetVisible;
            if (!targetVisible) {
              warnings.push(`Target selector "${targetSel}" was not found/visible on ${routePath} (may have been refactored).`);
            }
          }

          // Primary route interactive checks: keyboard, reduced-motion, forms & CTAs
          if (i === 0) {
            const focusedSteps = [];
            for (let step = 0; step < 6; step += 1) {
              await page.keyboard.press('Tab');
              const activeInfo = await page.evaluate(() => {
                const el = document.activeElement;
                if (!el || el === document.body) return null;
                const cs = getComputedStyle(el);
                const hasFocusVisual =
                  (cs.outlineStyle && cs.outlineStyle !== 'none' && cs.outlineWidth !== '0px') ||
                  (cs.boxShadow && cs.boxShadow !== 'none');
                return {
                  tag: el.tagName.toLowerCase(),
                  text: (el.innerText || el.getAttribute('aria-label') || '').trim().slice(0, 40),
                  hasFocusVisual,
                };
              });
              if (activeInfo) focusedSteps.push(activeInfo);
            }

            const interactiveCtaCheck = await page.evaluate(() => {
              const interactive = Array.from(
                document.querySelectorAll('a[href], button:not([disabled]), [role="button"], input[type="submit"]')
              ).filter((el) => {
                const r = el.getBoundingClientRect();
                return r.width > 0 && r.height > 0;
              });
              const unnamed = interactive.filter((el) => {
                const name = (
                  el.innerText ||
                  el.getAttribute('aria-label') ||
                  el.getAttribute('title') ||
                  el.getAttribute('value') ||
                  ''
                ).trim();
                return !name;
              }).length;

              const forms = Array.from(document.querySelectorAll('form')).map((form) => {
                const controls = Array.from(form.querySelectorAll('input:not([type="hidden"]), textarea, select'));
                const unlabeled = controls.filter((c) => {
                  const hasLabel =
                    (c.id && Boolean(document.querySelector(`label[for="${CSS.escape(c.id)}"]`))) ||
                    Boolean(c.closest('label')) ||
                    Boolean(c.getAttribute('aria-label') || c.getAttribute('aria-labelledby'));
                  return !hasLabel;
                }).length;
                const hasSubmit = Boolean(
                  form.querySelector('button[type="submit"], button:not([type]), input[type="submit"]')
                );
                return { controls: controls.length, unlabeled, hasSubmit };
              });

              return {
                interactiveCount: interactive.length,
                unnamedCount: unnamed,
                forms,
              };
            });

            await page.emulateMedia({ reducedMotion: 'reduce' });
            await page.waitForTimeout(150);
            const reducedMotionCheck = await page.evaluate(() => {
              const els = Array.from(document.querySelectorAll('body *')).slice(0, 200);
              let unguardedLongAnimations = 0;
              for (const el of els) {
                const cs = getComputedStyle(el);
                const dur = parseFloat(cs.animationDuration || '0');
                if (cs.animationName !== 'none' && dur > 0.15) {
                  unguardedLongAnimations += 1;
                }
              }
              const bodyVisible = getComputedStyle(document.body).opacity !== '0';
              return { bodyVisible, unguardedLongAnimations };
            });

            const scopedControls = await page.evaluate(
              ({ sel, baseOrigin }) => {
                let root = null;
                if (sel) {
                  try {
                    root = document.querySelector(sel);
                  } catch {
                    root = null;
                  }
                }
                const scopedToTarget = Boolean(root);
                const scopeEl = root || document;

                const links = [];
                const seen = new Set();
                for (const a of Array.from(scopeEl.querySelectorAll('a[href]'))) {
                  const r = a.getBoundingClientRect();
                  if (r.width <= 0 || r.height <= 0) continue;
                  const rawHref = (a.getAttribute('href') || '').trim();
                  if (!rawHref || seen.has(rawHref)) continue;
                  seen.add(rawHref);
                  const text = (a.innerText || a.getAttribute('aria-label') || '').trim().slice(0, 60);
                  if (rawHref.startsWith('#')) {
                    const fragId = rawHref.slice(1);
                    const targetExists =
                      !fragId ||
                      Boolean(document.getElementById(fragId) || document.querySelector(`[name="${CSS.escape(fragId)}"]`));
                    links.push({ href: rawHref, text, kind: 'fragment', targetExists });
                  } else if (/^(mailto:|tel:|javascript:)/i.test(rawHref)) {
                    links.push({ href: rawHref, text, kind: 'special' });
                  } else {
                    try {
                      const u = new URL(rawHref, window.location.href);
                      links.push({
                        href: rawHref,
                        text,
                        kind: u.origin === baseOrigin ? 'same-origin' : 'external',
                        resolvedUrl: u.toString(),
                        hash: u.hash ? u.hash.slice(1) : '',
                      });
                    } catch {
                      links.push({ href: rawHref, text, kind: 'invalid' });
                    }
                  }
                  if (links.length >= 6) break;
                }

                const formDetails = Array.from(scopeEl.querySelectorAll('form'))
                  .slice(0, 2)
                  .map((form) => {
                    const controls = Array.from(
                      form.querySelectorAll('input:not([type="hidden"]), textarea, select')
                    );
                    const unlabeled = controls.filter((c) => {
                      const hasLabel =
                        (c.id && Boolean(document.querySelector(`label[for="${CSS.escape(c.id)}"]`))) ||
                        Boolean(c.closest('label')) ||
                        Boolean(c.getAttribute('aria-label') || c.getAttribute('aria-labelledby'));
                      return !hasLabel;
                    }).length;
                    const submitBtn = form.querySelector(
                      'button[type="submit"], button:not([type]), input[type="submit"]'
                    );
                    const submitFocusable = Boolean(
                      submitBtn && !submitBtn.disabled && submitBtn.tabIndex >= 0
                    );

                    const saved = controls.map((c) => ({ el: c, val: c.value, checked: c.checked }));
                    const initialValid = typeof form.checkValidity === 'function' ? form.checkValidity() : null;
                    let sampleValid = initialValid;
                    try {
                      for (const c of controls) {
                        if (c.tagName === 'INPUT') {
                          const t = (c.type || 'text').toLowerCase();
                          if (t === 'email') c.value = 'qa@example.test';
                          else if (t === 'checkbox' || t === 'radio') c.checked = true;
                          else if (t === 'number') c.value = c.min || '1';
                          else if (t === 'url') c.value = 'https://example.test';
                          else if (!c.value) c.value = 'Sample';
                        } else if (c.tagName === 'TEXTAREA' && !c.value) {
                          c.value = 'Sample text';
                        }
                      }
                      if (typeof form.checkValidity === 'function') sampleValid = form.checkValidity();
                    } finally {
                      for (const s of saved) {
                        s.el.value = s.val;
                        if ('checked' in s.el) s.el.checked = s.checked;
                      }
                    }

                    const rawAction = (form.getAttribute('action') || '').trim();
                    let actionKind = 'same-origin-or-default';
                    if (rawAction) {
                      try {
                        actionKind =
                          new URL(rawAction, window.location.href).origin === baseOrigin
                            ? 'same-origin'
                            : 'external';
                      } catch {
                        actionKind = 'unknown';
                      }
                    }

                    return {
                      controlCount: controls.length,
                      unlabeledCount: unlabeled,
                      hasSubmit: Boolean(submitBtn),
                      submitFocusable,
                      initialValid,
                      sampleLocalValid: sampleValid,
                      actionKind,
                      serverSubmitFlow:
                        'untested (local HTML label/validity/keyboard checks only; form not submitted to server/external service)',
                    };
                  });

                return { scopedToTarget, links, formDetails };
              },
              { sel: targetSel, baseOrigin: origin }
            );

            const baselineCtaHrefs = new Set((baseCap?.desktop?.ctas || []).map((c) => c.href).filter(Boolean));
            const ctaDestinationChecks = [];
            for (const link of scopedControls.links) {
              if (link.kind === 'fragment') {
                const ok = Boolean(link.targetExists);
                ctaDestinationChecks.push({ href: link.href, text: link.text, kind: 'fragment', ok });
                if (!ok) {
                  const msg = `Missing fragment target "${link.href}" in ${scopedControls.scopedToTarget ? 'approved section' : 'page'} on ${routePath}.`;
                  if (scopedControls.scopedToTarget && baseCap && !baselineCtaHrefs.has(link.href)) {
                    hardFailures.push(msg);
                  } else {
                    warnings.push(msg);
                  }
                }
              } else if (link.kind === 'same-origin' && link.resolvedUrl) {
                try {
                  const destRes = await ctx.request.get(link.resolvedUrl, { timeout: 5000, maxRedirects: 3 });
                  const status = destRes.status();
                  let fragmentOk = true;
                  if (link.hash && status >= 200 && status < 300) {
                    const body = await destRes.text().catch(() => '');
                    const esc = link.hash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    fragmentOk = new RegExp(`(?:id|name)=["']${esc}["']`, 'i').test(body);
                  }
                  const ok = status >= 200 && status < 400 && fragmentOk;
                  ctaDestinationChecks.push({
                    href: link.href,
                    text: link.text,
                    kind: 'same-origin-get',
                    status,
                    fragmentOk,
                    ok,
                    baselineKnown: Boolean(baseCap),
                  });
                  if (!ok) {
                    const msg = `Same-origin CTA "${link.href}" returned HTTP ${status}${fragmentOk ? '' : ` (missing #${link.hash})`} on ${routePath}.`;
                    if (scopedControls.scopedToTarget && baseCap && !baselineCtaHrefs.has(link.href)) {
                      hardFailures.push(msg);
                    } else if (baseCap && baselineCtaHrefs.has(link.href)) {
                      preexistingIssues.push(`Preexisting CTA issue: ${msg}`);
                    } else {
                      warnings.push(msg);
                    }
                  }
                } catch (err) {
                  ctaDestinationChecks.push({
                    href: link.href,
                    text: link.text,
                    kind: 'same-origin-get',
                    ok: false,
                    error: redactSecrets(err?.message || 'GET failed'),
                  });
                  warnings.push(`Could not verify same-origin CTA "${link.href}" via safe GET.`);
                }
              } else {
                ctaDestinationChecks.push({
                  href: link.href,
                  text: link.text,
                  kind: link.kind,
                  status: 'not-fetched',
                });
              }
            }

            routeSummary.keyboard = {
              tabStopsFound: focusedSteps.length,
              visibleFocusCount: focusedSteps.filter((s) => s.hasFocusVisual).length,
              samples: focusedSteps.slice(0, 4),
            };
            routeSummary.reducedMotion = reducedMotionCheck;
            routeSummary.formsAndCtas = {
              ...interactiveCtaCheck,
              scopedToTarget: scopedControls.scopedToTarget,
              ctaDestinationChecks,
              formBehaviorChecks:
                scopedControls.formDetails.length > 0
                  ? { present: true, forms: scopedControls.formDetails }
                  : { present: false, note: 'No forms inside target section.' },
            };

            if (interactiveCtaCheck.interactiveCount > 0 && focusedSteps.length === 0) {
              hardFailures.push('Keyboard Tab navigation could not focus any interactive elements.');
            }
            if (!reducedMotionCheck.bodyVisible) {
              hardFailures.push('Page became invisible under prefers-reduced-motion: reduce.');
            }
            if (reducedMotionCheck.unguardedLongAnimations > 0) {
              warnings.push(
                `${reducedMotionCheck.unguardedLongAnimations} element(s) still animate >150ms under prefers-reduced-motion: reduce.`
              );
            }
            for (const f of interactiveCtaCheck.forms) {
              if (f.controls > 0 && !f.hasSubmit) {
                warnings.push('A form on the page is missing a submit control.');
              }
              if (f.unlabeled > 0) {
                warnings.push(`A form on the page has ${f.unlabeled} unlabeled input(s).`);
              }
            }
          }
        } finally {
          await ctx.close().catch(() => {});
        }
      }

      routeReports.push(routeSummary);
    }

    const primaryReport = routeReports[0] || null;
    let visualDiffs = {};
    if (primaryReport && primaryReport.desktop && primaryReport.mobile) {
      const afterDesktopAbs = resolveWithinDir(artifactsDir, primaryReport.desktop);
      const afterMobileAbs = resolveWithinDir(artifactsDir, primaryReport.mobile);

      if (finding.before?.desktop) {
        visualDiffs.afterVsBeforeDesktop = await computeImageDiffRatio(
          browser,
          resolveWithinDir(artifactsDir, finding.before.desktop),
          afterDesktopAbs
        );
      }
      if (finding.before?.mobile) {
        visualDiffs.afterVsBeforeMobile = await computeImageDiffRatio(
          browser,
          resolveWithinDir(artifactsDir, finding.before.mobile),
          afterMobileAbs
        );
      }
      if (option?.desktop) {
        visualDiffs.afterVsDesignDesktop = await computeImageDiffRatio(
          browser,
          resolveWithinDir(artifactsDir, option.desktop),
          afterDesktopAbs
        );
      }
      if (option?.mobile) {
        visualDiffs.afterVsDesignMobile = await computeImageDiffRatio(
          browser,
          resolveWithinDir(artifactsDir, option.mobile),
          afterMobileAbs
        );
      }
    }

    return {
      routesChecked: routesToCheck,
      routeReports,
      visualDiffs,
      hardFailures,
      preexistingIssues,
      warnings,
    };
  });
}
