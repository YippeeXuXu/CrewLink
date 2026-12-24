import { app } from 'electron';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

// Preview installs never select the production profile by default.
const directory = resolve(process.env.CREWLINK_DATA_DIR || join(app.getPath('appData'), 'crewlink-preview'));
mkdirSync(directory, {recursive:true,mode:0o700});
app.setPath('userData',directory);
app.setPath('sessionData',directory);
process.env.CREWLINK_DATA_DIR = directory;
await import('./main.mjs');
