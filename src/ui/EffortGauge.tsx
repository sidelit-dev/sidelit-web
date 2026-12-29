// Reasoning effort as a small rotary dial: the further it is turned, the harder the agent thinks.
import { t } from '../i18n'

/** How far each level turns the dial. Beyond the scale, the arc closes into a full circle. */
const LEVELS: Record<string, number> = { minimal: 0.12, low: 0.25, medium: 0.5, high: 0.75, xhigh: 1 }
const PEAKS = ['max', 'ultra', 'persistent']
const SWEEP_DEGREES = 240
/** 240° around (8, 8), open at the bottom. */
const ARC = 'M2.8 11A6 6 0 1 1 13.2 11'

const tierOf = (effort = '') => effort.trim().toLowerCase()

export const isKnownEffort = (effort: string) => tierOf(effort) in LEVELS || PEAKS.includes(tierOf(effort))

/** Shows nothing for an effort it does not know. `named` spells the level out next to the dial. */
export function EffortGauge({ effort = '', named = true }: { effort?: string; named?: boolean }) {
  if (!isKnownEffort(effort)) return null
  const tier = tierOf(effort)
  const turn = LEVELS[tier]
  const label = t('effort.level', { effort: tier })
  return (
    <span role="img" aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-[4px]">
      <svg
        width="15"
        height="15"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        aria-hidden="true"
      >
        {turn ? (
          <>
            <path d={ARC} opacity="0.27" />
            <path d={ARC} pathLength="100" strokeDasharray={`${turn * 100} 200`} />
            <path d="M8 8V5.2" transform={`rotate(${SWEEP_DEGREES * (turn - 0.5)} 8 8)`} />
          </>
        ) : (
          <>
            <circle cx="8" cy="8" r="6" />
            <circle cx="8" cy="8" r="1.8" fill="currentColor" stroke="none" />
          </>
        )}
      </svg>
      {named && <span className="font-mono text-[11.5px] leading-none">{tier}</span>}
    </span>
  )
}
