// Pure conversion between ~/.sidelit/config.json text and the editable form, keeping fields the form does not know.
import { AGENTS, type Agent } from '@shared/contract.ts'

type Json = Record<string, unknown>

export interface CoreForm {
  permission: string
  defaults: Record<Agent, { model: string; effort: string }>
  aliases: Array<{ id: string; key: string; value: string }>
  /** The parsed file, which carries the fields the form does not show. */
  base: Json
}

export const rowId = () => crypto.randomUUID()

const isObject = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)
const asObject = (value: unknown): Json => (isObject(value) ? value : {})
const asText = (value: unknown) => (typeof value === 'string' ? value : '')

/** JSON.stringify skips undefined, so an object left with nothing defined disappears with its key. */
const orOmit = (value: Json) => (Object.values(value).some((v) => v !== undefined) ? value : undefined)

/** Returns null when the text is not a JSON object. */
export function parseCoreForm(raw: string): CoreForm | null {
  let base: unknown
  try {
    base = JSON.parse(raw.trim() || '{}')
  } catch {
    return null
  }
  if (!isObject(base)) return null
  const defaults = asObject(base.defaults)
  return {
    base,
    permission: asText(base.permission),
    defaults: Object.fromEntries(
      AGENTS.map((agent) => {
        const { model, effort } = asObject(defaults[agent])
        return [agent, { model: asText(model), effort: asText(effort) }]
      }),
    ) as CoreForm['defaults'],
    aliases: Object.entries(asObject(base.aliases)).map(([key, value]) => ({
      id: rowId(),
      key,
      value: String(value ?? ''),
    })),
  }
}

export function buildCoreJson({ base, permission, defaults, aliases }: CoreForm): string {
  const known = asObject(base.defaults)
  const entries = AGENTS.map((agent) => [
    agent,
    orOmit({
      ...asObject(known[agent]),
      model: defaults[agent].model.trim() || undefined,
      effort: defaults[agent].effort.trim() || undefined,
    }),
  ])
  const named = aliases.map(({ key, value }) => [key.trim(), value.trim()]).filter(([key, value]) => key && value)
  const config = {
    ...base,
    permission: permission || undefined,
    defaults: orOmit({ ...known, ...Object.fromEntries(entries) }),
    aliases: orOmit(Object.fromEntries(named)),
  }
  return `${JSON.stringify(config, null, 2)}\n`
}
