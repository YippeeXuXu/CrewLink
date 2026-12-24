export const AVATAR_IMAGE_LIMIT = 350000;
export const AVATAR_IMAGE_PATTERN = /^data:image\/(png|jpeg|webp);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;

export function isAvatarImage(value) {
  if (value === '') return true;
  if (typeof value !== 'string' || value.length > AVATAR_IMAGE_LIMIT) return false;
  const match = AVATAR_IMAGE_PATTERN.exec(value);
  if (!match || !match[2]) return false;
  try {
    const bytes = atob(match[2]);
    if (btoa(bytes) !== match[2]) return false;
    if (match[1] === 'png') return bytes.startsWith('\x89PNG\r\n\x1a\n');
    if (match[1] === 'jpeg') return bytes.startsWith('\xff\xd8\xff');
    return bytes.startsWith('RIFF') && bytes.slice(8, 12) === 'WEBP';
  } catch { return false; }
}
