import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { childFolders, matchFolders, normalizeFolder, sourceFolders } from '../src/core/analysis/folders';

// the same for every language: a folder counts its source files, whatever they are written in
const FILES = ['main.c', 'src/net/socket.cpp', 'src/net/socket.hpp', 'src/net/http/client.py', 'src/app.py', 'tools/gen/make.py', 'lib/Net/x.c'];

describe('sidebar folders', () => {
  it('lists every folder holding source files with its count', () => {
    assert.deepEqual(sourceFolders(FILES), [
      { path: 'lib', files: 1 },
      { path: 'lib/Net', files: 1 },
      { path: 'src', files: 4 },
      { path: 'src/net', files: 3 },
      { path: 'src/net/http', files: 1 },
      { path: 'tools', files: 1 },
      { path: 'tools/gen', files: 1 },
    ]);
  });

  it('gives the folders directly inside one', () => {
    const all = sourceFolders(FILES);
    assert.deepEqual(childFolders(all, '').map((f) => f.path), ['lib', 'src', 'tools']);
    assert.deepEqual(childFolders(all, 'src').map((f) => f.path), ['src/net']);
    assert.deepEqual(childFolders(all, 'src/net/http'), []);
    // a name that only starts like the folder is not inside it
    assert.deepEqual(childFolders(sourceFolders(['src2/a.c', 'src/b.c']), 'src'), []);
  });

  it('matches what is typed: path start, then a name start, then anywhere; case ignored', () => {
    const all = sourceFolders(FILES);
    assert.deepEqual(matchFolders(all, 'src/n', 10).map((f) => f.path), ['src/net', 'src/net/http']);
    assert.deepEqual(matchFolders(all, 'net', 10).map((f) => f.path), ['lib/Net', 'src/net', 'src/net/http']);
    assert.deepEqual(matchFolders(all, 'en', 10).map((f) => f.path), ['tools/gen']);
    assert.deepEqual(matchFolders(all, '', 10).map((f) => f.path), ['lib', 'src', 'tools']);
    assert.equal(matchFolders(all, 'net', 1).length, 1);
  });

  it('makes a typed path a workspace path', () => {
    assert.equal(normalizeFolder('  ./src/net/ '), 'src/net');
    assert.equal(normalizeFolder('src\\net\\http'), 'src/net/http');
    assert.equal(normalizeFolder('src//net'), 'src/net');
    assert.equal(normalizeFolder('.'), '');
    assert.equal(normalizeFolder('/home/me/ws/src', '/home/me/ws'), 'src');
    assert.equal(normalizeFolder('/home/me/ws', '/home/me/ws/'), '');
    assert.equal(normalizeFolder('C:\\Work\\WS\\src', 'c:\\work\\ws'), 'src');
    // only a whole folder of the root is taken off
    assert.equal(normalizeFolder('/home/me/ws2/src', '/home/me/ws'), 'home/me/ws2/src');
  });
});
