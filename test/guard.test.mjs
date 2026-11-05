/**
 * dsh-super-relay — 改写引擎回归测试
 *
 *   node --test test/
 *
 * 用例本体在 test/cases.js，这里只负责把它们接到 node:test 上。
 * 分开的理由：bin/relay.mjs selftest 也要跑同一批用例，
 * 不能让两处各写一套期望值。
 */

import { test } from 'node:test';

import { CASES } from './cases.js';

for (const testCase of CASES) {
  test(testCase.name, async () => {
    const detail = await testCase.run();
    if (detail !== undefined) throw new Error(detail);
  });
}
