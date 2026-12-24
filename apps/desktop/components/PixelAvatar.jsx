import { useRef, useState } from 'react';
import { isAvatarImage } from '../../../packages/shared/avatar-image.js';

export const AVATAR_PRESETS = [['steward', '管家'], ['coordinator', '统筹'], ['designer', '设计师'], ['engineer', '工程师'], ['tester', '测试师'], ['reviewer', '审查员'], ['researcher', '研究员'], ['analyst', '分析师'], ['memory', '整理员'], ['partner', '伙伴']];
export const AVATAR_TONES = [['indigo', '靛蓝', '#e5e8fa'], ['emerald', '鼠尾草绿', '#e0ece4'], ['amber', '暖琥珀', '#f6ebd2'], ['rose', '雾玫瑰', '#f3e2e6'], ['violet', '丁香紫', '#eae3f5'], ['cyan', '青空', '#dff0f3'], ['slate', '岩灰', '#e5e9ee'], ['coral', '暖珊瑚', '#f7e3d9']];
// Each silhouette is drawn at native 64 × 64 resolution; one-pixel accents are intentional.
const people = {
  steward: { hair: '#555360', light: '#89858e', skin: '#edc4a3', shade: '#d49c82', shirt: '#4f607d', trim: '#8795b2', hairline: 'M17 28V16h3v-4h5V9h16v3h5v4h2v13h-4v-9H32v-3h-9v5h-3v6Z' },
  coordinator: { hair: '#544138', light: '#937361', skin: '#e6b491', shade: '#c88f71', shirt: '#507c72', trim: '#8bb0a1', hairline: 'M17 29V16h4v-5h6V9h14v3h5v5h3v12h-5V20h-9v-4h-8v5h-6v8Z' },
  designer: { hair: '#543c50', light: '#8e6279', skin: '#f2c8b0', shade: '#dba58e', shirt: '#a5647f', trim: '#d39ab0', hairline: 'M15 42V20h4v-6h25v5h5v23h-7V23h-5v-3H26v5h-5v17Z' },
  engineer: { hair: '#393947', light: '#6c6a80', skin: '#dca780', shade: '#bb805e', shirt: '#5d789e', trim: '#98b1cc', hairline: 'M16 28V16h4V11h6v3h5V9h7v4h6v3h4v13h-4v-7H24v-3h-4v9Z' },
  tester: { hair: '#77533e', light: '#ac815f', skin: '#edc3a0', shade: '#d69c7c', shirt: '#758a58', trim: '#a8bb83', hairline: 'M16 28V17h4v-5h7V9h14v4h5v5h4v19h-6V23h-9v-6H24v5h-4v6Z' },
  reviewer: { hair: '#56525c', light: '#96909a', skin: '#e1b38f', shade: '#bf8e70', shirt: '#73627e', trim: '#ad9ab5', hairline: 'M17 28V17h3v-5h5V9h15v3h6v5h2v11h-4V19H23v9Z' },
  researcher: { hair: '#514638', light: '#8b7b5b', skin: '#c48f6d', shade: '#a66f52', shirt: '#d3dce0', trim: '#f3f6f7', hairline: 'M16 30V17h3v-5h7V9h13v3h6v5h4v13h-5V22h-9v-5H25v6h-5v7Z' },
  analyst: { hair: '#354858', light: '#668293', skin: '#e9bfa1', shade: '#cc997d', shirt: '#537f91', trim: '#8eb5c4', hairline: 'M17 28V17h3v-5h5V9h16v3h5v4h2v12h-4V19H30v3H21v6Z' },
  memory: { hair: '#865b45', light: '#bb8c67', skin: '#f0cbb1', shade: '#d7a58a', shirt: '#a48a5b', trim: '#d3bc89', hairline: 'M15 44V20h3v-6h6v-4h17v4h5v6h3v24h-8V24h-7v-5h-8v7h-5v18Z' },
  partner: { hair: '#59463e', light: '#977461', skin: '#dca782', shade: '#bd8267', shirt: '#ad7265', trim: '#d5a08d', hairline: 'M17 29V17h3v-4h6V9h15v4h5v4h2v12h-4v-8H34v-4h-9v5h-4v7Z' },
};
const rects = (color, boxes) => boxes.map(([x, y, width, height], i) => <rect key={i} x={x} y={y} width={width} height={height} fill={color} />);
function Accessories({ role, p }) {
  switch (role) {
    case 'steward': return <>
      <path fill="#e9edf3" d="M23 45h5l4 5 4-5h5l-4 12H27Z" /><path fill="#344257" d="m21 45 9 13v5H16V50Zm22 0-9 13v5h14V50Z" />
      {rects('#ad6473', [[26,48,4,5],[34,48,4,5],[30,49,4,3]])}{rects('#e3bcc2', [[26,48,2,2],[34,48,2,2]])}
      {rects('#b1aab5', [[21,15,3,6],[24,13,3,2],[43,19,2,8]])}{rects('#d4b88a', [[40,55,5,2],[32,57,1,1],[32,60,1,1]])}</>;
    case 'coordinator': return <>
      <path fill="#304f59" d="M14 23v-5h2v-4h3v-3h5v-2h16v2h5v3h3v5h2v16h-4V22h-2v-6h-5v-3H24v3h-5v6h-2v13h-4V23Z" />
      {rects('#6b9a99', [[13,25,4,10],[46,25,4,10]])}{rects('#bdd6cf', [[13,26,1,6],[47,26,1,6]])}
      {rects('#304f59', [[46,35,2,3],[39,37,9,2],[37,36,5,3]])}{rects('#e6d6a6', [[39,51,8,6]])}{rects('#69877a', [[41,53,4,1],[41,55,2,1]])}</>;
    case 'designer': return <>
      <path fill="#936178" d="M14 17v-4h5v-3h6V7h14v3h6v3h5v7H18v2h-4Z" />
      {rects('#bd8295', [[20,11,8,2],[18,14,5,2],[29,9,9,2]])}{rects('#684658', [[17,20,29,2],[32,4,3,4]])}
      {rects('#e7bc7e', [[49,37,3,23]])}{rects('#694e50', [[48,35,5,5]])}{rects('#d0a7b8', [[49,32,3,4]])}{rects('#f7dd9d', [[50,42,1,16]])}
      {rects(p.skin, [[46,51,7,5]])}{rects('#ead5d6', [[22,51,2,5],[25,55,4,2]])}</>;
    case 'engineer': return <>
      <path fill="#323c50" d="M20 26h10v2h4v-2h10v9H34v-5h-4v5H20Z" />
      {rects('#b1c7d6', [[22,28,6,5],[36,28,6,5]])}{rects('#e0e7e6', [[22,28,2,3],[36,28,2,3]])}{rects('#4a6485', [[22,31,4,1],[36,31,4,1]])}
      <path fill="#99b2ca" d="m22 44 7 7v11h-4V52l-7-5Zm20 0-7 7v11h4V52l7-5Z" />{rects('#e6eced', [[27,53,1,7],[36,53,1,7]])}</>;
    case 'tester': return <>
      {rects('#a0af86', [[40,42,16,20]])}{rects('#f2eedb', [[42,44,12,16]])}{rects('#626c4a', [[45,41,6,4]])}
      <path fill="#508060" d="M44 50h2v2h2v-3h2v-2h2v4h-2v3h-4v-2h-2Z" />{rects('#b7bf9f', [[44,57,8,1]])}{rects(p.skin, [[39,53,4,5]])}</>;
    case 'reviewer': return <>
      <path fill="#b89d6c" d="M34 25h9v2h2v7h-2v2h-9v-2h-2v-7h2Zm1 3v5h7v-5Z" />{rects('#dccb9d', [[35,26,7,1],[43,36,1,10],[44,46,1,4]])}
      {rects('#e8edf2', [[36,28,2,3]])}<path fill="#e3dce8" d="M24 44h5l3 5 3-5h5l-5 10h-6Z" /><path fill="#4d405e" d="M31 49h3v5h1v7h-5v-7h1Z" />
      {rects('#e1c99b', [[40,54,5,1],[41,53,3,1]])}</>;
    case 'researcher': return <>
      <path fill="#f1f4f3" d="M22 44h6l4 8-4 11H17V50Zm20 0h-6l-4 8 4 11h11V50Z" />{rects('#83a2ab', [[31,49,3,14],[23,52,5,1],[24,49,1,5]])}
      <path fill="#7bafa9" d="M48 39h7v3h-1v6l5 8v5H44v-5l5-8v-6h-1Z" /><path fill="#d6eddf" d="M50 42h2v7l4 7H47l3-7Z" />
      {rects('#529a8d', [[46,56,11,4]])}{rects('#e1f4e4', [[48,57,2,1],[50,45,1,5]])}{rects(p.skin, [[42,54,4,5]])}</>;
    case 'analyst': return <>
      {rects('#425566', [[20,27,10,1],[34,27,10,1],[29,28,6,1],[21,28,1,5],[29,28,1,5],[34,28,1,5],[43,28,1,5],[22,33,7,1],[35,33,8,1]])}
      <path fill="#e2e9e8" d="M39 45h19v17H39Z" />{rects('#c2d4d8', [[41,47,15,1],[41,59,15,1]])}
      {rects('#668c9f', [[42,54,3,4],[47,52,3,6],[52,49,3,9]])}{rects(p.skin, [[37,53,4,5]])}</>;
    case 'memory': return <>
      {rects('#e9c98c', [[39,19,7,2],[41,21,5,1]])}
      <path fill="#756146" d="M17 49h13l2 2 2-2h13v14H17Z" /><path fill="#e9dfbb" d="M19 50h10l3 2 3-2h10v11H34l-2 2-2-2H19Z" />
      {rects('#bba47b', [[31,52,2,10],[21,53,7,1],[21,56,7,1],[36,53,7,1],[36,56,7,1]])}{rects('#b67968', [[40,50,2,10]])}</>;
    default: return <>
      <path fill="#e0c28c" d="M23 42h5v3h9v-3h5v5h-3v4H26v-4h-3Zm12 9h5v11h-5Z" />{rects('#f0d8ad', [[26,45,11,2],[36,52,2,7]])}{rects('#b59466', [[35,60,1,3],[38,60,1,3]])}
      {rects(p.skin, [[48,41,3,13],[52,44,3,10],[46,50,9,8]])}{rects(p.shade, [[47,55,7,3]])}</>;
  }
}
export default function PixelAvatar({ avatarPreset = 'partner', avatarTone = 'indigo', avatarImage = '', name = '', large = false, size, className = '' }) {
  const role = Object.hasOwn(people, avatarPreset) ? avatarPreset : 'partner', p = people[role];
  const background = AVATAR_TONES.find(x => x[0] === avatarTone)?.[2] ?? AVATAR_TONES[0][2];
  return <span className={`pixel-avatar ${large ? 'large' : ''} ${className}`} style={{ background, '--avatar-tone': background, ...(size ? { width: size, height: size } : {}) }} role="img" aria-label={name ? `${name}的头像` : '像素头像'}>
    {avatarImage && isAvatarImage(avatarImage) ? <img src={avatarImage} alt="" /> : <svg viewBox="0 0 64 64" shapeRendering="crispEdges" aria-hidden="true">
      <path fill="#333a4b" opacity=".09" d="M14 56h36v3h5v3H9v-3h5Z" />
      <path fill={p.hair} d="M19 20h26v24H19Z" />
      <path fill={p.shirt} d="M23 43h18v2h6v3h5v5h3v10H9V53h3v-5h5v-3h6Z" />
      {rects(p.trim, [[18,48,4,2],[14,51,3,7],[12,56,2,7],[43,49,4,2],[49,54,2,8]])}
      <path fill={p.shade} d="M27 37h10v9h-2v3h-6v-3h-2Z" />{rects(p.skin, [[28,38,7,7],[29,45,5,2]])}
      <path fill={p.shade} d="M17 25h5v11h-4v-2h-2v-7h1Zm26 0h4v2h1v7h-2v2h-4Z" />
      <path fill={p.skin} d="M23 15h17v3h4v17h-2v4h-4v3H27v-2h-4v-4h-2V21h2Z" />
      {rects('#ffffff', [[24,20,2,7],[26,18,7,1]])}<path fill={p.skin} opacity=".8" d="M24 19h10v9H24Z" />
      <path fill={p.shade} d="M42 25h2v10h-2v4h-4v2H28v-1h9v-3h4Z" />
      {rects(p.hair, [[23,25,5,1],[36,25,5,1]])}{rects('#34303c', [[24,28,3,3],[37,28,3,3]])}{rects('#f8f1e5', [[24,28,1,1],[37,28,1,1]])}
      {rects(p.shade, [[32,29,1,4],[31,33,3,1]])}{rects('#b97972', [[30,37,5,1]])}{rects('#e4ae97', [[23,33,4,2],[38,33,3,2]])}
      <path fill={p.hair} d={p.hairline} />
      {rects(p.light, [[24,13,9,2],[21,16,5,2],[19,20,2,5],[35,12,5,1],[40,15,3,2]])}
      {rects(p.hair, [[28,15,2,2],[21,18,2,2]])}
      <Accessories role={role} p={p} />
    </svg>}
  </span>;
}

