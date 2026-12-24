import { InfoTip } from './components/InfoTip.jsx';
import { StatusPill } from './components/StatusPill.jsx';
import { useEffect, useRef, useState } from 'react';
import { invoke, isDesktop } from './api.js';
import { CustomSelect } from './components/Select.jsx';

const reasons = {
  unavailable: '连接已中断。请检查自托管站点和网络，再重新配对。',
  mismatch: '核对码不一致，已取消配对。请重新开始。',
  expired: '连接已到期，请重新配对。',
  ended: '手机已断开或配对已失效。',
};
const phases = { off: '未连接', starting: '建立连接中', waiting: '等待手机加入', verify: '等待核对', connected: '已连接' };

export function CompanionPanel() {
  const [state, setState] = useState(null);
  const [url, setUrl] = useState('');
  const [selected, setSelected] = useState('');
  const [verification, setVerification] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  useEffect(() => {
    if (!isDesktop || busy) return;
    const generation = ++version.current;
    let timer;
    const refresh = async () => {
      try {
        const next = await invoke('companion:status');
        if (generation !== version.current) return;
        setState(next);
        if (next.phase !== 'off') timer = setTimeout(refresh, 1200);
      } catch {
        if (generation === version.current) setError('无法读取手机连接状态。');
      }
    };
    void refresh();
    return () => { clearTimeout(timer); version.current++; };
  }, [busy]);
  async function change(action, input) {
    if (busy) return;
    version.current++;
    setBusy(true);
    setError('');
    try {
      const result = await invoke('companion:' + action, input);
      setState(result);
      setVerification('');
    } catch (e) {
      setError(String(e.message).includes('mismatch') ? reasons.mismatch :
        action === 'start' ? '无法连接，请检查手机伴侣的 HTTPS 地址和站点服务。' : '连接已变化，请核对状态。');
    } finally { setBusy(false); }
  }
  if (!isDesktop) return <p className="muted">请在桌面端设置手机伴侣。</p>;
  const { phase, employees = [], name, expires, code } = state ?? {};
  const employeeId = employees.some(item => item.id === selected) ? selected : employees[0]?.id;
  return <section className="settings-group compact-settings companion-panel">
    <h4>用手机联系员工 <InfoTip label="用手机联系员工说明" text="需先自建 HTTPS 站点。配对后可与 1 位员工私聊、查看近期消息和工作进度、处理待办。项目群和伙伴会话不会同步。请保持电脑运行，退出应用后需重新配对。" /></h4>
    <form className="settings-group-body" onSubmit={event => {
      event.preventDefault();
      if (phase === 'off' && employeeId && url.trim()) void change('start', { url: url.trim(), employeeId });
      if (phase === 'verify' && verification.length === 8) void change('confirm', { verification });
    }}>
      <div className="setting-row"><span>连接状态</span><small role="status"><StatusPill tone={state?.reconnecting ? 'warning' : phase === 'connected' ? 'success' : 'muted'}>{state?.reconnecting ? '正在重连' : phases[phase] ?? '读取中…'}</StatusPill></small></div>
      {phase === 'off' && <>
        <div className="setting-row"><label htmlFor="companion-url">站点地址</label>
          <input type="url" required maxLength={2048} placeholder="https://…" id="companion-url" value={url} onChange={e => setUrl(e.target.value)} disabled={busy}/>
        </div>
        <div className="setting-row"><label htmlFor="companion-employee">允许手机联系</label>
          <CustomSelect id="companion-employee" label="允许手机联系" options={employees.map(item => ({ value: item.id, label: item.name }))} value={employeeId} onChange={setSelected} disabled={busy}/>
        </div>
        <div className="setting-row"><span>手机配对</span>
          <button type="submit" className="primary-button" disabled={!employeeId || !url.trim() || busy}>{busy ? '正在连接…' : '生成配对码'}</button>
        </div>
      </>}
      {state && phase !== 'off' && <>
        <div className="setting-row"><span>私聊员工</span><small>{name}</small></div>
        <div className="setting-row"><span>站点地址</span><small>{state.url}</small></div>
        {phase === 'waiting' && <div className="setting-row">
          <small>用手机打开站点，3 分钟内输入配对码并核对</small>
          <output>{code.slice(0, 4)} {code.slice(4)}</output>
        </div>}
        {phase === 'verify' && <div className="setting-row">
          <label htmlFor="companion-verification">手机上的 8 位核对码</label>
          <input id="companion-verification" autoComplete="off" inputMode="numeric" maxLength={8} value={verification} onChange={e => setVerification(e.target.value.replace(/\D/g, ''))}/>
        </div>}
        {phase === 'connected' && <div className="setting-row">
          <span>连接到期时间</span>
          <small><time title={new Date(expires).toLocaleString('zh-CN')}>{new Date(expires).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time></small>
        </div>}
        <div className="setting-row"><span>手机配对</span><div className="row wrap">
          <button type="button" className="secondary-button" disabled={busy} onClick={() => void change('stop')}>{phase === 'connected' ? '断开手机' : '取消配对'}</button>
          {phase === 'verify' && <button type="submit" className="primary-button" disabled={verification.length !== 8 || busy}>确认连接</button>}
        </div></div>
      </>}
    </form>
    <p role="alert" className="error">{error || reasons[state?.reason]}</p>
  </section>;
}
