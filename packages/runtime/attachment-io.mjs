import { fork } from 'node:child_process';
import { CrewLinkError } from './shared.mjs';

// Reuse one pinned-cwd worker during a burst of pastes. Never replay an import
// if its acknowledgement is lost. Drop the process shortly after the last job.
export class AttachmentIO {
  #child; #idle; #queue = Promise.resolve(); #closed = false;
  run(request, bytes) {
    const result = this.#queue.then(() => this.#dispatch(request,bytes));
    this.#queue = result.then(() => {}, () => {});
    return result;
  }
  #dispatch(request, bytes) {
    if (this.#closed) throw new CrewLinkError('runtime/closed');
    clearTimeout(this.#idle);
    if (!this.#child) {
      const child = fork(new URL('./file-io-worker.mjs',import.meta.url), ['--attachments'], {
        execArgv:[], env:{ ELECTRON_RUN_AS_NODE:'1' }, stdio:['ignore','ignore','ignore','ipc'],
        serialization:'advanced', windowsHide:true,
      });
      const forget = () => { if (this.#child === child) this.#child = undefined; };
      child.on('error',forget);
      child.once('exit',forget);
      this.#child = child;
    }
    const child = this.#child;
    return new Promise((resolve,reject) => {
      const finish = result => {
        clearTimeout(timer);
        child.off('exit',failed);
        child.off('error',failed);
        child.off('message',finish);
        if (!result) {
          if (this.#child === child) this.#child = undefined;
          child.kill('SIGKILL');
          reject(new CrewLinkError('file/io-outcome-unknown'));
          return;
        }
        this.#idle = setTimeout(() => {
          if (this.#child === child) { this.#child = undefined; child.kill(); }
        }, 5000);
        this.#idle.unref();
        if (result.ok) resolve(result);
        else reject(new CrewLinkError(result.code));
      };
      const failed = () => finish(null);
      const timer = setTimeout(failed,30000);
      child.once('error',failed);
      child.once('exit',failed);
      child.once('message',finish);
      child.send({request,bytes},error => { if (error) failed(); });
    });
  }
  close() {
    this.#closed = true;
    clearTimeout(this.#idle);
    this.#child?.kill();
    this.#child = undefined;
  }
}
