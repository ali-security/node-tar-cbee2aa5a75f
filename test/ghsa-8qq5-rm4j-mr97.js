'use strict'
const t = require('tap')
const { lstatSync, readFileSync, readlinkSync, writeFileSync } = require('fs')
const { parse, resolve } = require('path')

const x = require('../lib/extract.js')
const Header = require('../lib/header.js')
const Pax = require('../lib/pax.js')
const normPath = require('../lib/normalize-windows-path.js')

const targetSym = '/some/absolute/path'
const absoluteWithDotDot = '/../a/target'

const dir = t.testdir({
  'secret.txt': 'ORIGINAL DATA',
  out: {},
})

const secretLinkpath = resolve(dir, 'secret.txt')
const out = resolve(dir, 'out')
const tarFile = resolve(dir, 'exploit.tar')

const header = h => {
  const buf = Buffer.alloc(512)
  new Header(h).encode(buf, 0)
  return buf
}

const getExploitTar = () => Buffer.concat([
  // the absolute linkpath goes in a pax header as well, so that it is not
  // truncated to 100 bytes when the test runs in a deeply nested dir.
  new Pax({ path: 'exploit_hard', linkpath: secretLinkpath }).encode(),
  header({
    path: 'exploit_hard',
    type: 'Link',
    size: 0,
    linkpath: secretLinkpath,
  }),
  header({
    path: 'sub/',
    type: 'Directory',
    size: 0,
  }),
  header({
    path: 'sub/exploit_sub',
    type: 'Link',
    size: 0,
    linkpath: '../secret.txt',
  }),
  header({
    path: 'exploit_sym',
    type: 'SymbolicLink',
    size: 0,
    linkpath: targetSym,
  }),
  header({
    path: 'secret.txt',
    type: 'SymbolicLink',
    linkpath: '../secret.txt',
  }),
  header({
    path: 'a/',
    type: 'Directory',
    mode: 0o755,
  }),
  header({
    path: 'a/link',
    type: 'SymbolicLink',
    linkpath: absoluteWithDotDot,
  }),
  header({
    path: 'a/winrootdotslink',
    type: 'SymbolicLink',
    linkpath: 'c:..\\foo\\bar',
  }),
  header({
    path: 'a/winrootdotsescapelink',
    type: 'SymbolicLink',
    linkpath: 'c:..\\..\\..\\..\\foo\\bar',
  }),
  Buffer.alloc(1024),
])

writeFileSync(tarFile, getExploitTar())

// the link error message holds the full paths, which differ per run, and
// async extraction does not report the warnings in a fixed order
const formatWarning = ([code, message]) => [
  code,
  /^ENOENT: no such file or directory, link /.test(message)
    ? 'ENOENT: no such file or directory, link'
    : message,
]
const sortWarnings = warnings => warnings.map(formatWarning)
  .sort((a, b) => a.join('\0').localeCompare(b.join('\0')))

const WARNINGS = []
t.before(() =>
  x({
    cwd: out,
    file: tarFile,
    onwarn: (code, message) => WARNINGS.push([code, message]),
  }),
)

t.test('warnings', async t => {
  // the root of the absolute hard link target is a drive on windows
  const secretRoot = normPath(parse(secretLinkpath).root)
  t.strictSame(sortWarnings(WARNINGS), sortWarnings([
    ['TAR_ENTRY_INFO', `stripping ${secretRoot} from absolute linkpath`],
    ['TAR_ENTRY_ERROR', 'ENOENT: no such file or directory, link '],
    ['TAR_ENTRY_ERROR', "linkpath contains '..'"],
    ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
    ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
    ['TAR_ENTRY_INFO', 'stripping / from absolute linkpath'],
    ['TAR_ENTRY_INFO', 'stripping c: from absolute linkpath'],
    ['TAR_ENTRY_ERROR', 'linkpath escapes extraction directory'],
  ]))
})

t.test('writefile exploits fail', async t => {
  writeFileSync(resolve(out, 'exploit_hard'), 'OVERWRITTEN')
  t.equal(readFileSync(resolve(dir, 'secret.txt'), 'utf8'), 'ORIGINAL DATA')

  writeFileSync(resolve(out, 'sub/exploit_sub'), 'OVERWRITTEN SUB')
  t.equal(readFileSync(resolve(dir, 'secret.txt'), 'utf8'), 'ORIGINAL DATA')
})

t.test('symlink escapes are sanitized', async t => {
  t.not(readlinkSync(resolve(out, 'exploit_sym')), targetSym)
  t.equal(normPath(readlinkSync(resolve(out, 'exploit_sym'))),
    'some/absolute/path')
  t.throws(() => lstatSync(resolve(out, 'secret.txt')), {
    code: 'ENOENT',
  })
})

t.test('absolute symlink with .. has prefix stripped', async t => {
  t.equal(
    normPath(readlinkSync(resolve(out, 'a/link'))),
    '../a/target',
    'symlink target should be normalized'
  )

  t.equal(
    normPath(readlinkSync(resolve(out, 'a/winrootdotslink'))),
    normPath('..\\foo\\bar'),
    'symlink target should be normalized'
  )
  t.throws(
    () => lstatSync(resolve(out, 'a/winrootdotsescapelink')),
    'escaping symlink is not created'
  )
})
