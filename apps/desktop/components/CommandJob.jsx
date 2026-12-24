import { useEffect, useState } from 'react';
import { invoke } from '../api.js';

const states = { running:'后台运行', completed:'已完成', failed:'失败', stopped:'已停止', unknown:'结果待核实' };

// Only ask for redacted output while the user is viewing this process.
export default function CommandJob({ roomId, runId, callId, jobId }) {
  const [job, setJob] = useState({state:'running'});
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true, timer;
    async function refresh() {
      try {
        const next = await invoke('chat:commandJob',{roomId,runId,callId,jobId,action:'status'});
        if (!live) return;
        setJob(next);
        if (next.state === 'running') timer = setTimeout(refresh,1500);
      } catch {
        if (live) setError('无法读取任务，请核对访问权限或稍后重试。');
      }
    }
    if (!stopping && job.state === 'running') void refresh();
    return () => { live = false; clearTimeout(timer); };
  }, [roomId,runId,callId,jobId,stopping,job.state]);
  async function stop() {
    setStopping(true);
    try {
      setJob(await invoke('chat:commandJob',{roomId,runId,callId,jobId,action:'stop'}));
      setError('');
    } catch { setError('未能确认命令已停止，请稍后重试。'); }
    finally { setStopping(false); }
  }
  return <div className="command-job">
    <div className="trace-step"><span>本机命令 · {error ? '状态待核实' : states[job.state]}</span>
      {job.state === 'running' && <button type="button" className="quiet-button" disabled={stopping} onClick={stop}
        aria-label="仅停止这条后台命令">{stopping ? '正在停止…' : '停止'}</button>}</div>
    {error && <small role="alert">{error}</small>}
    <details><summary>查看输出</summary>
      <pre>{[job.stdout,job.stderr].filter(Boolean).join('\n') || (job.state === 'running' ? '暂时没有输出' : '没有可用输出')}</pre>
      {job.truncated && <small>这里只显示部分输出。</small>}
    </details>
  </div>;
}
