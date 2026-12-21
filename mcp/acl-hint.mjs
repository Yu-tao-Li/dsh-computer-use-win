// Zero-dependency NTFS ACL rule-hint sanitizer, parser, and localized formatter.
// Shared across mcp/diagnostics.mjs, mcp/doctor.mjs, mcp/dsh-plugin.mjs, and mcp/settings-web.mjs.

const ACL_CTRL_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~])?|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ACL_WELL_KNOWN_PRINCIPALS = new Set([
  'Everyone', 'Network', 'Interactive', 'Service', 'Anonymous',
  'Authenticated Users', 'BUILTIN\\Users', 'BUILTIN\\Guests',
]);
const ACL_BRACKET_MARKERS = new Set([
  'local group: CodexSandboxUsers',
  'local group SID',
  'account SID',
  'unresolved SID',
  'unverified SID',
]);
const ACL_SAFE_TARGET_RE = /^(?:root|ancestor|browser-host|browser-extension|browser-extension-firefox)(?:\\[A-Za-z0-9._-]{1,64}){0,4}$/i;
const ACL_SAFE_RIGHTS_RE = /^[A-Za-z0-9,\s]{1,96}$/;
const ACL_SAFE_SID_RE = /^S-1-[0-9-]{1,80}$/;

function sanitizeAclTarget(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/[.)]+$/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes(':')) return '';
  return ACL_SAFE_TARGET_RE.test(cleaned) ? cleaned.slice(0, 64) : '';
}

function sanitizeAclRights(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  return ACL_SAFE_RIGHTS_RE.test(cleaned) ? cleaned.slice(0, 96) : '';
}

function matchAllowlistedAclTag(wellKnownName, bracketTag) {
  if (typeof bracketTag === 'string') {
    const trimmed = bracketTag.trim();
    for (const marker of ACL_BRACKET_MARKERS) {
      if (marker.toLowerCase() === trimmed.toLowerCase()) {
        return { sidMarker: `[${marker}]`, principal: marker, unresolvedSid: marker === 'unresolved SID' };
      }
    }
  }
  if (typeof wellKnownName === 'string') {
    const trimmed = wellKnownName.trim();
    for (const name of ACL_WELL_KNOWN_PRINCIPALS) {
      if (name.toLowerCase() === trimmed.toLowerCase()) {
        return { sidMarker: `(${name})`, principal: name, unresolvedSid: false };
      }
    }
  }
  return { sidMarker: '', principal: '', unresolvedSid: false };
}

