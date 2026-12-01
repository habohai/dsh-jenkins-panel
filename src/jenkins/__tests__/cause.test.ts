import { describe, expect, it } from 'vitest'

import { triggerUserOf } from '../cause.js'

describe('triggerUserOf', () => {
  it('prefers UserIdCause and falls back to cause description', () => {
    expect(triggerUserOf({ actions: [{ causes: [{ userName: '张三', userId: 'u1' }] }] })).toBe('张三')
    expect(triggerUserOf({ actions: [{ causes: [{ userId: 'u1' }] }] })).toBe('u1')
    expect(triggerUserOf({ actions: [{ causes: [{ shortDescription: 'Started by timer' }] }] })).toBe('Started by timer')
    expect(triggerUserOf({})).toBeUndefined()
    expect(triggerUserOf(null)).toBeUndefined()
  })
})
