import { get } from 'node:http';

const host = new URL(process.env.TEAM_URL).host;
const request = get({ host: '127.0.0.1', port: 8787, path: '/health', headers: { Host: host }, timeout: 3000 }, res => {
  let body = '';
  res.on('data', chunk => { body += chunk; });
  res.on('end', () => {
    try {
      const data = JSON.parse(body);
      process.exitCode = res.statusCode === 200 && data.protocol === 1 && data.siteId ? 0 : 1;
    } catch { process.exitCode = 1; }
  });
});
request.on('timeout', () => request.destroy());
request.on('error', () => { process.exitCode = 1; });