export function sanitizeAclRuleHint(raw, { includeRawSid = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = raw.kind === 'allow_rule' || raw.kind === 'owner' || raw.kind === 'reparse_point' ? raw.kind : null;
  if (!kind) return null;
  const target = sanitizeAclTarget(raw.target) || 'root';
  if (kind === 'reparse_point') {
    return { kind: 'reparse_point', target };
  }
  const rawMarker = typeof raw.sidMarker === 'string' ? raw.sidMarker.trim() : '';
  const rawPrincipal = typeof raw.principal === 'string' ? raw.principal.trim() : '';
  let wellKnown = '';
  let bracket = '';
  if (rawMarker.startsWith('[') && rawMarker.endsWith(']')) bracket = rawMarker.slice(1, -1);
  else if (rawMarker.startsWith('(') && rawMarker.endsWith(')')) wellKnown = rawMarker.slice(1, -1);
  else if (rawPrincipal) {
    if (ACL_WELL_KNOWN_PRINCIPALS.has(rawPrincipal)) wellKnown = rawPrincipal;
    else bracket = rawPrincipal;
  }
  const tag = matchAllowlistedAclTag(wellKnown, bracket);
  const rawSid = includeRawSid && typeof raw.sid === 'string' && ACL_SAFE_SID_RE.test(raw.sid.trim()) ? raw.sid.trim() : '';
  const unresolvedSid = Boolean(raw.unresolvedSid === true || tag.unresolvedSid);
  if (kind === 'owner') {
    if (!tag.principal && !rawSid) return null;
    return {
      kind: 'owner',
      target,
      ...(rawSid ? { sid: rawSid } : {}),
      ...(tag.sidMarker ? { sidMarker: tag.sidMarker } : {}),
      ...(tag.principal ? { principal: tag.principal } : {}),
      unresolvedSid,
    };
  }
  const ruleSource = raw.ruleSource === 'inherited' || raw.ruleSource === 'explicit' ? raw.ruleSource : null;
  if (!ruleSource) return null;
  const rights = sanitizeAclRights(raw.rights);
  if (!tag.principal && !rawSid && !rights) return null;
  return {
    kind: 'allow_rule',
    ruleSource,
    target,
    ...(rawSid ? { sid: rawSid } : {}),
    ...(tag.sidMarker ? { sidMarker: tag.sidMarker } : {}),
    ...(tag.principal ? { principal: tag.principal } : {}),
    ...(rights ? { rights } : {}),
    unresolvedSid,
  };
}

export function parseSanitizedAclRuleHint(text, { includeRawSid = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const line = text.replace(ACL_CTRL_RE, '').split(/\r?\n/)[0]?.trim() || '';
  if (!line) return null;
  const allowMatch = /Check\s+(explicit|inherited)\s+Allow\s+rule\s+on\s+([^\s]+)\s+for\s+(S-1-[0-9-]+)(?:\s+\(([^)]+)\)|\s+\[([^\]]+)\])?(?:\s*\(([^)]+)\))?/i.exec(line);
  if (allowMatch) {
    const [, rawSource, rawTarget, sid, wellKnownName, bracketTag, rawRights] = allowMatch;
    let tag = matchAllowlistedAclTag(wellKnownName, bracketTag);
    let effectiveRights = rawRights || '';
    if (!effectiveRights && !bracketTag && wellKnownName && !tag.principal) {
      effectiveRights = wellKnownName;
      tag = { sidMarker: '', principal: '', unresolvedSid: false };
    }
    const effectivePrincipal = tag.principal || (tag.unresolvedSid ? 'unresolved SID' : (includeRawSid ? '' : 'account SID'));
    return sanitizeAclRuleHint({
      kind: 'allow_rule',
      ruleSource: rawSource.toLowerCase(),
      target: sanitizeAclTarget(rawTarget) || 'root',
      ...(includeRawSid ? { sid } : {}),
      ...(tag.sidMarker ? { sidMarker: tag.sidMarker } : {}),
      ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
      rights: sanitizeAclRights(effectiveRights),
      unresolvedSid: tag.unresolvedSid || /unresolved\s+sid/i.test(bracketTag || ''),
    }, { includeRawSid });
  }
  const ownerMatch = /Check\s+owner\s+on\s+([^\s]+)\s+\((S-1-[0-9-]+)(?:\s+\(([^)]+)\)|\s+\[([^\]]+)\])?\)/i.exec(line);
  if (ownerMatch) {
    const [, rawTarget, sid, wellKnownName, bracketTag] = ownerMatch;
    const tag = matchAllowlistedAclTag(wellKnownName, bracketTag);
    const effectivePrincipal = tag.principal || (includeRawSid ? '' : 'account SID');
    return sanitizeAclRuleHint({
      kind: 'owner',
      target: sanitizeAclTarget(rawTarget) || 'root',
      ...(includeRawSid ? { sid } : {}),
      ...(tag.sidMarker ? { sidMarker: tag.sidMarker } : {}),
      ...(effectivePrincipal ? { principal: effectivePrincipal } : {}),
      unresolvedSid: tag.unresolvedSid || /unresolved\s+sid/i.test(bracketTag || ''),
    }, { includeRawSid });
  }
  const reparseMatch = /Reparse\s+point\s+is\s+not\s+allowed\s+on\s+(ancestor|root|browser-host(?:\\[^\s.]+)?|browser-extension(?:-firefox)?(?:\\[^\s.]+)?)/i.exec(line);
  if (reparseMatch) {
    return sanitizeAclRuleHint({
      kind: 'reparse_point',
      target: sanitizeAclTarget(reparseMatch[1]) || 'root',
    }, { includeRawSid: false });
  }
  return null;
}

export function formatAclPrincipalLabel(ruleHint, { isEn = false } = {}) {
  if (!ruleHint || typeof ruleHint !== 'object') return '';
  if (ruleHint.sid) {
    return ruleHint.sidMarker ? `${ruleHint.sid} ${ruleHint.sidMarker}` : ruleHint.sid;
  }
  const p = typeof ruleHint.principal === 'string' ? ruleHint.principal : '';
  if (p === 'local group: CodexSandboxUsers') return isEn ? 'local group CodexSandboxUsers' : '本地组 CodexSandboxUsers';
  if (p === 'local group SID') return isEn ? 'a local security group (inspect with icacls)' : '本机安全组（请用 icacls 核对组名）';
  if (p === 'account SID') return isEn ? 'another Windows account or group (inspect with icacls)' : '其他本机账户或用户组（请用 icacls 核对）';
  if (p === 'unresolved SID') return '[unresolved SID]';
  if (p === 'unverified SID') return '[unverified SID]';
  return p || (ruleHint.sidMarker || '');
}

