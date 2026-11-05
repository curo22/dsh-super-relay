import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const orig = readFileSync(join(repo, 'lib/guard.js'), 'utf8');
writeFileSync(join(repo, 'lib/guard.broken.bak'), orig);
writeFileSync(join(repo, 'lib/guard.js'), orig.replaceAll(".split('@').join('(at)')", ".split('@').join('AT')"));

const m = await import(new URL('file:///' + join(repo, 'test/cases.js').replaceAll('\\', '/')));
const failures = [];
for (const testCase of m.CASES) {
  try {
    const detail = await testCase.run();
    if (detail !== undefined) failures.push(`${testCase.name}: ${detail}`);
  } catch (e) {
    failures.push(`${testCase.name}: ${e.message}`);
  }
}
writeFileSync(join(repo, 'lib/guard.js'), orig);
unlinkSync(join(repo, 'lib/guard.broken.bak'));
console.log(failures.length === 0 ? '全绿 → QA 的指控成立（自检无效）' : `红了 ${failures.length} 条 → 自检有效`);
for (const f of failures) console.log('  -', f);