export async function prepareAvatar(file) {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 20 * 1024 * 1024) throw new Error('请选择 20 MB 以内的 PNG、JPG 或 WebP 图片。');
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128;
    const side = Math.min(bitmap.width, bitmap.height);
    canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 128, 128);
    const result = canvas.toDataURL('image/png');
    if (!isAvatarImage(result)) throw new Error('图片处理失败，请换一张图片。');
    return result;
  } finally { bitmap.close(); }
}
export function AvatarPicker({ value = {}, onChange, onBusyChange, showPreview = true }) {
  const input = useRef(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  return <div className="avatar-picker">{showPreview && <div className="row"><PixelAvatar {...value} large /><strong>头像</strong></div>}
    <div className="avatar-presets" role="group" aria-label="像素人物">{AVATAR_PRESETS.map(([id], index) => <button type="button" key={id} aria-label={`像素头像 ${index + 1}`} disabled={busy} aria-pressed={value.avatarPreset === id && !value.avatarImage} onClick={() => onChange({ avatarPreset: id, avatarImage: '' })}><PixelAvatar avatarPreset={id} avatarTone={value.avatarTone} size={64} /></button>)}</div>
    <strong>背景色</strong>
    <div className="avatar-tones" role="group" aria-label="头像背景色">{AVATAR_TONES.map(([id, label, color]) => <button type="button" key={id} aria-label={label} title={label} disabled={busy} aria-pressed={(value.avatarTone ?? 'indigo') === id} style={{ background: color }} onClick={() => onChange({ avatarTone: id })}>{(value.avatarTone ?? 'indigo') === id && '✓'}</button>)}</div>
    <div className="row wrap"><button type="button" className="secondary-button" disabled={busy} onClick={() => input.current.click()}>{busy ? '正在处理图片…' : '导入自定义头像'}</button>{value.avatarImage && <button type="button" className="secondary-button" disabled={busy} onClick={() => onChange({ avatarImage: '' })}>恢复像素头像</button>}</div>
    <input ref={input} type="file" hidden accept="image/png,image/jpeg,image/webp" aria-label="选择头像图片" onChange={async e => { const file = e.target.files[0]; e.target.value = ''; if (!file) return; setBusy(true); onBusyChange?.(true); setError(''); try { onChange({ avatarImage: await prepareAvatar(file) }); } catch { setError('无法读取图片，请选择 20 MB 以内的 PNG、JPG 或 WebP 图片。'); } finally { setBusy(false); onBusyChange?.(false); } }} />
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}

export function PixelDice() {
  return <svg width="18" height="18" viewBox="0 0 32 32" shapeRendering="crispEdges" aria-hidden="true">
    <path fill="currentColor" d="M7 3h18v2h3v3h2v17h-2v3h-3v2H7v-2H4v-3H2V8h2V5h3Z" opacity=".16" />
    <path fill="currentColor" d="M7 3h18v2h3v3h2v15h-2v3h-3v2H7v-2H4v-3H2V8h2V5h3Zm0 4v2H6v13h1v2h18v-2h1V9h-1V7Z" />
    <path fill="var(--card, white)" d="M7 7h18v2h1v13h-1v2H7v-2H6V9h1Z" />
    <path fill="currentColor" d="M9 10h4v4H9Zm10 0h4v4h-4Zm-5 5h4v4h-4Zm-5 5h4v4H9Zm10 0h4v4h-4Z" />
  </svg>;
}