export function formatAclRuleHintText(ruleHint, { isEn = false } = {}) {
  if (!ruleHint || typeof ruleHint !== 'object') return '';
  const target = ruleHint.target || 'root';
  if (ruleHint.kind === 'allow_rule') {
    const principalDesc = formatAclPrincipalLabel(ruleHint, { isEn }) || (isEn ? 'untrusted principal' : '非受信任主体');
    const rightsPart = ruleHint.rights ? (isEn ? ` (${ruleHint.rights})` : `（权限：${ruleHint.rights}）`) : '';
    const srcZh = ruleHint.ruleSource === 'inherited' ? '继承' : '显式';
    if (ruleHint.unresolvedSid) {
      return isEn
        ? `Detected ${ruleHint.ruleSource} Allow rule on ${target} for ${principalDesc}${rightsPart}; blocked registering com.dsh.computer_use. An unresolved SID may belong to a deleted account or an offline domain account; verify the principal with icacls in PowerShell/cmd before making any change per README [WCU-ACL] (existing folder ACLs are never auto-modified without confirmation).`
        : `检测到 ${target} 存在 ${ruleHint.ruleSource} Allow 规则：${principalDesc}${rightsPart}，已拒绝注册 com.dsh.computer_use。无法解析的 SID 可能是已删除账户或离线域账户，请先在 PowerShell/cmd 运行 icacls 核验主体身份后再按 README [WCU-ACL] 处理（插件未经确认不会自动修改已有目录权限）。`;
    }
    const isLocalGroup = ruleHint.principal === 'local group: CodexSandboxUsers' || ruleHint.principal === 'local group SID';
    if (isLocalGroup) {
      return isEn
        ? `Detected ${ruleHint.ruleSource} Allow rule on ${target} for ${principalDesc}${rightsPart}; blocked registering com.dsh.computer_use. Click "Reset folder permissions" and confirm to tighten only the CUWin data folder (never modifying parent AppData/profile folders), or remove this rule manually per README [WCU-ACL] (existing folder ACLs are never auto-modified without confirmation).`
        : `检测到 ${target} 存在${srcZh} Allow 规则：${principalDesc}${rightsPart}，已拒绝注册 com.dsh.computer_use。可点击「重设数据目录权限」按提示确认仅收紧 CUWin 自身数据目录权限（绝不修改 AppData 或用户目录等父目录），或按 README [WCU-ACL] 手动移除该授权/改用私有 NTFS 目录（插件未经确认不会自动修改已有目录权限）。`;
    }
    return isEn
      ? `Detected ${ruleHint.ruleSource} Allow rule on ${target} for ${principalDesc}${rightsPart}; blocked registering com.dsh.computer_use. Click "Reset folder permissions" and confirm to tighten only the CUWin data folder, or restrict/move DSH data per README [WCU-ACL] (existing folder ACLs are never auto-modified without confirmation).`
      : `检测到 ${target} 存在${srcZh} Allow 规则：${principalDesc}${rightsPart}，已拒绝注册 com.dsh.computer_use。可点击「重设数据目录权限」按提示确认仅收紧 CUWin 自身数据目录权限，或按 README [WCU-ACL] 核对权限/使用私有 NTFS 目录（插件未经确认不会自动修改已有目录权限）。`;
  }
  if (ruleHint.kind === 'owner') {
    const principalDesc = formatAclPrincipalLabel(ruleHint, { isEn }) || (isEn ? 'untrusted owner' : '非受信任所有者');
    return isEn
      ? `Untrusted owner on ${target} (${principalDesc}); blocked registering com.dsh.computer_use. The plugin data folder must be owned by your account or local Administrators. See README [WCU-ACL].`
      : `${target} 的所有者不受信任（${principalDesc}），已拒绝注册 com.dsh.computer_use；插件数据目录须归属当前账户或本机管理员，详见 README [WCU-ACL]。`;
  }
  return '';
}
