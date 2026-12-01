/** 从 Jenkins build actions[].causes 提取触发用户/原因。 */
import type { BuildInfo } from './types.js'

export function triggerUserOf(info: Pick<BuildInfo, 'actions'> | null | undefined): string | undefined {
  const causes = info?.actions?.flatMap((action) => action.causes ?? []) ?? []
  const user = causes.find(
    (cause) => typeof cause.userName === 'string' || typeof cause.userId === 'string',
  )
  if (user !== undefined) return user.userName ?? user.userId
  return causes
    .map((cause) => cause.shortDescription)
    .find((label): label is string => typeof label === 'string' && label !== '')
}
