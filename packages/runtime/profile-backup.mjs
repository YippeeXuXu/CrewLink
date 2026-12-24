import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
import { CrewLinkError, requireOwner } from './shared.mjs';
import { manifest, portable, snapshot } from './profile-snapshot.mjs';

const magic = Buffer.from('CREWLINK-BACKUP\x02', 'ascii');
const legacy = Buffer.from('CREWLINK-BACKUP\x01', 'ascii');
const chunkSize = 1024 * 1024;
const headerSize = magic.length + 16 + 12;
const tagSize = 16;
const derive = promisify(scrypt);
const invalid = () => { throw new CrewLinkError('profile/invalid'); };

// Credentials have no exported table. Also strip recognizable capabilities
// when a user has pasted them into ordinary message or document text.
function omitCapabilities(field, value) {
  if (typeof value !== 'string' || field === 'avatarImage') return value;
  return value.replace(/crewlink:\/\/(?:partner|v1)\/[A-Za-z0-9_-]+|https:\/\/[^\s"'<>]+\/join\/[A-Za-z0-9_-]{80,}/gi, '[联结码已隐藏]')
    .replace(/\b(?:sk-|github_pat_|gh[pousr]_|xox[baprs]-)[a-zA-Z0-9_-]{12,}|\bbearer\s+[a-zA-Z0-9._~+/-]{8,}={0,2}/gi, '[密钥已隐藏]');
}

async function keyFrom(passphrase, salt) {
  if (typeof passphrase !== 'string' || passphrase.trim().length < 8 || passphrase.length > 256) throw new CrewLinkError('profile/passphrase');
  return derive(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

function checkExtension(filename) {
  if (extname(filename).toLowerCase() !== '.crewlink-backup') throw new CrewLinkError('profile/extension');
}

function bytesAt(fd, offset, length) {
  const bytes=Buffer.alloc(length);
  for (let i=0; i<length;) {
    const count=readSync(fd,bytes,i,length-i,offset+i);
    if (!count) invalid();
    i+=count;
  }
  return bytes;
}

function* records(rows) {
  const {createdAt,preferences,...tables}=rows;
  yield [createdAt,preferences,Object.keys(tables)];
  for (const [name,items] of Object.entries(tables)) {
    for (const row of items) yield [name,row];
  }
}

function save(filename, rows, header, cipher) {
  let fd;
  try {
    fd = openSync(filename, 'wx', 0o600);
    writeFileSync(fd, header);
    let pending=[];
    let bytes=0;
    function flush() {
      const plain=Buffer.from(pending.join(''));
      try {
        for(let i=0;i<plain.length;i+=chunkSize)
          writeFileSync(fd,cipher.update(plain.subarray(i,i+chunkSize)));
      } finally { plain.fill(0); }
      pending=[];
      bytes=0;
    }
    for (const record of records(rows)) {
      const line=JSON.stringify(record,omitCapabilities)+'\n';
      pending.push(line);
      bytes+=Buffer.byteLength(line);
      if (bytes>=chunkSize) flush();
    }
    if (bytes) flush();
    writeFileSync(fd,cipher.final());
    writeFileSync(fd,cipher.getAuthTag());
    fsyncSync(fd);
  } catch (error) {
    if (fd !== undefined) {
      closeSync(fd); fd = undefined;
      unlinkSync(filename);
    }
    if (error.code === 'EEXIST') throw new CrewLinkError('profile/exists');
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export async function writeBackup({ filename, passphrase, dataDir, actor, redact, runtime, preferences }) {
  requireOwner(actor);
  checkExtension(filename);
  const salt = randomBytes(16), iv = randomBytes(12);
  const header = Buffer.concat([magic, salt, iv]);
  const key = await keyFrom(passphrase, salt);
  try {
    const rows = snapshot(dataDir, actor, redact, runtime, preferences);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    save(filename, rows, header, cipher);
    return manifest(rows);
  } finally { key.fill(0); }
}

function reader(legacyFormat) {
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let rows, pending='';
  return {
    append(bytes) {
      pending+=decoder.decode(bytes,{stream:true});
      if (legacyFormat) return;
      let start=0;
      for (;;) {
        const end=pending.indexOf('\n',start);
        if (end<0) break;
        const [key,value,names]=JSON.parse(pending.slice(start,end));
        if (!rows) {
          rows={createdAt:key,preferences:value,...Object.fromEntries(names.map(name=>[name,[]]))};
        } else {
          if (!Object.hasOwn(rows,key) || !Array.isArray(rows[key])) invalid();
          rows[key].push(value);
        }
        start=end+1;
      }
      pending=pending.slice(start);
    },
    finish() {
      pending+=decoder.decode();
      if (legacyFormat) return JSON.parse(pending);
      if (pending || !rows) invalid();
      return rows;
    },
  };
}

export async function readBackup({ filename, passphrase, actor, expectedDigest }) {
  requireOwner(actor);
  checkExtension(filename);
  const fd=openSync(filename,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let key;
  try {
    const stat=fstatSync(fd);
    if (!stat.isFile() || stat.size<=headerSize+tagSize) invalid();
    const header=bytesAt(fd,0,headerSize), prefix=header.subarray(0,magic.length);
    const old=prefix.equals(legacy);
    if (!old && !prefix.equals(magic)) invalid();
    const end=stat.size-tagSize, tag=bytesAt(fd,end,tagSize);
    key=await keyFrom(passphrase,header.subarray(magic.length,magic.length+16));
    // The first pass authenticates the entire encrypted stream before any
    // JSON parsing. The second authenticates again before exposing the rows.
    function decrypt(output) {
      const hash=createHash('sha256').update(header);
      const decipher=createDecipheriv('aes-256-gcm',key,header.subarray(-12));
      decipher.setAAD(header);
      decipher.setAuthTag(tag);
      for (let offset=headerSize;offset<end;offset+=chunkSize) {
        const bytes=bytesAt(fd,offset,Math.min(chunkSize,end-offset));
        hash.update(bytes);
        const plain=decipher.update(bytes);
        try { output?.append(plain); } finally { plain.fill(0); }
      }
      const digest=hash.update(tag).digest('hex');
      if (fstatSync(fd).size!==stat.size || (expectedDigest && expectedDigest!==digest))
        throw new CrewLinkError('profile/changed');
      decipher.final();
      return digest;
    }
    const digest=decrypt();
    const output=reader(old);
    if (decrypt(output)!==digest) invalid();
    const rows=portable(output.finish(),actor);
    return {rows,digest,summary:manifest(rows)};
  } catch (error) {
    if (error instanceof CrewLinkError && ['profile/changed','profile/passphrase'].includes(error.code)) throw error;
    invalid();
  } finally { key?.fill(0);closeSync(fd); }
}
