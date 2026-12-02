import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { validateStyleOnlyCssScope } from './worker-css-scope.mjs';
import {
  diffCheckoutSnapshots,
  fileExists,
  normalizeRoutePath,
  readJsonSafe,
  resolveWithinDir,
  shortHash,
  slugify,
  snapshotCheckout,
  withFileLock,
  writeJsonAtomic,
} from './worker-utils.mjs';

const ALLOWED_SOURCE_EXTS = new Set([
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.vue',
  '.svelte',
  '.astro',
  '.mdx',
  '.ejs',
  '.hbs',
  '.njk',
  '.pug',
  '.svg',
]);

const STYLE_EXTS = new Set(['.css', '.scss', '.sass', '.less']);

const DISALLOWED_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'out',
  'coverage',
  '.vercel',
  '.github',
  '.vscode',
  '.idea',
  '.codex',
  '.agents',
  'bin',
]);

const DISALLOWED_EXTS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.fish',
  '.ps1',
  '.psm1',
  '.psd1',
  '.bat',
  '.cmd',
  '.vbs',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pem',
  '.key',
  '.crt',
  '.cer',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.sqlite',
  '.db',
  '.lock',
]);

const DISALLOWED_NAME_RE =
  /^(?:\.env(?:\..+)?|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|\.npmrc|\.yarnrc|\.netrc|makefile|dockerfile|jenkinsfile|vagrantfile|procfile|id_rsa.*|id_ed25519.*)$/i;
const SENSITIVE_NAME_RE = /(?:^|[._/-])(secret|secrets|credential|credentials|token|tokens|password|passwords|apikey|api_key|private[_-]?key)(?:$|[._/-])/i;

export const FILE_SELECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['files', 'rationale'],
  properties: {
    files: { type: 'array', items: { type: 'string' } },
    rationale: { type: 'string' },
  },
};

export const EDIT_PROPOSAL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'alreadyApplied', 'statusReason', 'edits', 'verificationNotes'],
  properties: {
    summary: { type: 'string' },
    alreadyApplied: { type: 'boolean' },
    statusReason: { type: 'string' },
    edits: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['file', 'sourceHash', 'op', 'old', 'new'],
        properties: {
          file: { type: 'string' },
          sourceHash: { type: 'string' },
          op: { type: 'string', enum: ['replace', 'insert_after', 'insert_before'] },
          old: { type: 'string' },
          new: { type: 'string' },
        },
      },
    },
    verificationNotes: { type: 'string' },
  },
};

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function normalizeRelSourcePath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  let norm = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  norm = norm.replace(/\/{2,}/g, '/');
  return norm;
}

export function isAllowedSourcePath(rawPath) {
  const norm = normalizeRelSourcePath(rawPath);
  if (!norm || norm.includes('\0') || norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) {
    return false;
  }
  const segments = norm.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return false;
  }
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (DISALLOWED_DIRS.has(segments[i].toLowerCase())) return false;
  }
  const base = segments[segments.length - 1];
  if (DISALLOWED_NAME_RE.test(base) || SENSITIVE_NAME_RE.test(norm)) return false;
  const ext = path.posix.extname(base).toLowerCase();
  if (!ext || DISALLOWED_EXTS.has(ext) || !ALLOWED_SOURCE_EXTS.has(ext)) return false;
  return true;
}

export async function assertSafeCheckoutFile(checkoutDir, rawRelPath) {
  const relPath = normalizeRelSourcePath(rawRelPath);
  if (!isAllowedSourcePath(relPath)) {
    throw new Error(`Disallowed or unsafe source file path: "${rawRelPath}"`);
  }
  const realRoot = await fs.realpath(path.resolve(checkoutDir));
  const absCandidate = path.resolve(realRoot, relPath);
  const relCheck = path.relative(realRoot, absCandidate);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new Error(`Target file escapes checkout root: "${rawRelPath}"`);
  }

  const parts = relPath.split('/');
  let cursor = realRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    let lst;
    try {
      lst = await fs.lstat(cursor);
    } catch {
      throw new Error(`Target source file does not exist in checkout: "${relPath}"`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to access symlink inside checkout: "${relPath}"`);
    }
  }

  const realFile = await fs.realpath(absCandidate);
  const realRel = path.relative(realRoot, realFile);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Resolved file escapes checkout root: "${rawRelPath}"`);
  }
  const st = await fs.stat(realFile);
  if (!st.isFile()) {
    throw new Error(`Target path is not a regular file: "${relPath}"`);
  }
  return { relPath, absPath: realFile };
}

