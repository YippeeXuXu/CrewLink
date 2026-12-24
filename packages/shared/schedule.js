export const scheduleInFlight = status => ['dispatched','running','waiting_approval'].includes(status);
export const failedMember = member => member.status === 'failed' || member.status === 'cancelled';
export const weekdays = ['日','一','二','三','四','五','六'];
export const frequencies = { daily:'每天', weekdays:'每个工作日', weekly:'每周', custom:'自定义 Cron' };
export function presetCron(preset, time, weekday) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || (preset === 'weekly' && !/^[0-6]$/.test(weekday))) return '';
  const [h,m] = time.split(':').map(Number);
  return [m,h,'*','*',preset === 'weekly' ? weekday : preset === 'weekdays' ? '1-5' : '*'].join(' ');
}
export function describeCron(expr) {
  const match = /^(\d+) (\d+) \* \* (\*|1-5|[0-7])$/.exec(expr);
  if (!match) return { preset:'custom', summary:expr };
  const [,m,h,d] = match;
  const time = h.padStart(2,'0') + ':' + m.padStart(2,'0');
  const preset = d === '*' ? 'daily' : d === '1-5' ? 'weekdays' : 'weekly';
  const weekday = preset === 'weekly' ? String(Number(d)%7) : '1';
  return { preset, time, weekday, summary:frequencies[preset] + (preset === 'weekly' ? weekdays[weekday] : '') + ' ' + time };
}
