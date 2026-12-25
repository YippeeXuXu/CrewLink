export const scheduleInFlight = status => ['dispatched','running','waiting_approval'].includes(status);
export const failedMember = member => member.status === 'failed' || member.status === 'cancelled';
export const weekdays = ['日','一','二','三','四','五','六'];
export const frequencies = { daily:'每天', weekdays:'每个工作日', weekly:'每周', monthly:'每月', custom:'自定义' };
export function presetCron(preset, time, weekday, monthday) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || (preset === 'weekly' && !/^[0-6]$/.test(weekday))) return '';
  if (preset === 'monthly' && !/^(?:[1-9]|[12]\d|3[01])$/.test(monthday)) return '';
  const [h,m] = time.split(':').map(Number);
  return [m,h,preset === 'monthly' ? monthday : '*','*',preset === 'weekly' ? weekday : preset === 'weekdays' ? '1-5' : '*'].join(' ');
}
export function describeCron(expr) {
  const monthly = /^(\d+) (\d+) ([1-9]|[12]\d|3[01]) \* \*$/.exec(expr);
  if (monthly) {
    const [,m,h,monthday] = monthly;
    const time = h.padStart(2,'0') + ':' + m.padStart(2,'0');
    return { preset:'monthly', monthday, time, summary:'每月' + monthday + '日 ' + time };
  }
  const match = /^(\d+) (\d+) \* \* (\*|1-5|[0-7])$/.exec(expr);
  if (!match) return { preset:'custom', summary:expr };
  const [,m,h,d] = match;
  const time = h.padStart(2,'0') + ':' + m.padStart(2,'0');
  const preset = d === '*' ? 'daily' : d === '1-5' ? 'weekdays' : 'weekly';
  const weekday = preset === 'weekly' ? String(Number(d)%7) : '1';
  return { preset, time, weekday, summary:frequencies[preset] + (preset === 'weekly' ? weekdays[weekday] : '') + ' ' + time };
}
