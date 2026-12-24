import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { clipboardPaths, readAttachments } from '../electron/clipboard-attachments.mjs';

function clipboard(...entries) {
  return { read: async () => entries.map(values => ({
    types: Object.keys(values),
    getType: async type => new Blob([values[type]]),
  })) };
}

test('macOS file URLs decode each item once and take priority over thumbnail and text', async () => {
  const type = 'electron application/osclipboard;format="public.file-url"';
  const result = await readAttachments(clipboard(
    { [type]: 'file:///Users/test/%E6%8A%A5%20%23.pdf', 'image/png': 'preview' },
    { [type]: 'file://localhost/tmp/b.docx\0' },
  ), 'darwin');
  assert.deepEqual(result.paths, ['/Users/test/报 #.pdf', '/tmp/b.docx']);
  assert.deepEqual(await readAttachments(clipboard({ 'text/plain': '/tmp/a.pdf' }), 'darwin'), {});
  await assert.rejects(readAttachments(clipboard({ [type]: 'https://example.org', 'image/png': 'preview' }), 'darwin'),
    { code: 'attachment/clipboard-invalid' });
});

test('macOS XML and binary filename lists preserve all paths before single URL fallback', { skip: process.platform !== 'darwin' }, async () => {
  const xml = '<plist version="1.0"><array><string>/tmp/表 &amp; 1.xlsx</string><string>/tmp/2.zip</string></array></plist>';
  const binary = execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '-o', '-', '-'], { input: xml });
  for (const bytes of [Buffer.from(xml), binary]) {
    const result = await readAttachments(clipboard({ NSFilenamesPboardType: bytes, 'public.file-url': 'file:///tmp/2.zip' }), 'darwin');
    assert.deepEqual(result.paths, ['/tmp/表 & 1.xlsx', '/tmp/2.zip']);
  }
});

test('Windows FileNameW and Unicode DROPFILES support multiple drives and trailing NULs', async () => {
  const paths = ['C:\\资料\\a.docx', 'D:\\b c.xlsx'];
  const wide = Buffer.from(paths.join('\0') + '\0\0', 'utf16le');
  assert.deepEqual(clipboardPaths('FileNameW', wide), paths);
  const header = Buffer.alloc(20);
  header.writeUInt32LE(20);
  header.writeUInt32LE(1, 16);
  const result = await readAttachments(clipboard({ 'electron application/osclipboard;format="CF_HDROP"': Buffer.concat([header, wide]),
    FileNameW: Buffer.from(paths[0], 'utf16le'), 'image/png': 'preview' }), 'win32');
  assert.deepEqual(result.paths, paths);
  assert.throws(() => clipboardPaths('FileNameW', Buffer.from('relative.txt', 'utf16le')));
  assert.deepEqual(await readAttachments(clipboard({ 'image/png': 'image' }), 'win32'), { data: Buffer.from('image') });
});

test('Electron normalized URI lists handle both platforms and ignore web links', async () => {
  const entries = clipboard({ 'text/uri-list': 'file:///C:/a%20b.pdf\r\nfile:///D:/c.xlsx' });
  assert.deepEqual((await readAttachments(entries, 'win32')).paths, ['C:\\a b.pdf', 'D:\\c.xlsx']);
  assert.deepEqual((await readAttachments(entries, 'darwin')).paths, ['/C:/a b.pdf', '/D:/c.xlsx']);
  assert.deepEqual(await readAttachments(clipboard({ 'text/uri-list': 'https://example.org' }), 'darwin'), {});
});
