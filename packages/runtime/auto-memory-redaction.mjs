import { providerSecretName } from './provider-registry.mjs';
// Fail closed for ambiguous and multiline secrets. The unit of exclusion is
// one message, never the entire conversation. Apply the same check to output.
const label = /(?:密码|密碼|口令|令牌|密钥|秘钥|密鑰|秘鑰|私钥|私鑰|验证码|驗證碼|凭据|憑證|password|passwd|passphrase|pwd\b|bearer|privatekey|apikey|authorization|accesskey|credential|secret|token|cookie|\bbasic\s+\S+|\b(?:key|auth|dsn|sessionid|pass)["']?\s*[:=]|\[(?:密钥(?:片段)?)?已隐藏\])/iu;
const environment = /(?:\b(?:export|set|setx)\s+\w+\s*(?:=|\s)|\b(?:\w+[_-])?(?:auth|key|pass|pwd|dsn)(?:[_-]\w+)?["']?\s*[:=]|\b(?:mysql(?:dump)?|mariadb|sshpass|redis-cli|curl|wget|sqlcmd|sqlplus)\b[^\n]*(?:\s-(?:p|u|a|H)|--(?:user|auth|header)\b))/iu;
const credential = /(?:\b[A-Z0-9_]+(?:KEY|AUTH|DSN|PASS)["']?\s*[:=]|\b(?:sk[-_]|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AKIA|ASIA|AIza|eyJ[\w-]+\.)[\w./+=-]+|:\/\/[^/\s@]+@|[A-Za-z0-9+/_-]{40,}={0,2}|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE\b)/iu;

export function redactMemoryText(text) {
  if (typeof text !== 'string') return '';
  const normalized = text.normalize('NFKC').replace(/[\u200B-\u200F\uFEFF]/gu, '');
  return label.test(normalized) || label.test(normalized.replace(/[\s_.-]/gu, '')) || environment.test(normalized) || credential.test(normalized)
    ? '' : text;
}

// Compare against configured values too, including opaque provider tokens
// without a recognizable prefix. Nothing from this set is persisted or logged.
export function memoryRedactor(store, providers, secrets) {
  const known = new Set();
  let revision;
  return text => {
    text = redactMemoryText(text);
    if (!text) return '';
    if (secrets && (revision === undefined || revision !== secrets.revision)) {
      const names = [...store.listProviderAccounts().map(account => providerSecretName(account.id)),
        ...providers.presets().map(preset => 'provider.' + preset.id)];
      for (const name of names) {
        if (secrets.has && !secrets.has(name)) continue;
        const value = secrets.get?.(name);
        if (value) known.add(value);
      }
      const meeting = store.getMeetingApiKey();
      if (meeting) known.add(meeting);
      revision = secrets.revision;
    }
    for (const value of known) if (text.includes(value)) return '';
    return text;
  };
}