function runGitLsFiles(checkoutDir) {
  return new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    let child;
    try {
      child = spawn('git', ['-C', path.resolve(checkoutDir), 'ls-files', '-z'], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      done(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore
      }
      done(null);
    }, 8000);
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 4 * 1024 * 1024) {
        stdout = Buffer.concat([stdout, chunk]);
      }
    });
    child.on('error', () => done(null));
    child.on('close', (code) => {
      if (code !== 0) {
        done(null);
        return;
      }
      const list = stdout
        .toString('utf8')
        .split('\0')
        .map(normalizeRelSourcePath)
        .filter(Boolean);
      done(list);
    });
  });
}

export async function listCheckoutSourceFiles(checkoutDir, maxFiles = 400) {
  const root = path.resolve(checkoutDir);
  const hasGit = await fileExists(path.join(root, '.git'));
  let candidates = null;

  if (hasGit) {
    const tracked = await runGitLsFiles(root);
    if (Array.isArray(tracked) && tracked.length > 0) {
      candidates = tracked;
    }
  }

  if (!candidates) {
    candidates = [];
    const stack = [root];
    while (stack.length > 0 && candidates.length < maxFiles * 2) {
      const dir = stack.pop();
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!DISALLOWED_DIRS.has(entry.name.toLowerCase())) {
            stack.push(path.join(dir, entry.name));
          }
        } else if (entry.isFile()) {
          const rel = path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/');
          candidates.push(rel);
        }
      }
    }
  }

  const safeFiles = [];
  for (const rel of candidates) {
    if (safeFiles.length >= maxFiles) break;
    if (!isAllowedSourcePath(rel)) continue;
    try {
      await assertSafeCheckoutFile(root, rel);
      safeFiles.push(rel);
    } catch {
      // Skip symlinks or missing tracked files
    }
  }
  return Array.from(new Set(safeFiles)).sort();
}

