import { test } from 'node:test';
import assert from 'node:assert/strict';
import { urlForLog } from '../core/logger.mjs';

test('urlForLog hides OAuth codes, states and tokens, and keeps the rest of the url', () => {
  assert.equal(urlForLog('/auth/google/callback?code=4/abc&state=xyz&scope=email'),
    '/auth/google/callback?code=[redacted]&state=[redacted]&scope=email');
  assert.equal(urlForLog('/kb/issues?state=open'), '/kb/issues?state=open', 'an issue filter stays readable');
  assert.equal(urlForLog('/auth/me?state=xyz'), '/auth/me?state=[redacted]', 'an auth path never logs state');
  assert.equal(urlForLog('/oauth2/callback?code=c&state=s'), '/oauth2/callback?code=[redacted]&state=[redacted]', 'the private Google listener too');
  assert.equal(urlForLog('/x?a=1;client_secret=s;key=k'), '/x?a=1;client_secret=[redacted];key=[redacted]');
  assert.equal(urlForLog('/kb/x?Token=t1#frag'), '/kb/x?Token=[redacted]#frag');
  assert.equal(urlForLog('/kb/search?q=code&barcode=1'), '/kb/search?q=code&barcode=1');
  assert.equal(urlForLog(undefined), '');
});
