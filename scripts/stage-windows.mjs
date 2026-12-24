import { rmSync, readFileSync } from 'node:fs';
import { protect } from './protect-release.mjs';
if (process.platform!=='win32'||process.arch!=='x64') throw Error('Use a native Windows x64 runner');
const pkg=JSON.parse(readFileSync('package.json'));
rmSync('dist/protected',{recursive:true,force:true});
await protect('dist/protected/app','dist/protected/workers',pkg.main==='electron/preview-main.mjs');