function extractSelectorTokens(finding, optionSpec) {
  const raw = [
    finding?.targetSelector,
    optionSpec?.targetSelector,
    optionSpec?.html,
    optionSpec?.css,
    optionSpec?.implementationNotes,
  ]
    .filter(Boolean)
    .join('\n');

  const ids = Array.from(raw.matchAll(/#([a-zA-Z][\w-]{1,40})/g)).map((m) => m[1]);
  const classes = Array.from(raw.matchAll(/\.([a-zA-Z][\w-]{1,40})/g)).map((m) => m[1]);
  const keywords = String(finding?.section || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);

  return {
    ids: Array.from(new Set(ids)).slice(0, 8),
    classes: Array.from(new Set(classes)).slice(0, 12),
    keywords: Array.from(new Set(keywords)).slice(0, 6),
  };
}

function extractImportedStylesheets(content, fromRelPath) {
  const imports = [];
  const patterns = [
    /href=["']([^"']+\.(?:css|scss|less)(?:\?[^"']*)?)["']/gi,
    /@import\s+(?:url\()?["']([^"']+\.(?:css|scss|less))["']\)?/gi,
    /import\s+["']([^"']+\.(?:css|scss|less))["']/gi,
  ];
  const fromDir = path.posix.dirname(fromRelPath);
  for (const re of patterns) {
    for (const m of content.matchAll(re)) {
      const ref = m[1].split('?')[0].trim();
      if (!ref || /^https?:\/\//i.test(ref)) continue;
      const joined = ref.startsWith('/') ? ref.replace(/^\/+/, '') : path.posix.normalize(path.posix.join(fromDir, ref));
      imports.push(joined);
    }
  }
  return imports;
}

function buildFileSnippetForPrompt(content, tokens, maxChars = 11000) {
  if (content.length <= maxChars) {
    return { snippet: content, truncated: false };
  }
  const lines = content.split(/\r?\n/);
  const hitLines = new Set();
  const needles = [...tokens.ids, ...tokens.classes, ...tokens.keywords].filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    const lineLower = lines[i].toLowerCase();
    if (needles.some((n) => lineLower.includes(n.toLowerCase()))) {
      for (let j = Math.max(0, i - 15); j <= Math.min(lines.length - 1, i + 25); j += 1) {
        hitLines.add(j);
      }
    }
  }
  for (let i = 0; i < Math.min(40, lines.length); i += 1) hitLines.add(i);
  for (let i = Math.max(0, lines.length - 30); i < lines.length; i += 1) hitLines.add(i);

  const sorted = Array.from(hitLines).sort((a, b) => a - b);
  const chunks = [];
  let prev = -2;
  let total = 0;
  for (const idx of sorted) {
    if (idx > prev + 1 && chunks.length > 0) {
      chunks.push('/* ... unchanged lines omitted ... */');
    }
    const line = lines[idx];
    if (total + line.length + 1 > maxChars) break;
    chunks.push(line);
    total += line.length + 1;
    prev = idx;
  }
  return { snippet: chunks.join('\n'), truncated: true };
}

export async function selectCandidateFiles({
  checkoutDir,
  finding,
  option,
  optionSpec,
  runRoleCodex = null,
  ctx = null,
  maxFiles = 8,
  maxTotalChars = 48000,
}) {
  const allFiles = await listCheckoutSourceFiles(checkoutDir);
  if (allFiles.length === 0) {
    throw new Error('No editable source files found in checkout directory.');
  }

  const tokens = extractSelectorTokens(finding, optionSpec);
  const routeStems = (finding?.routes || ['/']).map((r) => {
    const norm = normalizeRoutePath(r);
    if (norm === '/') return 'index';
    return norm.replace(/^\/+/, '').split('/')[0].toLowerCase();
  });
  const isShared = Array.isArray(finding?.routes) && finding.routes.length > 1;
  const isStyleOnly = optionSpec?.replaceMode === 'styleOnly';
  const hasCss = Boolean(optionSpec?.css && optionSpec.css.trim());

  const scored = [];
  const fileContents = new Map();

  for (const rel of allFiles) {
    const { absPath } = await assertSafeCheckoutFile(checkoutDir, rel);
    const st = await fs.stat(absPath);
    if (st.size > 220 * 1024) continue;
    const content = await fs.readFile(absPath, 'utf8');
    fileContents.set(rel, content);

    const lowerRel = rel.toLowerCase();
    const ext = path.posix.extname(lowerRel);
    let score = 0;

    for (const stem of routeStems) {
      if (lowerRel.includes(stem) || (stem === 'index' && /(?:^|\/)(?:index|home|page)\./.test(lowerRel))) {
        score += 7;
      }
    }
    if (isShared && /(?:header|nav|footer|layout|shared|partial|base|app|global)/.test(lowerRel)) {
      score += 8;
    }
    if ((isStyleOnly || hasCss) && STYLE_EXTS.has(ext)) {
      score += isStyleOnly ? 12 : 6;
    }
    for (const id of tokens.ids) {
      if (content.includes(id)) score += 9;
    }
    for (const cls of tokens.classes) {
      if (content.includes(cls)) score += 4;
    }
    for (const kw of tokens.keywords) {
      if (lowerRel.includes(kw)) score += 5;
      else if (content.toLowerCase().includes(kw)) score += 2;
    }

    scored.push({ rel, score, ext });
  }

  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const chosen = new Set();

  // Optional readonly Codex file-selection when repo is complex and heuristic confidence is low
  const topScore = scored[0]?.score || 0;
  if (
    typeof runRoleCodex === 'function' &&
    allFiles.length > 12 &&
    (topScore < 8 || ctx?.forceFileSelection)
  ) {
    try {
      const selPrompt = [
        'Select the smallest set (1 to 6) of tracked source files in this repository needed to implement the approved UI change.',
        'MODE: READ-ONLY. Return only relative paths from the provided list.',
        `Finding: ${finding.section} | ${finding.issue} | routes: ${JSON.stringify(finding.routes || ['/'])} | targetSelector: ${finding.targetSelector || optionSpec?.targetSelector || ''}`,
        `Approved option: ${option.title} (${optionSpec?.replaceMode || 'unknown'}) | notes: ${optionSpec?.implementationNotes || ''}`,
        `Available source files:\n${allFiles.slice(0, 200).join('\n')}`,
      ].join('\n\n');
      const selRes = await runRoleCodex(ctx, {
        role: 'implement-select',
        prompt: selPrompt,
        schema: FILE_SELECT_SCHEMA,
        sandbox: 'read-only',
        images: [],
        validate: (d) => {
          if (!d || !Array.isArray(d.files)) throw new Error('File selection missing files array');
        },
      });
      for (const f of selRes.data.files.slice(0, maxFiles)) {
        const norm = normalizeRelSourcePath(f);
        if (fileContents.has(norm)) chosen.add(norm);
      }
    } catch {
      // Fall back to deterministic heuristic selection
    }
  }

  for (const item of scored) {
    if (chosen.size >= maxFiles) break;
    if (item.score > 0 || chosen.size < Math.min(4, scored.length)) {
      chosen.add(item.rel);
    }
  }

  // Follow stylesheet imports referenced by selected markup/component files
  for (const rel of Array.from(chosen)) {
    const content = fileContents.get(rel) || '';
    for (const imported of extractImportedStylesheets(content, rel)) {
      if (chosen.size >= maxFiles) break;
      const match = allFiles.find((f) => f === imported || f.endsWith(`/${imported}`));
      if (match && fileContents.has(match)) {
        chosen.add(match);
      }
    }
  }

  const selected = [];
  let charBudget = 0;
  for (const rel of chosen) {
    const content = fileContents.get(rel);
    if (typeof content !== 'string') continue;
    const remaining = Math.max(2500, maxTotalChars - charBudget);
    const { snippet, truncated } = buildFileSnippetForPrompt(content, tokens, Math.min(11000, remaining));
    selected.push({
      file: rel,
      sourceHash: sha256Text(content),
      content,
      snippet,
      truncated,
    });
    charBudget += snippet.length;
    if (charBudget >= maxTotalChars) break;
  }

  return { allFiles, selected };
}

export function buildEditAuthoringPrompt({
  finding,
  option,
  optionSpec,
  brief,
  candidateFiles,
  qaFeedback = '',
  priorBranchFiles = [],
  excludedSiblings = [],
}) {
  const isStyleOnly = optionSpec?.replaceMode === 'styleOnly';
  const filesBlock = candidateFiles
    .map(
      (f) =>
        `=== FILE: ${f.file} (sha256: ${f.sourceHash}${f.truncated ? ', excerpt' : ', full'}) ===\n${f.snippet}\n=== END FILE ===`
    )
    .join('\n\n');

  return [
    'You are a Senior Frontend Engineer authoring exact, verified source code edits for Review Studio.',
    'MODE: READ-ONLY PROPOSAL. Do NOT run shell commands or attempt to write files yourself. Return exact structured edits that the dashboard will validate and apply atomically to the checkout.',
    '',
    'CRITICAL EDIT AUTHORING RULES:',
    '- Every edit MUST target one of the provided relative `file` paths and include its exact `sourceHash`.',
    '- `op` must be `"replace"`, `"insert_after"`, or `"insert_before"`.',
    '- `old` MUST be an exact, verbatim, UNIQUE substring from the current file content shown below (match whitespace and characters exactly; include enough surrounding lines so it occurs exactly once).',
    '- For `"insert_after"` / `"insert_before"`, `old` is the exact unique anchor block and `new` is the exact text inserted immediately after/before it.',
    '- Scope strictly to the approved finding target component/section. Preserve existing edits already present in this branch for other findings.',
    '- PRIOR QA FEEDBACK FILTERING: Explicitly filter any prior QA feedback against the approved targetSelector/section and kept/excluded sibling decisions. Fixes to visual discrepancies WITHIN the approved target are allowed (including background tone or a missing/transparent spec property informed by the actual selected approved screenshot). Exclude any change outside the approved target—especially kept siblings—unless a reproducible NEW regression is directly attributed to the approved edits; keep original UX everywhere else.',
    '- Preserve real original copy, links, existing assets, semantic HTML, `:focus-visible` keyboard focus styles, and `@media (prefers-reduced-motion: reduce)`.',
    isStyleOnly
      ? '- STYLE-ONLY OPTION REQUIREMENT: Keep the approved CSS block structurally faithful and transfer it cleanly to the existing target stylesheet with appropriate route/component scoping. Do NOT rewrite original HTML copy or unrelated global CSS rules.'
      : '- Reproduce the complete approved option HTML/CSS/JS faithfully across all affected routes (update shared templates/partials/components when multiple routes share the component).',
    '- Only set `alreadyApplied: true` with `edits: []` if the exact approved option is ALREADY faithfully present in the current source files shown below.',
    '',
    'HOMEPAGE BRAND BRIEF:',
    brief || '(None)',
    '',
    'APPROVED FINDING:',
    JSON.stringify(
      {
        id: finding.id,
        section: finding.section,
        issue: finding.issue,
        impact: finding.impact,
        routes: finding.routes,
        targetSelector: finding.targetSelector || optionSpec?.targetSelector || '',
      },
      null,
      2
    ),
    ...(Array.isArray(excludedSiblings) && excludedSiblings.length > 0
      ? [
          '',
          'EXCLUDED / KEPT SIBLING DECISIONS (DO NOT RESTYLE OR MODIFY):',
          JSON.stringify(
            excludedSiblings
              .filter((item) => item && item.id !== finding?.id)
              .slice(0, 12)
              .map((item) => ({
                id: item.id || '',
                section: item.section || '',
                issue: String(item.issue || '').slice(0, 180),
                targetSelector: item.targetSelector || '',
                decision: item.decision || item.status || 'keep',
              })),
            null,
            2
          ),
        ]
      : []),
    '',
    'COMPLETE APPROVED DESIGN OPTION SPEC:',
    JSON.stringify(
      {
        id: option.id,
        title: option.title,
        rationale: option.rationale,
        targetSelector: optionSpec?.targetSelector || finding.targetSelector || '',
        replaceMode: optionSpec?.replaceMode || '',
        html: optionSpec?.html || '',
        css: optionSpec?.css || '',
        js: optionSpec?.js || '',
        implementationNotes: optionSpec?.implementationNotes || '',
      },
      null,
      2
    ),
    priorBranchFiles.length > 0
      ? `\nFILES ALREADY MODIFIED IN THIS BRANCH BY PRIOR FINDINGS (preserve their unrelated changes):\n${priorBranchFiles.join(', ')}`
      : '',
    qaFeedback
      ? `\nREVISION FEEDBACK FROM QA (must resolve every point in this revision without regressing other findings):\n${qaFeedback}`
      : '',
    '',
    'CURRENT CHECKOUT SOURCE FILES (use exact text for `old` and exact `sourceHash`):',
    filesBlock,
    '',
    'Return strictly valid JSON matching the required edit proposal schema.',
  ]
    .filter(Boolean)
    .join('\n');
}

function findUniqueMatch(content, needle) {
  const countMatches = (haystack, sub) => {
    if (!sub) return { count: 0, idx: -1 };
    const first = haystack.indexOf(sub);
    if (first === -1) return { count: 0, idx: -1 };
    const second = haystack.indexOf(sub, first + 1);
    if (second === -1) return { count: 1, idx: first };
    let count = 2;
    let pos = second;
    while ((pos = haystack.indexOf(sub, pos + 1)) !== -1) count += 1;
    return { count, idx: first };
  };

  const direct = countMatches(content, needle);
  if (direct.count > 0) {
    return { ...direct, usedCrlf: false, matchedNeedle: needle };
  }

  // Windows CRLF compatibility when file has \r\n and proposal used \n
  if (content.includes('\r\n') && !needle.includes('\r\n') && needle.includes('\n')) {
    const crlfNeedle = needle.replace(/\n/g, '\r\n');
    const crlfRes = countMatches(content, crlfNeedle);
    if (crlfRes.count > 0) {
      return { ...crlfRes, usedCrlf: true, matchedNeedle: crlfNeedle };
    }
  }
  return { count: 0, idx: -1, usedCrlf: false, matchedNeedle: needle };
}

function validateStyleOnlyEdits(edits, optionSpec) {
  if (optionSpec?.replaceMode !== 'styleOnly' || !optionSpec?.css?.trim()) return;
  let hasStyleEdit = false;
  for (const edit of edits) {
    const ext = path.posix.extname(normalizeRelSourcePath(edit.file)).toLowerCase();
    if (STYLE_EXTS.has(ext)) {
      hasStyleEdit = true;
      continue;
    }
    if (ext === '.html' || ext === '.htm' || ext === '.vue' || ext === '.svelte' || ext === '.astro') {
      const touchesStyleBlock = /<style[\s>]/i.test(edit.old) || /<\/style>/i.test(edit.old) || /<style[\s>]/i.test(edit.new);
      if (touchesStyleBlock) {
        hasStyleEdit = true;
      } else {
        throw new Error(
          `styleOnly option attempted to modify non-style markup in "${edit.file}". Transfer approved CSS to the target stylesheet without rewriting HTML copy.`
        );
      }
    }
  }
  if (!hasStyleEdit) {
    throw new Error('styleOnly option edits did not update any target stylesheet or <style> block.');
  }
}

async function atomicWriteFile(absPath, contentBuf) {
  const dir = path.dirname(absPath);
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.rs-edit-${process.pid}-${Date.now()}-${nonce}.tmp`);
  await fs.writeFile(tmpPath, contentBuf);
  try {
    await fs.rename(tmpPath, absPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function stageAndApplyEdits({
  checkoutDir,
  edits,
  finding = null,
  optionSpec = null,
  keptFindings = [],
  dryRun = false,
  writeFileFn = null,
}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error('Edit proposal contains no edits to apply.');
  }

  validateStyleOnlyEdits(edits, optionSpec);

  const fileStates = new Map();

  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i];
    if (!edit || typeof edit.file !== 'string') {
      throw new Error(`Edit #${i + 1} is missing a valid file path.`);
    }
    const { relPath, absPath } = await assertSafeCheckoutFile(checkoutDir, edit.file);

    let state = fileStates.get(relPath);
    if (!state) {
      const originalBuf = await fs.readFile(absPath);
      const originalText = originalBuf.toString('utf8');
      state = {
        relPath,
        absPath,
        originalBuf,
        originalText,
        originalHash: sha256Text(originalText),
        stagedText: originalText,
      };
      fileStates.set(relPath, state);
    }

    const expectedHash = String(edit.sourceHash || '').trim().toLowerCase();
    if (expectedHash) {
      const currentHash = sha256Text(state.stagedText);
      const matchesOriginal = state.originalHash.startsWith(expectedHash) && expectedHash.length >= 8;
      const matchesCurrent = currentHash.startsWith(expectedHash) && expectedHash.length >= 8;
      if (!matchesOriginal && !matchesCurrent) {
        throw new Error(
          `Stale sourceHash for "${relPath}" on edit #${i + 1} (expected prefix ${expectedHash.slice(0, 12)}, actual ${state.originalHash.slice(0, 12)}).`
        );
      }
    }

    const op = edit.op || 'replace';
    if (!['replace', 'insert_after', 'insert_before'].includes(op)) {
      throw new Error(`Unsupported edit op "${op}" on "${relPath}".`);
    }
    if (typeof edit.old !== 'string' || edit.old.length === 0) {
      throw new Error(`Edit #${i + 1} for "${relPath}" requires a non-empty exact "old" match string.`);
    }
    if (typeof edit.new !== 'string') {
      throw new Error(`Edit #${i + 1} for "${relPath}" requires a string "new" value.`);
    }
    if ((op === 'insert_after' || op === 'insert_before') && edit.new.length === 0) {
      throw new Error(`Edit #${i + 1} (${op}) for "${relPath}" has empty insertion text.`);
    }

    const match = findUniqueMatch(state.stagedText, edit.old);
    if (match.count === 0) {
      throw new Error(`Edit #${i + 1} failed: target "old" snippet was not found in "${relPath}".`);
    }
    if (match.count > 1) {
      throw new Error(
        `Edit #${i + 1} failed: target "old" snippet matched ${match.count} times in "${relPath}" (must be unique).`
      );
    }

    const replacement = match.usedCrlf ? edit.new.replace(/\r?\n/g, '\r\n') : edit.new;
    if (op === 'replace') {
      state.stagedText =
        state.stagedText.slice(0, match.idx) +
        replacement +
        state.stagedText.slice(match.idx + match.matchedNeedle.length);
    } else if (op === 'insert_after') {
      const insertAt = match.idx + match.matchedNeedle.length;
      state.stagedText = state.stagedText.slice(0, insertAt) + replacement + state.stagedText.slice(insertAt);
    } else {
      state.stagedText = state.stagedText.slice(0, match.idx) + replacement + state.stagedText.slice(match.idx);
    }
  }

  const dirty = Array.from(fileStates.values()).filter((s) => s.stagedText !== s.originalText);
  if (dirty.length === 0) {
    throw new Error('Staged edits resulted in zero file changes (no-op).');
  }

  if (optionSpec?.replaceMode === 'styleOnly') {
    for (const item of dirty) {
      validateStyleOnlyCssScope({
        relPath: item.relPath,
        originalText: item.originalText,
        stagedText: item.stagedText,
        finding,
        optionSpec,
        keptFindings,
      });
    }
  }

  if (dryRun) {
    return {
      changedFiles: dirty.map((d) => d.relPath).sort(),
      fileHashesAfter: Object.fromEntries(dirty.map((d) => [d.relPath, sha256Text(d.stagedText)])),
      editCount: edits.length,
    };
  }

  const writer = typeof writeFileFn === 'function' ? writeFileFn : atomicWriteFile;
  const written = [];
  try {
    for (const item of dirty) {
      const buf = Buffer.from(item.stagedText, 'utf8');
      await writer(item.absPath, buf, item.relPath);
      written.push(item);
    }
  } catch (writeErr) {
    const rollbackErrors = [];
    for (let i = written.length - 1; i >= 0; i -= 1) {
      const item = written[i];
      try {
        await atomicWriteFile(item.absPath, item.originalBuf);
      } catch (rbErr) {
        try {
          await fs.writeFile(item.absPath, item.originalBuf);
        } catch {
          rollbackErrors.push(`${item.relPath}: ${rbErr.message}`);
        }
      }
    }
    const rbNote =
      rollbackErrors.length === 0
        ? `Rolled back ${written.length} file(s) cleanly.`
        : `Rollback had errors: ${rollbackErrors.join('; ')}`;
    throw new Error(`Atomic edit write failed (${writeErr.message}). ${rbNote}`);
  }

  const fileHashesAfter = {};
  for (const item of dirty) {
    const verifyBuf = await fs.readFile(item.absPath);
    const expectedBuf = Buffer.from(item.stagedText, 'utf8');
    if (sha256Buffer(verifyBuf) !== sha256Buffer(expectedBuf)) {
      throw new Error(`Post-write verification failed for "${item.relPath}".`);
    }
    fileHashesAfter[item.relPath] = sha256Text(item.stagedText);
  }

  return {
    changedFiles: dirty.map((d) => d.relPath).sort(),
    fileHashesAfter,
    editCount: edits.length,
  };
}

