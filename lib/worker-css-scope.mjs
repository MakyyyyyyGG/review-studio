import path from 'node:path';
import postcss from 'postcss';

const STYLE_EXTS = new Set(['.css', '.scss', '.sass', '.less']);
const MARKUP_EXTS = new Set(['.html', '.htm', '.vue', '.svelte', '.astro']);
const CONTAINER_AT_RULES = new Set(['media', 'supports', 'container', 'layer', 'document']);
const GLOBAL_SUBJECT_TAGS = new Set(['html', 'body', '*']);
const GENERIC_CONTAINER_TAGS = new Set(['html', 'body', 'main', 'div', 'section', 'article', 'span', '*']);

export function splitSelectorList(selectorText) {
  const result = [];
  let current = '';
  let paren = 0;
  let bracket = 0;
  let quote = null;

  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i];
    if (quote) {
      current += ch;
      if (ch === '\\' && i + 1 < selectorText.length) {
        i += 1;
        current += selectorText[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '(') {
      paren += 1;
      current += ch;
    } else if (ch === ')') {
      paren = Math.max(0, paren - 1);
      current += ch;
    } else if (ch === '[') {
      bracket += 1;
      current += ch;
    } else if (ch === ']') {
      bracket = Math.max(0, bracket - 1);
      current += ch;
    } else if (ch === ',' && paren === 0 && bracket === 0) {
      const trimmed = current.trim();
      if (trimmed) result.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) result.push(tail);
  return result;
}

function stripPseudosFromCompound(raw) {
  let out = '';
  let i = 0;
  let bracket = 0;
  let quote = null;

  while (i < raw.length) {
    const ch = raw[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
        out += raw[i];
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracket += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracket = Math.max(0, bracket - 1);
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ':' && bracket === 0) {
      i += 1;
      if (raw[i] === ':') i += 1;
      while (i < raw.length && /[a-zA-Z0-9_-]/.test(raw[i])) i += 1;
      if (raw[i] === '(') {
        let depth = 1;
        i += 1;
        let pQuote = null;
        while (i < raw.length && depth > 0) {
          const pc = raw[i];
          if (pQuote) {
            if (pc === '\\' && i + 1 < raw.length) i += 1;
            else if (pc === pQuote) pQuote = null;
          } else if (pc === '"' || pc === "'") {
            pQuote = pc;
          } else if (pc === '(') {
            depth += 1;
          } else if (pc === ')') {
            depth -= 1;
          }
          i += 1;
        }
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out.trim();
}

function parseCompound(raw) {
  const trimmed = raw.trim();
  const isRootPseudo = /(?:^|[^a-zA-Z0-9_-]):root(?![a-zA-Z0-9_-])/i.test(trimmed);
  const base = stripPseudosFromCompound(trimmed);

  let tag = null;
  let id = null;
  const classes = new Set();
  const attrs = new Set();

  let i = 0;
  if (base[0] === '*') {
    tag = '*';
    i = 1;
  } else {
    const tagMatch = base.match(/^[a-zA-Z][a-zA-Z0-9_-]*/);
    if (tagMatch) {
      tag = tagMatch[0].toLowerCase();
      i = tagMatch[0].length;
    }
  }

  while (i < base.length) {
    const ch = base[i];
    if (ch === '#') {
      const m = base.slice(i + 1).match(/^[a-zA-Z0-9_-]+/);
      if (m) {
        id = m[0];
        i += 1 + m[0].length;
        continue;
      }
    } else if (ch === '.') {
      const m = base.slice(i + 1).match(/^[a-zA-Z0-9_-]+/);
      if (m) {
        classes.add(m[0]);
        i += 1 + m[0].length;
        continue;
      }
    } else if (ch === '[') {
      const end = base.indexOf(']', i + 1);
      if (end > i) {
        attrs.add(base.slice(i, end + 1).replace(/\s+/g, ' ').trim());
        i = end + 1;
        continue;
      }
    }
    i += 1;
  }

  return { raw: trimmed, base, tag, id, classes, attrs, isRootPseudo };
}

export function parseComplexSelector(selector) {
  const s = String(selector || '').trim();
  if (!s) return [];

  const tokens = [];
  let buf = '';
  let nextCombinator = '';
  let paren = 0;
  let bracket = 0;
  let quote = null;

  const flush = () => {
    const raw = buf.trim();
    if (raw) {
      tokens.push({ combinator: nextCombinator, parsed: parseCompound(raw) });
    }
    buf = '';
  };

  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        i += 1;
        buf += s[i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '(') {
      paren += 1;
      buf += ch;
      continue;
    }
    if (ch === ')') {
      paren = Math.max(0, paren - 1);
      buf += ch;
      continue;
    }
    if (ch === '[') {
      bracket += 1;
      buf += ch;
      continue;
    }
    if (ch === ']') {
      bracket = Math.max(0, bracket - 1);
      buf += ch;
      continue;
    }
    if (paren === 0 && bracket === 0) {
      if (ch === '>' || ch === '+' || ch === '~') {
        flush();
        nextCombinator = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (buf.trim()) {
          flush();
          nextCombinator = ' ';
        }
        continue;
      }
    }
    buf += ch;
  }
  flush();
  return tokens;
}

function isGlobalOrTooGenericAnchor(tokens) {
  if (!tokens || tokens.length === 0) return true;
  const last = tokens[tokens.length - 1].parsed;
  if (last.isRootPseudo) return true;
  const hasSpecific = Boolean(last.id || last.classes.size > 0 || last.attrs.size > 0);
  if (!hasSpecific && (!last.tag || GENERIC_CONTAINER_TAGS.has(last.tag))) {
    return true;
  }
  return false;
}

function compoundMatchesAnchor(cand, anchor) {
  if (anchor.id && cand.id !== anchor.id) return false;
  for (const cls of anchor.classes) {
    if (!cand.classes.has(cls)) return false;
  }
  for (const attr of anchor.attrs) {
    if (!cand.attrs.has(attr)) return false;
  }
  const anchorHasIdentity = Boolean(anchor.id || anchor.classes.size > 0 || anchor.attrs.size > 0);
  if (anchor.tag && cand.tag) {
    if (cand.tag !== anchor.tag) return false;
  } else if (anchor.tag && !cand.tag) {
    if (!anchorHasIdentity) return false;
  }
  return anchorHasIdentity || Boolean(anchor.tag);
}

function combinatorCompatible(candComb, anchorComb) {
  if (anchorComb === '>') return candComb === '>';
  if (anchorComb === ' ') return candComb === ' ' || candComb === '>';
  return candComb === anchorComb;
}

function selectorMatchesAnchorChain(candTokens, anchorTokens) {
  if (!candTokens.length || !anchorTokens.length) return false;
  const subject = candTokens[candTokens.length - 1].parsed;
  if (subject.isRootPseudo) return false;
  if (
    !subject.id &&
    subject.classes.size === 0 &&
    subject.attrs.size === 0 &&
    subject.tag &&
    GLOBAL_SUBJECT_TAGS.has(subject.tag)
  ) {
    return false;
  }

  for (let start = 0; start <= candTokens.length - anchorTokens.length; start += 1) {
    let matched = true;
    for (let j = 0; j < anchorTokens.length; j += 1) {
      const cTok = candTokens[start + j];
      const aTok = anchorTokens[j];
      if (j > 0 && !combinatorCompatible(cTok.combinator, aTok.combinator)) {
        matched = false;
        break;
      }
      if (!compoundMatchesAnchor(cTok.parsed, aTok.parsed)) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    const endIdx = start + anchorTokens.length - 1;
    if (endIdx === candTokens.length - 1) {
      return true;
    }
    // Must strictly descend into the matched target; + or ~ escapes to a sibling!
    const nextComb = candTokens[endIdx + 1].combinator;
    if (nextComb === ' ' || nextComb === '>') {
      return true;
    }
  }
  return false;
}

function extractApprovedAnchors({ finding, optionSpec }) {
  const rawTargets = [];
  if (optionSpec?.targetSelector) rawTargets.push(optionSpec.targetSelector);
  if (finding?.targetSelector && finding.targetSelector !== optionSpec?.targetSelector) {
    rawTargets.push(finding.targetSelector);
  }

  const anchors = [];
  const seen = new Set();
  const addAnchor = (sel) => {
    for (const part of splitSelectorList(sel)) {
      const tokens = parseComplexSelector(part);
      if (tokens.length === 0 || isGlobalOrTooGenericAnchor(tokens)) continue;
      const key = tokens.map((t) => `${t.combinator}${t.parsed.base}`).join('|');
      if (!seen.has(key)) {
        seen.add(key);
        anchors.push({ raw: part, tokens });
      }
    }
  };

  for (const t of rawTargets) addAnchor(t);

  const approvedKeyframes = new Set();
  if (optionSpec?.css && optionSpec.css.trim()) {
    try {
      const root = postcss.parse(optionSpec.css);
      root.walkAtRules((at) => {
        if (at.name.toLowerCase().endsWith('keyframes') && at.params.trim()) {
          approvedKeyframes.add(at.params.trim());
        }
      });
      root.walkRules((rule) => {
        if (rule.parent?.type === 'atrule' && rule.parent.name.toLowerCase().endsWith('keyframes')) return;
        addAnchor(rule.selector);
      });
    } catch {
      // Ignore unparseable preview CSS; explicit targetSelector anchors still apply
    }
  }

  return { anchors, approvedKeyframes };
}

function normalizeAtContext(node) {
  const parts = [];
  let cur = node.parent;
  while (cur && cur.type !== 'root') {
    if (cur.type === 'atrule') {
      const name = cur.name.toLowerCase();
      if (name.endsWith('keyframes')) return null;
      parts.unshift(`@${name} ${String(cur.params || '').replace(/\s+/g, ' ').trim()}`);
    }
    cur = cur.parent;
  }
  return parts.join(' > ');
}

function extractCssModel(cssText, label) {
  let root;
  try {
    root = postcss.parse(cssText || '');
  } catch (err) {
    throw new Error(`Invalid CSS syntax in "${label}": ${err.message}`);
  }

  const rules = new Map();
  const keyframes = new Map();
  const globalAtRules = new Set();

  root.walkAtRules((at) => {
    const name = at.name.toLowerCase();
    if (CONTAINER_AT_RULES.has(name)) return;
    if (name.endsWith('keyframes')) {
      const kfName = String(at.params || '').trim();
      keyframes.set(kfName, at.toString().replace(/\s+/g, ' ').trim());
      return;
    }
    globalAtRules.add(`@${name} ${String(at.params || '').replace(/\s+/g, ' ').trim()}`);
  });

  root.walkRules((rule) => {
    const atContext = normalizeAtContext(rule);
    if (atContext === null) return;
    const decls = [];
    rule.each((child) => {
      if (child.type === 'decl') {
        const val = String(child.value || '').replace(/\s+/g, ' ').trim();
        decls.push(`${child.prop.toLowerCase()}:${val}${child.important ? '!important' : ''}`);
      }
    });
    const declKey = decls.join(';');
    for (const sel of splitSelectorList(rule.selector)) {
      const normSel = sel.replace(/\s+/g, ' ').trim();
      const mapKey = `${atContext}||${normSel}`;
      const list = rules.get(mapKey) || [];
      list.push(declKey);
      rules.set(mapKey, list);
    }
  });

  return { rules, keyframes, globalAtRules };
}

function multisetDiffKeys(origMap, stagedMap) {
  const changed = [];
  const allKeys = new Set([...origMap.keys(), ...stagedMap.keys()]);
  for (const key of allKeys) {
    const a = (origMap.get(key) || []).slice().sort();
    const b = (stagedMap.get(key) || []).slice().sort();
    if (a.length !== b.length || a.some((v, idx) => v !== b[idx])) {
      changed.push(key);
    }
  }
  return changed;
}

function extractInlineStyles(markup) {
  const blocks = [];
  const stripped = String(markup || '').replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_m, attrs, body) => {
    blocks.push(body);
    return `<style${attrs}>__STYLE_BLOCK__</style>`;
  });
  return { stripped, css: blocks.join('\n') };
}

export function validateStyleOnlyCssScope({
  relPath,
  originalText,
  stagedText,
  finding = null,
  optionSpec = null,
  keptFindings = [],
}) {
  if (optionSpec?.replaceMode !== 'styleOnly') return;

  const ext = path.posix.extname(relPath).toLowerCase();
  let origCss = originalText;
  let stagedCss = stagedText;

  if (MARKUP_EXTS.has(ext)) {
    const origInline = extractInlineStyles(originalText);
    const stagedInline = extractInlineStyles(stagedText);
    if (origInline.stripped !== stagedInline.stripped) {
      throw new Error(
        `styleOnly option attempted to modify non-style markup/copy in "${relPath}". Restrict styleOnly edits strictly to CSS or <style> blocks.`
      );
    }
    origCss = origInline.css;
    stagedCss = stagedInline.css;
  } else if (!STYLE_EXTS.has(ext)) {
    throw new Error(
      `styleOnly option attempted to modify non-stylesheet file "${relPath}". Restrict styleOnly edits strictly to CSS or <style> blocks.`
    );
  }

  const { anchors, approvedKeyframes } = extractApprovedAnchors({ finding, optionSpec });
  if (anchors.length === 0) {
    throw new Error(
      `Cannot verify styleOnly CSS scope for "${relPath}": approved target selector is missing or too generic.`
    );
  }

  const origModel = extractCssModel(origCss, `${relPath} (original)`);
  const stagedModel = extractCssModel(stagedCss, `${relPath} (staged)`);

  const violations = [];

  for (const gAt of stagedModel.globalAtRules) {
    if (!origModel.globalAtRules.has(gAt)) {
      violations.push(`disallowed global at-rule "${gAt}"`);
    }
  }
  for (const gAt of origModel.globalAtRules) {
    if (!stagedModel.globalAtRules.has(gAt)) {
      violations.push(`disallowed removal of global at-rule "${gAt}"`);
    }
  }

  const changedRuleKeys = multisetDiffKeys(origModel.rules, stagedModel.rules);
  const referencedKeyframes = new Set(approvedKeyframes);

  for (const mapKey of changedRuleKeys) {
    const [atContext, selector] = mapKey.split('||');
    const tokens = parseComplexSelector(selector);
    const allowed = anchors.some((a) => selectorMatchesAnchorChain(tokens, a.tokens));
    if (!allowed) {
      const ctxPrefix = atContext ? `${atContext} -> ` : '';
      violations.push(`${ctxPrefix}${selector}`);
    } else {
      const stagedDecls = (stagedModel.rules.get(mapKey) || []).join(';');
      for (const m of stagedDecls.matchAll(/animation(?:-name)?\s*:\s*([^;]+)/gi)) {
        for (const tok of m[1].split(/[\s,]+/)) {
          if (tok && !/^(?:none|infinite|linear|ease|ease-in|ease-out|ease-in-out|both|forwards|backwards|alternate|normal|running|paused|[\d.]+m?s|\d+)$/i.test(tok)) {
            referencedKeyframes.add(tok);
          }
        }
      }
    }
  }

  const allKfNames = new Set([...origModel.keyframes.keys(), ...stagedModel.keyframes.keys()]);
  for (const kfName of allKfNames) {
    if (origModel.keyframes.get(kfName) !== stagedModel.keyframes.get(kfName)) {
      if (!referencedKeyframes.has(kfName)) {
        violations.push(`@keyframes ${kfName}`);
      }
    }
  }

  if (violations.length > 0) {
    const targetDesc = optionSpec?.targetSelector || finding?.targetSelector || anchors[0].raw;
    const keptMatch = (keptFindings || []).find((kf) => {
      const sel = String(kf?.targetSelector || '').trim();
      return sel && violations.some((v) => v.includes(sel));
    });
    const keptNote = keptMatch
      ? ` Touched kept sibling "${keptMatch.section || keptMatch.targetSelector}"; kept items must never be modified—if prior branch drift already touched it, rerun from a clean isolated baseline rather than editing the original repository.`
      : '';
    throw new Error(
      `styleOnly CSS scope violation in "${relPath}": disallowed rule(s) [${violations.slice(0, 5).join(', ')}] fall outside approved target "${targetDesc}". Permit only the approved target selector or its actual descendants (never :has() ancestors, siblings, or global rules).${keptNote}`
    );
  }
}
