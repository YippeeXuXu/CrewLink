// Compile a single input buffer. Never resolve imports or run the result.
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
try {
  const source = readFileSync(0, 'utf8');
  process.stdout.write(stripTypeScriptTypes(source, { mode:'transform' }));
} catch {
  process.exitCode = 1;
}
