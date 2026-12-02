import { describe, expect, it } from 'vitest'

import {
  digestOfImage,
  parseCommitFromImage,
  parseCommitFromTag,
  parseTagTimestamp,
  sameCommit,
  tagBranchOf,
  tagOfImage,
} from '../tag.js'

describe('tagOfImage', () => {
  it('取 tag（忽略 registry 端口与 digest）', () => {
    expect(tagOfImage('registry-dx.wair.ac.cn:5000/taichu-studio/taichu-studio:dev-564fe78-202612011833-amd')).toBe(
      'dev-564fe78-202612011833-amd',
    )
    expect(tagOfImage('taichu-web:dev-8537505-202612011833-amd')).toBe('dev-8537505-202612011833-amd')
    expect(tagOfImage('repo/name@sha256:' + 'a'.repeat(64))).toBe('')
    expect(tagOfImage('repo/name')).toBe('')
  })
})

describe('parseCommitFromTag（需求 §11：覆盖 ai-dx tag 形态，解析不出返回 null）', () => {
  it('从 dev-<sha7>-<timestamp>-amd 解析 commit', () => {
    expect(parseCommitFromTag('dev-564fe78-202612011833-amd')).toBe('564fe78')
    expect(parseCommitFromTag('dev-8537505-202612011833-amd')).toBe('8537505')
  })

  it('纯数字时间戳不能被当成 commit', () => {
    expect(parseCommitFromTag('202612011833')).toBeNull()
    expect(parseCommitFromTag('dev-202612011833-amd')).toBeNull()
  })

  it('支持 40 位 sha 并截前 7 位', () => {
    expect(parseCommitFromTag(`release-${'a1b2c3d4'.repeat(5)}-amd`)).toBe('a1b2c3d')
  })

  it('解析不出返回 null，不猜', () => {
    expect(parseCommitFromTag('latest')).toBeNull()
    expect(parseCommitFromTag('v1.2.3')).toBeNull()
    expect(parseCommitFromTag('')).toBeNull()
  })

  it('parseCommitFromImage 走 tag', () => {
    expect(parseCommitFromImage('reg/a/b:dev-564fe78-202612011833-amd')).toBe('564fe78')
  })
})

describe('digestOfImage', () => {
  it('只接受合法 sha256', () => {
    expect(digestOfImage(`repo/name@sha256:${'b'.repeat(64)}`)).toBe(`sha256:${'b'.repeat(64)}`)
    expect(digestOfImage('repo/name:tag')).toBeNull()
    expect(digestOfImage('repo/name@sha256:short')).toBeNull()
  })
})

describe('sameCommit', () => {
  it('按前 7 位比较；空值不相等', () => {
    expect(sameCommit('564fe789abc', '564fe78')).toBe(true)
    expect(sameCommit('564fe78', '8537505')).toBe(false)
    expect(sameCommit(null, '564fe78')).toBe(false)
    expect(sameCommit('abc', 'abc')).toBe(false)
  })
})

describe('parseTagTimestamp（+08:00 解释，用于 isCurrent 时间窗口）', () => {
  it('解析 YYYYMMDDHHmm 段', () => {
    expect(parseTagTimestamp('dev-564fe78-202612011833-amd')).toBe(Date.UTC(2026, 11, 1, 10, 33))
    expect(parseTagTimestamp('dev-564fe78-202612020900-amd')).toBe(Date.UTC(2026, 11, 2, 1, 0))
  })

  it('没有时间戳段返回 null', () => {
    expect(parseTagTimestamp('dev-564fe78-amd')).toBeNull()
    expect(parseTagTimestamp('latest')).toBeNull()
  })
})

describe('tagBranchOf', () => {
  it('取分支前缀，跳过 sha/时间戳/架构', () => {
    expect(tagBranchOf('dev-564fe78-202612011833-amd')).toBe('dev')
    expect(tagBranchOf('release-v10-8537505-202612011833-amd')).toBe('release')
    expect(tagBranchOf('564fe78-202612011833-amd')).toBeNull()
  })
})