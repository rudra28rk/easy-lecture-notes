import test from 'node:test';
import assert from 'node:assert/strict';
test('basic project integrity', async () => { const pkg = await import('../package.json', { with: { type: 'json' } }); assert.equal(pkg.default.name, 'lecture-to-study-pdf'); });