function computeOptionSignature(finding, option, optionSpec) {
  return shortHash(
    JSON.stringify({
      findingId: finding?.id || '',
      optionId: option?.id || '',
      targetSelector: optionSpec?.targetSelector || finding?.targetSelector || '',
      replaceMode: optionSpec?.replaceMode || '',
      html: optionSpec?.html || '',
      css: optionSpec?.css || '',
      js: optionSpec?.js || '',
    }),
    16
  );
}

function verifyOptionPresentInSources(candidateFiles, optionSpec) {
  if (!optionSpec) return false;
  const combined = candidateFiles.map((f) => f.content).join('\n');
  const needles = [];
  if (optionSpec.css) {
    const props = Array.from(optionSpec.css.matchAll(/([a-z-]+\s*:\s*[^;{}]{3,40})/gi)).map((m) =>
      m[1].replace(/\s+/g, ' ').trim()
    );
    needles.push(...props.slice(0, 4));
  }
  if (optionSpec.html) {
    const cls = Array.from(optionSpec.html.matchAll(/class=["']([^"']+)["']/gi)).map((m) => m[1].trim());
    needles.push(...cls.slice(0, 3));
  }
  if (needles.length === 0) return false;
  const normalizedCombined = combined.replace(/\s+/g, ' ');
  const hits = needles.filter((n) => normalizedCombined.includes(n)).length;
  return hits >= Math.min(2, needles.length);
}

