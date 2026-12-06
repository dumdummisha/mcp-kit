import { describe, expect, it } from 'vitest'

import { shownPath } from '../src/format.js'

describe('[format] shownPath', () => {
  it.for([
    ['/Users/ada', '~'],
    ['/Users/ada/.misha-example/api-key', '~/.misha-example/api-key'],
    ['/Users/adam/file', '/Users/adam/file'],
    ['/tmp/file', '/tmp/file'],
  ])('should show %s as %s', ([path, shown]) => {
    expect(shownPath(path ?? '', '/Users/ada')).toBe(shown)
  })
})
