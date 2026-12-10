// Site-scoped persistent sign-in policy (#133). Pure functions with no host
// dependency so Node settings, the browser lane, the store API and the client
// UI stay aligned on normalization, domain matching and profile naming.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { getPublicSuffix, getRegistrableDomain, isPublicSuffix } from './public-suffix-list.mjs';

export const BROWSER_SIGNIN_MODES = Object.freeze(['all', 'allowlist']);
export const BROWSER_SIGNIN_MATCH_MODES = Object.freeze(['subdomains', 'exact']);
export const BROWSER_SIGNIN_ISOLATIONS = Object.freeze(['isolated', 'shared']);
export const MAX_SIGNIN_SITES = 64;
export const MAX_SIGNIN_SITE_LENGTH = 253;

export { getPublicSuffix, getRegistrableDomain, isPublicSuffix };

export const KEPT_PROFILE_DIR_PATTERN = /^kept-(?:edge|chrome|custom-[a-f0-9]{24}|firefox-[a-f0-9]{16}|allowlist-(?:edge|chrome|custom-[a-f0-9]{24})|site-(?:edge|chrome|custom-[a-f0-9]{24})-[a-f0-9]{24})$/;
export const KEPT_SITE_DIR_PATTERN = /^kept-site-(edge|chrome|custom-[a-f0-9]{24})-([a-f0-9]{24})$/;
export const KEPT_ALLOWLIST_SHARED_DIR_PATTERN = /^kept-allowlist-(edge|chrome|custom-[a-f0-9]{24})$/;
export const KEPT_ALL_DIR_PATTERN = /^kept-(edge|chrome|custom-[a-f0-9]{24}|firefox-[a-f0-9]{16})$/;

const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_PATTERN = /^\d+(?:\.\d+){1,3}$/;
const HEX_OR_OCTAL_IP_PATTERN = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+))*$/i;

export function isLoopbackTestHost(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/\.$/, '');
  if (!host.endsWith('.localhost')) return false;
  const labels = host.split('.');
  return labels.length >= 2 && labels.every(label => LABEL_PATTERN.test(label));
}

