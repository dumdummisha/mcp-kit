import { describe, expect, it } from 'vitest'

import { loginRequiredHint } from '../src/login-hint.js'

describe('[login-hint] loginRequiredHint', () => {
  it('should open with the stop line and give both the interactive step and the blocker', () => {
    // Act
    const hint = loginRequiredHint({ interactive: 'Run `example login`.', blocker: 'Example is not signed in' })

    // Assert
    expect(hint).toBe(
      'STOP - do not look for the credential elsewhere. Interactive session with the human present: Run ' +
        '`example login`. Non-interactive worker: STOP and report BLOCKED: Example is not signed in.'
    )
  })
})
