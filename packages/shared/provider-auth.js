export function isLoopbackUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  } catch { return false; }
}

export function providerHasCredentials(account) {
  return Boolean(account && (account.hasApiKey || isLoopbackUrl(account.baseUrl)));
}

export function normalizeProviderBaseUrl(value, apiKind) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new TypeError('Invalid provider URL');
  let path = url.pathname.replace(/\/+$/, '');
  const messagesEndpoint = /\/v1\/messages$/i.test(path);
  path = path.replace(/\/(chat\/completions|responses|messages|models)$/i, '').replace(/\/+$/, '');
  if (apiKind === 'anthropic' || messagesEndpoint) path = path.replace(/\/v1$/i, '');
  url.pathname = path;
  return url.href.replace(/\/+$/, '');
}

export function sameProviderEndpoint(left, right) {
  try {
    const leftKind = left.apiKind ?? (left.vendor === 'anthropic' ? 'anthropic' : 'openai-compatible');
    const rightKind = right.apiKind ?? (right.vendor === 'anthropic' ? 'anthropic' : 'openai-compatible');
    return leftKind === rightKind && normalizeProviderBaseUrl(left.baseUrl, leftKind) === normalizeProviderBaseUrl(right.baseUrl, rightKind);
  } catch { return false; }
}
