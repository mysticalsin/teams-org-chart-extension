import test from 'node:test';
import assert from 'node:assert/strict';
import { isProfileInUse } from '../src/browser.js';

/* The bug that motivated these tests: closing the Chrome window left the process
   alive holding the .session lock. The server dropped the reference without
   closing the context and tried to relaunch at the same instant -- Chrome
   refused, and the only way out left for the user was to restart the whole
   application. */

test('recognizes the ways Chrome refuses a busy profile', () => {
  assert.ok(isProfileInUse(new Error('Failed to create a ProcessSingleton for your profile directory.')));
  assert.ok(isProfileInUse(new Error('The profile appears to be already in use')));
  assert.ok(isProfileInUse(new Error('Failed to remove SingletonLock')));
});

test('the comparison ignores the case of the messages', () => {
  assert.ok(isProfileInUse(new Error('processsingleton')));
  assert.ok(isProfileInUse(new Error('ALREADY IN USE')));
});

// Retrying only makes sense for the lock: any other error has another cause, and
// waiting 15s for it would only delay the message the user needs to read.
test('other Chrome errors do not enter the wait loop', () => {
  assert.ok(!isProfileInUse(new Error('Executable doesn’t exist at /Applications/Google Chrome.app')));
  assert.ok(!isProfileInUse(new Error('net::ERR_INTERNET_DISCONNECTED')));
});

test('an error without a message does not break the check', () => {
  assert.ok(!isProfileInUse(undefined));
  assert.ok(!isProfileInUse({}));
  assert.ok(!isProfileInUse(new Error('')));
});
