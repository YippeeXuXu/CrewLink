import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function recognizeImage(data, { platform = process.platform, execute = execFile } = {}) {
  if (platform === 'win32') return windowsOCR(data,execute);
  if (platform !== 'darwin') return Promise.resolve('');
  return new Promise(resolve => {
    const child = execute('/usr/bin/swift', [fileURLToPath(new URL('./vision-ocr.swift', import.meta.url))],
      { timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout) => resolve(error ? '' : String(stdout).trim()));
    child?.stdin?.on('error', () => {});
    child?.stdin?.end(data);
  });
}

async function windowsOCR(data, execute) {
  const dir = await mkdtemp(join(tmpdir(),'crewlink-ocr-'));
  try {
    const file = join(dir,'input.img');
    const [script] = await Promise.all([
      readFile(new URL('./windows-ocr.ps1',import.meta.url),'utf8'),
      writeFile(file,data,{flag:'wx',mode:0o600}),
    ]);
    const executable = join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    const stdout = await new Promise((resolve,reject) => {
      execute(executable,['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
        { timeout:12000,killSignal:'SIGKILL',windowsHide:true,maxBuffer:2*1024*1024,
          env:{...process.env,CREWLINK_OCR_INPUT:file} },
        (error,output) => error ? reject(error) : resolve(output));
    });
    const result = JSON.parse(String(stdout).trim());
    if (result.missingLanguage || (!result.text?.trim() && result.language && !/^zh/i.test(result.language))) {
      throw new Error('ocr/missing-language');
    }
    return result.text.trim();
  } catch (error) {
    if (error.message === 'ocr/missing-language') throw error;
    return '';
  } finally {
    await rm(dir,{recursive:true,force:true,maxRetries:3});
  }
}
