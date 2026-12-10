import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { LOCK_PATH, findList, formatLock, parseLock, rawFileUrl, validateLock } from './lists-lock.mjs';

const sha = c => c.repeat(64);
const lock = () => ({
  lists: [
    {
      id: 'one',
      name: 'One',
      repository: 'owner/one',
      license: 'MIT',
      defaultEnabled: true,
      commit: 'a'.repeat(40),
      output: 'one.txt',
      files: [{ path: 'list.txt', sha256: sha('b') }],
    },
    {
      id: 'two',
      name: 'Two',
      repository: 'owner/two',
      license: 'CC0-1.0',
      source: 'https://two.test/list.txt',
      defaultEnabled: false,
      commit: 'c'.repeat(40),
      output: 'two.txt',
      files: [
        { path: 'dir/a.txt', sha256: sha('d') },
        { path: 'dir/b.txt', sha256: sha('e') },
      ],
    },
    {
      id: 'three',
      name: 'Three',
      repository: 'owner/three',
      license: 'CC0-1.0',
      defaultEnabled: true,
      branch: 'gh-pages',
      commit: 'f'.repeat(40),
      strict: true,
      output: 'three.txt',
      files: [{ path: 'three-hosts.txt', sha256: sha('9') }],
    },
  ],
});

describe('lists-lock', () => {
  it('accepts the repository lock and formats it byte for byte', () => {
    const text = readFileSync(LOCK_PATH, 'utf8');
    assert.equal(formatLock(parseLock(text)), text);
  });

  it('round-trips through formatLock', () => {
    assert.deepEqual(parseLock(formatLock(lock())), lock());
  });

  it('rejects malformed entries', () => {
    const cases = [
      [l => { l.lists[0].commit = 'main'; }, /invalid commit/],
      [l => { l.lists[0].files[0].sha256 = 'x'; }, /invalid sha256/],
      [l => { l.lists[1].id = 'one'; }, /duplicate id/],
      [l => { l.lists[1].output = 'one.txt'; }, /duplicate output/],
      [l => { delete l.lists[0].license; }, /missing license/],
      [l => { l.lists[0].defaultEnabled = 'yes'; }, /defaultEnabled must be true or false/],
      [l => { l.lists[0].extra = 1; }, /unknown key "extra"/],
      [l => { delete l.lists[1].source; }, /needs a source URL/],
      [l => { l.lists[0].files[0].path = '../x.txt'; }, /invalid or duplicate path/],
      [l => { l.lists = []; }, /non-empty "lists"/],
      [l => { l.lists[2].branch = 'a b'; }, /invalid branch/],
      [l => { l.lists[2].strict = false; }, /strict must be true/],
    ];
    for (const [mutate, pattern] of cases) {
      const value = lock();
      mutate(value);
      assert.throws(() => validateLock(value), pattern);
    }
  });

  it('finds lists by id and builds raw URLs at the pinned commit', () => {
    const two = findList(lock(), 'two');
    assert.equal(rawFileUrl(two, 'dir/a.txt'), `https://raw.githubusercontent.com/owner/two/${'c'.repeat(40)}/dir/a.txt`);
    assert.throws(() => findList(lock(), 'four'), /no list with id "four"/);
  });
});