// Normalize one user-entered site rule (domain or https URL) into a canonical
// lowercase ASCII hostname. Rejects bare TLDs, IPs, credentials, non-HTTPS
// public URLs and broad public suffixes.
export function normalizeSignInSite(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'invalid', message: 'Site must be a string' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: 'empty', message: 'Enter a website domain such as github.com' };
  if (trimmed.length > 2048 || /[\r\n\x00-\x1f\s]/.test(trimmed)) {
    return { ok: false, reason: 'invalid', message: 'Site domain cannot contain spaces or control characters' };
  }

  let candidate = trimmed;
  let explicitScheme = null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(candidate);
    explicitScheme = schemeMatch[1].toLowerCase();
    if (explicitScheme !== 'https' && explicitScheme !== 'http') {
      return { ok: false, reason: 'scheme', message: 'Only HTTPS website domains can keep sign-ins' };
    }
  } else {
    if (candidate.includes('@')) {
      return { ok: false, reason: 'credentials', message: 'Site domain cannot include credentials (@)' };
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) {
      return { ok: false, reason: 'scheme', message: 'Only HTTPS website domains can keep sign-ins' };
    }
    if (candidate.startsWith('*.')) {
      candidate = candidate.slice(2);
      if (!candidate || candidate.includes('*')) {
        return { ok: false, reason: 'wildcard', message: 'Enter a plain domain such as github.com without wildcards' };
      }
    } else if (candidate.includes('*')) {
      return { ok: false, reason: 'wildcard', message: 'Enter a plain domain such as github.com without wildcards' };
    }
    candidate = `https://${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'invalid', message: `Invalid website domain: ${trimmed.slice(0, 80)}` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials', message: 'Site domain cannot include credentials' };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host.length > MAX_SIGNIN_SITE_LENGTH) {
    return { ok: false, reason: 'invalid', message: `Invalid website domain: ${trimmed.slice(0, 80)}` };
  }
  if (explicitScheme === 'http' && !isLoopbackTestHost(host)) {
    return { ok: false, reason: 'scheme', message: 'Only HTTPS websites can keep sign-ins (http:// is not allowed)' };
  }
  if (parsed.port && !isLoopbackTestHost(host)) {
    return { ok: false, reason: 'port', message: 'Sign-in isolation works by domain, not port (browsers share cookies across ports on the same host); enter the domain without a port' };
  }
  if (host.includes(':') || host.startsWith('[') || IPV4_PATTERN.test(host) || HEX_OR_OCTAL_IP_PATTERN.test(host)) {
    return { ok: false, reason: 'ip', message: 'IP addresses are not supported; enter a website domain' };
  }
  const labels = host.split('.');
  if (labels.length < 2) {
    return { ok: false, reason: 'singleLabel', message: 'Enter a full domain name such as github.com' };
  }
  if (labels.some(label => !LABEL_PATTERN.test(label))) {
    return { ok: false, reason: 'invalid', message: `Invalid website domain: ${trimmed.slice(0, 80)}` };
  }
  const tld = labels.at(-1);
  if (!/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld)) {
    return { ok: false, reason: 'invalid', message: `Invalid top-level domain: ${trimmed.slice(0, 80)}` };
  }
  if (isPublicSuffix(host)) {
    return { ok: false, reason: 'publicSuffix', message: `Specify a concrete site instead of a public suffix (${host})` };
  }
  return { ok: true, site: host };
}

export function normalizeSignInSites(input = []) {
  if (!Array.isArray(input)) throw new Error('browserSignInSites must be an array of website domains');
  if (input.length > MAX_SIGNIN_SITES) {
    throw new Error(`browserSignInSites allows at most ${MAX_SIGNIN_SITES} sites`);
  }
  const seen = new Set();
  const normalized = [];
  for (const raw of input) {
    const res = normalizeSignInSite(raw);
    if (!res.ok) throw new Error(`browserSignInSites: ${res.message}`);
    if (!seen.has(res.site)) {
      seen.add(res.site);
      normalized.push(res.site);
    }
  }
  return Object.freeze(normalized);
}

export function repairSignInSites(input) {
  if (!Array.isArray(input)) return { value: [], dropped: [input], invalidType: true };
  const seen = new Set();
  const kept = [];
  const dropped = [];
  for (const item of input) {
    const res = normalizeSignInSite(item);
    if (!res.ok || kept.length >= MAX_SIGNIN_SITES) {
      dropped.push(item);
      continue;
    }
    if (!seen.has(res.site)) {
      seen.add(res.site);
      kept.push(res.site);
    }
  }
  return { value: kept, dropped, invalidType: false };
}

export function parseSignInSitesInput(text) {
  const parts = String(text ?? '')
    .split(/[\s,;，；、]+/)
    .map(part => part.trim())
    .filter(Boolean);
  const sites = [];
  const invalid = [];
  const seen = new Set();
  for (const part of parts) {
    const res = normalizeSignInSite(part);
    if (res.ok) {
      if (!seen.has(res.site)) {
        seen.add(res.site);
        sites.push(res.site);
      }
    } else {
      invalid.push({ input: part, reason: res.reason, message: res.message });
    }
  }
  return { sites, invalid };
}

export function parseSignInSitesEnv(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  try {
    const trimmed = String(raw).trim();
    const list = trimmed.startsWith('[') ? JSON.parse(trimmed) : trimmed.split(/[\s,;]+/).filter(Boolean);
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const out = [];
    for (const item of list) {
      const res = normalizeSignInSite(item);
      if (res.ok && !seen.has(res.site) && out.length < MAX_SIGNIN_SITES) {
        seen.add(res.site);
        out.push(res.site);
      }
    }
    return out;
  } catch {
    return [];
  }
}

// Resolve which allowlisted site rule owns `rawUrl`, if any.
// Public domains require https:; only *.localhost permits http: for local dev/testing.
// Under 'subdomains', the longest (most-specific) matching rule wins so a more
// specific site (e.g. admin.example.com) stays isolated from its parent (example.com).
export function matchSignInSite(rawUrl, { sites = [], match = 'subdomains' } = {}) {
  if (!rawUrl || !Array.isArray(sites) || !sites.length) return null;
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return null;
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== 'https:' && !(protocol === 'http:' && isLoopbackTestHost(host))) {
    return null;
  }
  const matchMode = match === 'exact' ? 'exact' : 'subdomains';
  if (matchMode === 'exact') {
    for (const site of sites) {
      if (host === site) return site;
    }
    return null;
  }
  let best = null;
  for (const site of sites) {
    if (host === site || host.endsWith('.' + site)) {
      if (!best || site.length > best.length) best = site;
    }
  }
  return best;
}

// Check whether a top-level or subframe Document navigation to `rawUrl` is
// permitted inside the isolated persistent profile dedicated to `site`.
export function isUrlAllowedInSiteScope(rawUrl, { site, sites = [], match = 'subdomains' } = {}) {
  if (!site) return { allowed: true, matchedSite: null };
  const text = String(rawUrl ?? '').trim();
  if (/^about:(?:blank|srcdoc)$/i.test(text)) return { allowed: true, matchedSite: site };
  const effectiveSites = Array.isArray(sites) && sites.length
    ? (sites.includes(site) ? sites : [...sites, site])
    : [site];
  const matched = matchSignInSite(text, { sites: effectiveSites, match });
  if (matched === site) return { allowed: true, matchedSite: site };
  return { allowed: false, matchedSite: matched };
}

// Check whether a non-Document subresource request (fetch, XHR, script, img,
// WebSocket, etc.) inside `site`'s isolated persistent profile must be blocked
// to prevent cookie leakage or cross-site credential reuse.
// Classifies by domain (not by resource MIME type):
// 1. Blocks out-of-scope requests on the same registrable domain / cookie
//    boundary as `site` (e.g. sub.site-a.localhost in exact mode, a cleartext
//    http:// downgrade, or an isolated sibling/child site rule).
// 2. Blocks requests targeting any OTHER allowlisted site rule.
// 3. Allows non-Document subresources on unrelated other registrable domains
//    (such as CDNs or third-party endpoints that share neither cookie scope
//    nor allowlist membership with `site`).
export function shouldBlockSubresourceInSiteScope(rawUrl, { site, sites = [], match = 'subdomains' } = {}) {
  if (!site || !rawUrl) return { blocked: false, matchedSite: null };
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return { blocked: false, matchedSite: null };
  }
  const proto = parsed.protocol.toLowerCase();
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(proto)) return { blocked: false, matchedSite: null };
  const normalizedUrl = proto === 'ws:' ? 'http://' + parsed.host + parsed.pathname
    : proto === 'wss:' ? 'https://' + parsed.host + parsed.pathname
      : parsed.href;
  const scope = isUrlAllowedInSiteScope(normalizedUrl, { site, sites, match });
  if (scope.allowed) return { blocked: false, matchedSite: site };
  if (scope.matchedSite && scope.matchedSite !== site) {
    return { blocked: true, matchedSite: scope.matchedSite, reason: 'otherSite' };
  }
  const reqHost = parsed.hostname.toLowerCase().replace(/\.$/, '');
  const siteLower = String(site).toLowerCase().replace(/\.$/, '');
  if (!reqHost) return { blocked: false, matchedSite: null };
  const reqReg = getRegistrableDomain(reqHost);
  const siteReg = getRegistrableDomain(siteLower);
  const sameCookieBoundary = reqHost === siteLower
    || reqHost.endsWith('.' + siteLower)
    || siteLower.endsWith('.' + reqHost)
    || (Boolean(reqReg) && reqReg === siteReg);
  if (sameCookieBoundary) {
    return { blocked: true, matchedSite: null, reason: 'cookieScope' };
  }
  return { blocked: false, matchedSite: null };
}

// Check whether a top-level or subframe Document navigation to `rawUrl` is
// permitted inside the shared allowlist persistent profile (#142).
export function isUrlAllowedInSharedAllowlist(rawUrl, { sites = [], match = 'subdomains' } = {}) {
  const text = String(rawUrl ?? '').trim();
  if (/^about:(?:blank|srcdoc)$/i.test(text)) return { allowed: true, matchedSite: null };
  if (!Array.isArray(sites) || !sites.length) return { allowed: false, matchedSite: null };
  const matched = matchSignInSite(text, { sites, match });
  if (matched) return { allowed: true, matchedSite: matched };
  return { allowed: false, matchedSite: null };
}

// Normalize and deduplicate a list of hostnames that have ever been authorized
// in a shared allowlist persistent profile.
export function mergeAuthorizedSiteHistory(...lists) {
  const merged = new Set();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const host = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '');
      if (host) merged.add(host);
    }
  }
  return [...merged].sort();
}

// Check whether a non-Document subresource request inside the shared allowlist
// persistent profile must be blocked: allows currently allowlisted sites and
// unrelated external CDNs, while blocking out-of-scope requests sharing a
// cookie boundary with ANY current OR previously authorized site in this shared
// profile (so shrinking the allowlist or switching subdomains->exact can never
// leak residual cookies via subresources).
export function shouldBlockSubresourceInSharedAllowlist(
  rawUrl,
  { sites = [], match = 'subdomains', historicalSites = [], unknownHistory = false } = {}
) {
  if (!rawUrl || !Array.isArray(sites) || !sites.length) return { blocked: false, matchedSite: null };
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    return { blocked: false, matchedSite: null };
  }
  const proto = parsed.protocol.toLowerCase();
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(proto)) return { blocked: false, matchedSite: null };
  const normalizedUrl = proto === 'ws:' ? 'http://' + parsed.host + parsed.pathname
    : proto === 'wss:' ? 'https://' + parsed.host + parsed.pathname
      : parsed.href;
  const scope = isUrlAllowedInSharedAllowlist(normalizedUrl, { sites, match });
  if (scope.allowed) return { blocked: false, matchedSite: scope.matchedSite };
  if (unknownHistory) {
    return { blocked: true, matchedSite: null, reason: 'unknownHistory' };
  }
  const reqHost = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!reqHost) return { blocked: false, matchedSite: null };
  const reqReg = getRegistrableDomain(reqHost);
  const currentSet = new Set(sites.map(s => String(s).toLowerCase().replace(/\.$/, '')).filter(Boolean));
  const checkDomains = mergeAuthorizedSiteHistory(sites, historicalSites);
  for (const siteLower of checkDomains) {
    const siteReg = getRegistrableDomain(siteLower);
    const sameCookieBoundary = reqHost === siteLower
      || reqHost.endsWith('.' + siteLower)
      || siteLower.endsWith('.' + reqHost)
      || (Boolean(reqReg) && reqReg === siteReg);
    if (sameCookieBoundary) {
      return {
        blocked: true,
        matchedSite: null,
        reason: currentSet.has(siteLower) ? 'cookieScope' : 'removedSiteCookieScope',
      };
    }
  }
  return { blocked: false, matchedSite: null };
}

// Origin-only safe target description (never leaks pathname, query, or hash).
export function safeDisplayOrigin(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return `${parsed.protocol}//`;
  } catch {
    return 'that address';
  }
}

