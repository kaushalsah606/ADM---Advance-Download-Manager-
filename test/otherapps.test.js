'use strict';
// "Slow down while I use other programs": the global limiter follows the program that has the focus.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Manager } = require('../src/manager');
const { isOtherApp } = require('../src/foreground');

process.env.ADM_NO_FOREGROUND = '1'; // the tests drive the focus themselves instead of starting the Windows watcher
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'advance-download-manager-fg-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test('own windows do not count as "other programs"', () => {
  assert.strictEqual(isOtherApp('chrome'), true);
  assert.strictEqual(isOtherApp('AdvanceDownloadManager'), false);
  assert.strictEqual(isOtherApp('adm-engine'), false);
  assert.strictEqual(isOtherApp(''), false);
});

test('the cap applies only while another program has the focus, and never exceeds the normal limit', () => {
  const m = new Manager({ dataDir: path.join(tmp, 'a') }).load();
  m.setSettings({ limiterOn: false, otherAppsLimit: { enabled: true, speedLimit: 200 * 1024 } });
  assert.strictEqual(m.limiter.rate, 0);
  m._onForeground('chrome');
  assert.strictEqual(m.limiter.rate, 200 * 1024);
  m._onForeground('AdvanceDownloadManager');
  assert.strictEqual(m.limiter.rate, 0);
  m.setSettings({ limiterOn: true, speedLimit: 100 * 1024 });
  m._onForeground('code');
  assert.strictEqual(m.limiter.rate, 100 * 1024, 'the lower of the two limits wins');
  m.setSettings({ speedLimit: 900 * 1024 });
  assert.strictEqual(m.limiter.rate, 200 * 1024);
  m.setSettings({ otherAppsLimit: { enabled: false, speedLimit: 200 * 1024 } });
  assert.strictEqual(m.limiter.rate, 900 * 1024, 'switched off: back to the normal limit');
});
