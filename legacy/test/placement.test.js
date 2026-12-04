import test from 'node:test';
import assert from 'node:assert/strict';
import { readPlacement, besideBounds, appWindowCommand } from '../src/placement.js';

// Three monitors side by side, as on a real desk: the app is on the middle one.
const middle = { left: 1920, top: 0, width: 1512, height: 944 };

test('Chrome takes the right half when the app is on the left half', () => {
  const bounds = besideBounds({ ...middle, appLeft: 1920, appWidth: 700 });
  assert.deepEqual(bounds, { left: 1920 + 756, top: 0, width: 756, height: 944 });
});

test('Chrome takes the left half when the app is on the right half', () => {
  const bounds = besideBounds({ ...middle, appLeft: 1920 + 800, appWidth: 700 });
  assert.deepEqual(bounds, { left: 1920, top: 0, width: 756, height: 944 });
});

test('without the app position, the right half of the screen', () => {
  const bounds = besideBounds({ left: 0, top: 25, width: 1920, height: 1055 });
  assert.deepEqual(bounds, { left: 960, top: 25, width: 960, height: 1055 });
});

test('a screen to the left of the main one has negative coordinates and still works', () => {
  const bounds = besideBounds({ left: -1080, top: -400, width: 1080, height: 1920, appLeft: -1080, appWidth: 500 });
  assert.deepEqual(bounds, { left: -540, top: -400, width: 540, height: 1920 });
});

test('the reported placement is kept when every number is sane', () => {
  const raw = { left: 1920, top: 0, width: 1512, height: 944, appLeft: 1920.4, appWidth: 700 };
  assert.deepEqual(readPlacement(raw), { ...raw, appLeft: 1920 });
});

test('anything that is not a sane set of numbers is dropped', () => {
  const good = { left: 0, top: 0, width: 1920, height: 1080, appLeft: 0, appWidth: 900 };
  assert.equal(readPlacement(undefined), undefined);
  assert.equal(readPlacement('left'), undefined);
  assert.equal(readPlacement({ ...good, width: '1920' }), undefined);
  assert.equal(readPlacement({ ...good, left: Number.NaN }), undefined);
  assert.equal(readPlacement({ ...good, top: 1e9 }), undefined);
  assert.equal(readPlacement({ ...good, height: 10 }), undefined);
  assert.equal(readPlacement({ ...good, appWidth: 0 }), undefined);
  const { appLeft, ...missing } = good;
  assert.equal(readPlacement(missing), undefined);
});

test('on a Mac with Chrome, the app opens in a Chrome window of its own', () => {
  const run = appWindowCommand('http://localhost:4173', 'darwin', (p) => p === '/Applications/Google Chrome.app');
  assert.deepEqual(run, {
    command: 'open',
    args: ['-na', '/Applications/Google Chrome.app', '--args', '--app=http://localhost:4173/?window=app'],
  });
});

test('on Windows, Chrome itself is started with the app window flag', () => {
  const exe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const run = appWindowCommand('http://localhost:4173', 'win32', (p) => p === exe);
  assert.deepEqual(run, { command: exe, args: ['--app=http://localhost:4173/?window=app'] });
});

test('without Chrome, nothing: the default browser opens a tab as before', () => {
  assert.equal(appWindowCommand('http://localhost:4173', 'darwin', () => false), undefined);
  assert.equal(appWindowCommand('http://localhost:4173', 'freebsd', () => true), undefined);
});