// Bare lowercase hostname for copy-pasteable Settings guidance (never leaks
// scheme, port, credentials, path, query, or OAuth tokens).
export function safeDisplayHost(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  try {
    const parsed = new URL(text);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.hostname.toLowerCase().replace(/\.$/, '');
    }
    return '';
  } catch {
    return '';
  }
}

export function browserProfileTag(executableKey, executablePath = '') {
  if (executableKey === 'custom') {
    const identity = path.resolve(String(executablePath || '')).toLowerCase();
    return 'custom-' + createHash('sha256').update(identity).digest('hex').slice(0, 24);
  }
  return String(executableKey || 'edge');
}

export function siteProfileDirName(executableKey, executablePath, site) {
  const tag = browserProfileTag(executableKey, executablePath);
  const siteHash = createHash('sha256').update(String(site).toLowerCase()).digest('hex').slice(0, 24);
  return `kept-site-${tag}-${siteHash}`;
}

export function allowlistSharedProfileDirName(executableKey, executablePath) {
  const tag = browserProfileTag(executableKey, executablePath);
  return `kept-allowlist-${tag}`;
}

export function sitePolicyFingerprint({ site = null, sites = [], match = 'subdomains', isolation = 'isolated' } = {}) {
  const matchMode = match === 'exact' ? 'exact' : 'subdomains';
  const isoMode = isolation === 'shared' ? 'shared' : 'isolated';
  const canonicalSites = [...new Set((sites ?? []).map(s => String(s).toLowerCase()))].sort();
  if (isoMode === 'shared') {
    return JSON.stringify({ version: 2, isolation: 'shared', matchMode, sites: canonicalSites });
  }
  // Include full canonical allowlist because shouldBlockSubresourceInSiteScope
  // blocks subresources targeting ANY other allowlisted site, not only subdomains.
  return JSON.stringify({ version: 2, isolation: 'isolated', site, matchMode, sites: canonicalSites });
}

