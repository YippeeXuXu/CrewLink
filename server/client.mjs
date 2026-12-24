// Used by the desktop main process and the same-origin browser client. No persistence here.
function fail(code) { throw Object.assign(new Error('team/' + code), { code: 'team/' + code }); }

export class TeamClient {
  constructor({ url, token = '' }) {
    let target;
    try { target = new URL(url); } catch { fail('input'); }
    const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname);
    if ((target.protocol !== 'https:' && !(target.protocol === 'http:' && loopback)) ||
        target.username || target.password || target.search || target.hash || target.pathname !== '/') fail('input');
    this.url = target.origin;
    this.token = token;
  }

  async call(action, body = {}) {
    if (!/^[a-zA-Z]+$/.test(action)) fail('input');
    const headers = { 'Content-Type': 'application/json' };
    if (this.token && !['login', 'health'].includes(action)) {
      headers.Authorization = 'Bearer ' + this.token;
    }
    let response, data;
    try {
      response = await fetch(this.url + '/api/' + action, {
        method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit',
        redirect: 'error', signal: AbortSignal.timeout(15000), cache: 'no-store', referrerPolicy: 'no-referrer',
      });
      if (!/^application\/json\b/i.test(response.headers.get('content-type') || '')) fail('offline');
      const chunks = [];
      let size = 0;
      for await (const bytes of response.body) {
        size += bytes.length;
        if (size > 8388608) fail('limit');
        chunks.push(bytes);
      }
      data = JSON.parse(await new Blob(chunks).text());
    } catch (e) { fail(e?.code === 'team/limit' ? 'limit' : 'offline'); }
    if (!response.ok) {
      fail(['input', 'session', 'denied', 'conflict', 'limit', 'version'].includes(data?.error) ? data.error : 'offline');
    }
    return data;
  }

  async health() {
    const result = await this.call('health');
    if (result?.protocol !== 1 || typeof result.siteId !== 'string' || !result.siteId) fail('version');
    return result;
  }

  async login(data) {
    const result = await this.call('login', data);
    if (!result?.token || !result?.user?.id || !result.siteId) fail('version');
    this.token = result.token;
    return result;
  }

  async logout() {
    try { return await this.call('logout'); }
    finally { this.token = ''; }
  }

  state() { return this.call('state'); }
  invite(data) { return this.call('invite', data); }
  createProject(data) { return this.call('createProject', data); }
  grant(data) { return this.call('grant', data); }
  send(data) { return this.call('send', data); }
  messages(data) { return this.call('messages', data); }
  publish(data) { return this.call('publish', data); }
  revoke(data) { return this.call('revoke', data); }
  inbox(data = {}) { return this.call('inbox', data); }
  ack(data) { return this.call('ack', data); }
}