export async function implementViaStagedEdits({
  ctx,
  finding,
  option,
  baselineEvidence,
  optionSpec,
  images,
  runRoleCodex,
}) {
  const checkoutDir = path.resolve(ctx.checkout);
  const qaFeedback = String(ctx.feedback || finding.qa || '').trim();
  const optionSig = computeOptionSignature(finding, option, optionSpec);
  const stateKey = `${finding.id}::${option.id}`;
  const stateAbs = ctx.artifactsDir ? resolveWithinDir(ctx.artifactsDir, 'implement/applied-state.json') : null;
  const appliedState = stateAbs ? (await readJsonSafe(stateAbs, {})) || {} : {};
  const priorReceipt = appliedState[stateKey] || null;

  // Idempotent retry short-circuit when same option is already applied and no new QA revision feedback exists
  if (!qaFeedback && priorReceipt && priorReceipt.optionSignature === optionSig && priorReceipt.fileHashesAfter) {
    let allMatch = true;
    const entries = Object.entries(priorReceipt.fileHashesAfter);
    if (entries.length === 0) allMatch = false;
    for (const [rel, expectedHash] of entries) {
      try {
        const { absPath } = await assertSafeCheckoutFile(checkoutDir, rel);
        const curText = await fs.readFile(absPath, 'utf8');
        if (sha256Text(curText) !== expectedHash) {
          allMatch = false;
          break;
        }
      } catch {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      return {
        findingId: finding.id,
        optionId: option.id,
        summary: `Approved option "${option.title || option.id}" is already applied in checkout (idempotent retry).`,
        changedFiles: priorReceipt.changedFiles || entries.map(([rel]) => rel),
        alreadyApplied: true,
        verificationNotes: 'Verified existing checkout file hashes match prior applied receipt.',
      };
    }
  }

  const priorBranchFiles = Array.from(
    new Set(
      Object.entries(appliedState)
        .filter(([k]) => k !== stateKey)
        .flatMap(([, v]) => (Array.isArray(v?.changedFiles) ? v.changedFiles : []))
    )
  );

  const { selected: candidateFiles } = await selectCandidateFiles({
    checkoutDir,
    finding,
    option,
    optionSpec,
    runRoleCodex,
    ctx,
  });

  const keptFindings = Array.isArray(ctx.job?.findings)
    ? ctx.job.findings.filter((f) => f && f.status === 'kept' && f.id !== finding.id)
    : [];
  const beforeSnap = await snapshotCheckout(checkoutDir);
  const maxAttempts = Number(ctx.maxEditAttempts) || (typeof ctx.codexRunner === 'function' ? 1 : 2);
  let lastStageError = '';
  let codexRes = null;
  let applyResult = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const combinedFeedback = [
      qaFeedback,
      lastStageError
        ? `Previous edit proposal failed local staging validation: ${lastStageError}. Fix the exact "old" snippet/sourceHash/file and return valid edits.`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const prompt = buildEditAuthoringPrompt({
      finding,
      option,
      optionSpec,
      brief: ctx.job?.brief || baselineEvidence?.brief || '',
      candidateFiles,
      qaFeedback: combinedFeedback,
      priorBranchFiles,
      excludedSiblings: (ctx?.job?.findings || []).filter(
        (f) => f && f.status === 'kept' && f !== finding && (finding?.id == null || f.id !== finding.id),
      ),
    });

    codexRes = await runRoleCodex(ctx, {
      role: 'implement',
      prompt,
      schema: EDIT_PROPOSAL_SCHEMA,
      sandbox: 'read-only',
      images,
      validate: (data) => {
        if (!data || typeof data.summary !== 'string') {
          throw new Error('Implement Codex output missing summary');
        }
      },
    });

    const data = codexRes.data;

    // Compatibility path ONLY for legacy direct-mutating test doubles that omit `edits`
    if (typeof ctx.codexRunner === 'function' && !Array.isArray(data.edits)) {
      const afterDirect = await snapshotCheckout(checkoutDir);
      const directDiff = diffCheckoutSnapshots(beforeSnap, afterDirect);
      if (directDiff.changedFiles.length > 0) {
        return {
          findingId: finding.id,
          optionId: option.id,
          summary: data.summary,
          changedFiles: directDiff.changedFiles,
          verificationNotes: data.verificationNotes || '',
        };
      }
      throw new Error('Implement returned neither structured edits nor direct checkout file changes.');
    }

    if (!Array.isArray(data.edits) || data.edits.length === 0) {
      const corroborated =
        Boolean(data.alreadyApplied) &&
        (Boolean(priorReceipt && priorReceipt.optionSignature === optionSig) ||
          verifyOptionPresentInSources(candidateFiles, optionSpec));
      if (corroborated && !qaFeedback) {
        return {
          findingId: finding.id,
          optionId: option.id,
          summary: data.summary || 'Approved option already applied in checkout.',
          changedFiles: priorReceipt?.changedFiles || [],
          alreadyApplied: true,
          verificationNotes: data.verificationNotes || 'Verified approved option already present in checkout.',
        };
      }
      const reason = data.statusReason || data.summary || 'empty edit list';
      lastStageError = `No executable source edits were authored (${reason})`;
      if (attempt + 1 < maxAttempts) continue;
      throw new Error(
        `Implement failed for ${finding.id} (${option.id}): ${lastStageError}. Checkout was left unchanged.`
      );
    }

    try {
      applyResult = await stageAndApplyEdits({
        checkoutDir,
        edits: data.edits,
        finding,
        optionSpec,
        keptFindings,
      });
      break;
    } catch (err) {
      lastStageError = err.message;
      if (attempt + 1 >= maxAttempts) {
        throw new Error(`Failed to stage/apply authored edits for ${finding.id} (${option.id}): ${err.message}`);
      }
    }
  }

  const afterSnap = await snapshotCheckout(checkoutDir);
  const fsDiff = diffCheckoutSnapshots(beforeSnap, afterSnap);
  if (fsDiff.changedFiles.length === 0) {
    throw new Error(`Implement produced no observable filesystem changes in checkout for ${finding.id}.`);
  }

  const result = {
    findingId: finding.id,
    optionId: option.id,
    summary: codexRes.data.summary,
    changedFiles: applyResult.changedFiles,
    verificationNotes: codexRes.data.verificationNotes || `Applied ${applyResult.editCount} staged edit(s).`,
  };

  if (stateAbs) {
    await withFileLock(stateAbs, async () => {
      const latest = (await readJsonSafe(stateAbs, {})) || {};
      latest[stateKey] = {
        findingId: finding.id,
        optionId: option.id,
        optionSignature: optionSig,
        changedFiles: applyResult.changedFiles,
        fileHashesAfter: applyResult.fileHashesAfter,
        appliedAt: new Date().toISOString(),
      };
      await writeJsonAtomic(stateAbs, latest);
    });
  }

  if (ctx.artifactsDir) {
    const rev = Number(finding.revisions || 0);
    const reportAbs = resolveWithinDir(
      ctx.artifactsDir,
      `implement/${slugify(finding.id, 'finding', 48)}/${slugify(option.id, 'option', 32)}-rev-${rev}.json`
    );
    await writeJsonAtomic(reportAbs, result);
  }

  return result;
}
