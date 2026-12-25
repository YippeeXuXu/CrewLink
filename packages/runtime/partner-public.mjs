// Only explicit display fields cross a project boundary. Never spread an employee,
// a message, a quote or an attachment into a protocol response.
export function publicText(value) {
  return String(value ?? '')
    .replace(/<(think(?:ing)?|analysis|tool_call|tool_result|stderr|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, '')
    .replace(/(?:^|[\s"'])(?:set-cookie|cookie|authorization|proxy-authorization|stderr)["']?\s*[:=：][^\r\n]*/gi,' [敏感信息已隐藏]')
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g, '[凭据已隐藏]')
    .replace(/(?:\b(?:AKIA|ASIA)[A-Z0-9]{16}|\bAIza[\w-]{20,}|\b(?:xox[baprs]-|glpat-|npm_|hf_|[psr]k_)[\w-]{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+)/g, '[凭据已隐藏]')
    .replace(/(?:crewlink:\/\/\S+|https?:\/\/[^\s]+\/join\/[\w-]+|https?:\/\/[^\s/]+@\S+|\b(?:sk-|gh[pousr]_|github_pat_)[\w-]{6,}|\b(?:Bearer|Basic)\s+\S+|(?:api[-_ ]?key|(?:access[-_]?|refresh[-_]?)?token|session(?:[-_]?id)?|\bsid|password|passwd|secret|密钥|密码|口令|令牌)["']?\s*[:=：]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+))/gi, '[凭据已隐藏]')
    // Keep web resources readable. For local file references err on the side
    // of hiding a full phrase, including spaces in project and account names.
    .replace(/(?:file:\/\/|\b[A-Za-z]:[\\/]|\\\\|~\/|(?<![\w/])\/(?!\/)(?=[\w.\u0080-\uffff]+\/|(?:Users|Volumes|private|home|tmp|var|etc)\b))[^\r\n，。；、"'<>\x60)）]*/giu, '[路径已隐藏]')
    .trim();
}
export function publicMember(employee, role, assignable = false) {
  const label = s => publicText(s).replace(/[\x00-\x1f]/g, ' ').slice(0,120);
  return {
    name: label(employee.name ?? employee.displayName) || '伙伴',
    jobTitle: label(employee.jobTitle ?? (role === 'owner' ? '' : employee.role)),
    role: ['owner','coordinator','executor','member'].includes(role) ? role : 'member',
    avatarPreset: /^[a-z][a-z0-9-]{0,63}$/.test(employee.avatarPreset) ? employee.avatarPreset : 'partner',
    avatarTone: /^(indigo|emerald|amber|rose|violet|cyan|slate|coral)$/.test(employee.avatarTone) ? employee.avatarTone : 'indigo',
    assignable: assignable === true && role !== 'owner',
  };
}
export function publicMessage(m) {
  if (m.visibilityScope !== 'room_public' || m.fileIds?.length || !['assistant','user'].includes(m.role)) return null;
  const text = publicText(m.text);
  const attachments = (m.attachments ?? []).flatMap(file => {
    const name = publicText(file.name?.split(/[\\/]/).at(-1)).slice(0,255);
    return name ? [{ name, size: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0 }] : [];
  });
  return text || attachments.length ? { text, attachments } : null;
}
export function isPublicHistory(m, project) {
  return m.visibilityScope === 'room_public' && !m.fileIds?.length && m.roomId === project.id &&
    (m.authorPrincipalId === project.ownerPrincipalId || m.authorPrincipalId.startsWith('local:') ||
      (/^(human|peer):/.test(m.authorPrincipalId) && m.roomBroadcast === true)) &&
    m.audience.includes(project.ownerPrincipalId) && (m.roomBroadcast ?? project.members.every(
      row => !row.principalId.startsWith('local:') || m.audience.includes(row.principalId)));
}
