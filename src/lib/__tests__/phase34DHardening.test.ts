import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(process.cwd());

describe('Phase 3.4D — AdminPanel Listener Lifecycle & Service Worker Hardening', () => {
  it('AdminPanel uses stable primitive deps, at most 2 realtime listeners, getDocs for static collections, and deterministic cleanup', () => {
    const adminSource = fs.readFileSync(path.join(ROOT, 'src/pages/AdminPanel.tsx'), 'utf8');

    const onSnapshotMatches = adminSource.match(/\bonSnapshot\s*\(/g) ?? [];
    assert.equal(onSnapshotMatches.length, 1, 'Only menuQuery should use direct onSnapshot in AdminPanel');
    assert.match(adminSource, /subscribeToOrders\s*\(/);
    assert.match(adminSource, /getDocs\s*\(/);
    assert.match(adminSource, /\[userProfile\?\.userId,\s*userProfile\?\.role,\s*authLoading\]/);
    assert.match(adminSource, /let active = true;/);
    assert.match(adminSource, /active = false;\s*\r?\n\s*unsubscribeMenu\(\);/);
  });

  it('Service Worker isolates /api/platform/ as NetworkOnly, excludes navigations from NetworkOnly, and handles errors safely', () => {
    const swSource = fs.readFileSync(path.join(ROOT, 'src/sw.ts'), 'utf8');

    assert.match(swSource, /request\.mode !== 'navigate'/);
    assert.match(swSource, /url\.pathname\.startsWith\('\/api\/platform\/'\)/);
    assert.match(swSource, /handlerDidError/);
    assert.match(swSource, /status:\s*503/);
    assert.doesNotMatch(swSource, /return Response\.error\(\);/);
  });

  it('vite.config.ts does not ignore checkout chunks from precaching', () => {
    const viteSource = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
    assert.doesNotMatch(viteSource, /assets\/checkout-\*\.js/);
  });
});
