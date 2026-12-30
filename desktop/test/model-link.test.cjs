const assert = require('node:assert/strict')
const test = require('node:test')
const { modelLinkCode } = require('../model-link.cjs')

test('only accepts a single-use code, never a website, arbitrary action or token', () => {
  const code = 'ABCDEF234567ABCD'
  const link = 'shotfilm-link://connect/' + code
  assert.equal(modelLinkCode(['ShotFilm.exe', link, '--flag']), code)
  assert.equal(modelLinkCode([link + '/']), code)
  for (const arg of [link + '?grant=true', link + '#extra', link + '/file', link + '1',
    'shotfilm-link://other/' + code, 'shotfilm://app/' + code, 'https://example.com/' + link, '--flag=' + link]) {
    assert.equal(modelLinkCode([arg]), '')
  }
})