// Single source of truth for the effective runtime sign-in policy shared by
// toolSelectionKey (settings.mjs) and signInRoute (dsh-plugin.mjs).
// Only when both browserEnabled and browserSignIn are on does mode matter, and
// only in allowlist mode do match, isolation and sites affect the running bridge.
export function effectiveSignInPolicy(settings = {}) {
  const enabled = Boolean(settings?.browserEnabled !== false && settings?.browserSignIn);
  if (!enabled) return { enabled: false, mode: 'off', match: 'subdomains', isolation: 'isolated', sites: [] };
  const mode = settings.browserSignInMode === 'allowlist' ? 'allowlist' : 'all';
  if (mode !== 'allowlist') return { enabled: true, mode: 'all', match: 'subdomains', isolation: 'isolated', sites: [] };
  const match = settings.browserSignInMatch === 'exact' ? 'exact' : 'subdomains';
  const isolation = settings.browserSignInIsolation === 'shared' ? 'shared' : 'isolated';
  const sites = Array.isArray(settings.browserSignInSites) ? [...settings.browserSignInSites] : [];
  return { enabled: true, mode: 'allowlist', match, isolation, sites };
}

export function effectiveSignInPolicyKey(settings = {}) {
  const p = effectiveSignInPolicy(settings);
  return JSON.stringify([p.enabled, p.mode, p.match, p.isolation, p.sites]);
}

export function isSignInPolicyTightening(prev, next) {
  if (!prev || !next) return false;
  const a = effectiveSignInPolicy(prev);
  const b = effectiveSignInPolicy(next);
  if (!a.enabled) return false;
  if (!b.enabled) return true;
  if (a.mode === 'all' && b.mode === 'allowlist') return true;
  if (a.mode === 'allowlist' && b.mode === 'allowlist') {
    if (a.match === 'subdomains' && b.match === 'exact') return true;
    if (a.isolation === 'shared' && b.isolation === 'isolated') return true;
    const nextSites = new Set(b.sites);
    if (a.sites.some(site => !nextSites.has(site))) return true;
  }
  return false;
}
