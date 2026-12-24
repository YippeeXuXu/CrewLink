// A literal marker in a quoted exchange or a code example is not an invocation.
export function explicitSkillIds(text = '') {
  if (!text.includes('[skill:')) return [];
  const ids = new Set();
  let fence;
  for (const line of text.split('\n')) {
    const marker = line.match(/^[ \t]*(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence || /^[ \t]*>/.test(line)) continue;
    const prose = line.replace(/`[^`]*`|“[^”]*”|「[^」]*」/g, '');
    for (const match of prose.matchAll(/\[skill:([A-Za-z0-9_.:-]{1,256})\]/g)) ids.add(match[1]);
  }
  return [...ids];
}
