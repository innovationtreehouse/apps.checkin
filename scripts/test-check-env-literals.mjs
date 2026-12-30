#!/usr/bin/env node
import assert from 'node:assert/strict';
import { findLiterals } from './check-env-literals.mjs';

assert.deepEqual(findLiterals('a@example.com b@sub.example.org c@x.test d@deleted.invalid'), []);
assert.deepEqual(findLiterals('Co-Authored-By: Claude <noreply@anthropic.com> 1+me@users.noreply.github.com'), []);
assert.deepEqual(findLiterals('git clone git@github.com:o/r.git; SHOP=your-store.myshopify.com'), []);
assert.deepEqual(findLiterals('MAILBOX: ops@x.org'), ['ops@x.org']);
assert.deepEqual(findLiterals('STORE: real-store.myshopify.com'), ['real-store.myshopify.com']);
assert.deepEqual(findLiterals('https://ops.innovationtreehouse.org/x'), ['ops.innovationtreehouse.org']);
assert.deepEqual(findLiterals('to: dev@innovationtreehouse.org'), ['dev@innovationtreehouse.org']);
assert.deepEqual(findLiterals('`${user}@innovationtreehouse.org`'), ['innovationtreehouse.org']);
assert.deepEqual(findLiterals('endsWith("@innovationtreehouse.org")'), ['innovationtreehouse.org']);
assert.deepEqual(findLiterals('host: notinnovationtreehouse.org'), []);
console.log('test-check-env-literals: ok');
