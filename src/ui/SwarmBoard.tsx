// Read-only Swarm shared message board: collapsible goal/threads, live-verified member chips, and #seq editorial ledger.
import type { Session, SwarmMember, SwarmPlan, SwarmPost, SwarmSnapshot } from '@shared/contract.ts'
import { Check, ChevronDown, ChevronRight, Target } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n'
import { compactModel, formatAge } from '../store/format'
import { AgentMark } from './icons'
import { Button } from './kit'
import type { OnOpenLink } from './Markdown'

const FOLLOW_THRESHOLD_PX = 24
const JUMP_PILL_DISTANCE_PX = 280
const MAX_COLLAPSED_CHIPS = 10
const POST_TOKEN_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[done\]|\[stall\]|conversation:\/\/[a-z0-9-]+|@[a-z0-9][a-z0-9_-]{0,31}|#\d+)/gi

export interface SwarmBoardProps {
  swarm: SwarmSnapshot | null | undefined
  loading?: boolean
  error?: string
  modal: boolean
  findSession: (selfKey?: string) => Session | undefined
  onSelectSession: (session: Session) => void
  onRetry?: () => void
  onOpenLink?: OnOpenLink
}

function formatPostTime(raw?: string): string {
  if (!raw) return ''
  const match = raw.match(/\b(\d{2}:\d{2})(?::\d{2})?\b/)
  if (match) return match[1]
  const parsed = Date.parse(raw)
  if (!Number.isFinite(parsed)) return raw.slice(0, 16)
  return new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(parsed)
}

interface PostGroup {
  key: string
  agent: string
  time: string
  posts: SwarmPost[]
}

function groupPosts(posts: SwarmPost[]): PostGroup[] {
  const groups: PostGroup[] = []
  for (const post of posts) {
    const last = groups.at(-1)
    if (last && last.agent === post.agent) {
      last.posts.push(post)
    } else {
      groups.push({
        key: `${post.seq}:${post.agent}`,
        agent: post.agent,
        time: formatPostTime(post.time),
        posts: [post],
      })
    }
  }
  return groups
}

function renderInlineLine(
  line: string,
  knownMembers: ReadonlySet<string>,
  sessionByMember: ReadonlyMap<string, Session>,
  knownSeqs: ReadonlySet<number>,
  onSelectSession: (session: Session) => void,
  onJumpSeq: (seq: number) => void,
  onOpenLink?: OnOpenLink,
): ReactNode[] {
  const out: ReactNode[] = []
  let lastIndex = 0
  let tokenKey = 0
  POST_TOKEN_RE.lastIndex = 0
  for (const match of line.matchAll(POST_TOKEN_RE)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) out.push(line.slice(lastIndex, idx))
    const raw = match[0]
    const lower = raw.toLowerCase()
    const key = ++tokenKey

    if (raw.startsWith('`') && raw.endsWith('`')) {
      out.push(
        <code
          key={key}
          className="rounded-[4px] bg-[light-dark(rgb(22_23_26_/_0.06),rgb(255_255_255_/_0.07))] px-[4px] py-[1px] font-mono text-[0.88em] text-[var(--ink)]"
        >
          {raw.slice(1, -1)}
        </code>,
      )
    } else if (raw.startsWith('**') && raw.endsWith('**')) {
      out.push(
        <strong key={key} className="font-semibold text-[var(--ink)]">
          {raw.slice(2, -2)}
        </strong>,
      )
    } else if (lower === '[done]') {
      out.push(
        <span key={key} className="done-badge">
          <Check size={10} aria-hidden="true" />
          {t('swarm.doneBadge')}
        </span>,
      )
    } else if (lower === '[stall]') {
      out.push(
        <span key={key} className="stall-badge">
          {t('swarm.stallBadge')}
        </span>,
      )
    } else if (lower.startsWith('conversation://')) {
      out.push(
        <a
          key={key}
          href={raw}
          onClick={(event) => {
            event.preventDefault()
            onOpenLink?.(raw)
          }}
          className="mention"
        >
          {raw}
        </a>,
      )
    } else if (raw.startsWith('@')) {
      const name = raw.slice(1)
      const target = sessionByMember.get(name)
      if (target) {
        out.push(
          <button key={key} type="button" onClick={() => onSelectSession(target)} className="mention cursor-pointer">
            {raw}
          </button>,
        )
      } else if (knownMembers.has(name) || name === 'all' || name === 'coordinator') {
        out.push(
          <span key={key} className="mention">
            {raw}
          </span>,
        )
      } else {
        out.push(raw)
      }
    } else if (raw.startsWith('#')) {
      const seq = Number(raw.slice(1))
      if (knownSeqs.has(seq)) {
        out.push(
          <button key={key} type="button" onClick={() => onJumpSeq(seq)} className="seq-ref cursor-pointer">
            {raw}
          </button>,
        )
      } else {
        out.push(raw)
      }
    } else {
      out.push(raw)
    }
    lastIndex = idx + raw.length
  }
  if (lastIndex < line.length) out.push(line.slice(lastIndex))
  return out
}

function MemberStatus({ session }: { session?: Session }) {
  const live = session !== undefined && session.status !== 'idle'
  if (live) {
    return (
      <span className="led size-[5px]!">
        <span className="sr-only">{t('state.running')}</span>
      </span>
    )
  }
  return null
}

function hasSwarmPlan(plan?: SwarmPlan): plan is SwarmPlan {
  return Boolean(
    plan && (plan.goalTitle || plan.goalLine || plan.threads.length > 0 || Object.keys(plan.tasks).length > 0),
  )
}

/** Collapsible goal & thread summary strip shared by the Swarm Board and Collaboration Stream. */
export function SwarmGoalStrip({ plan, fallbackTitle }: { plan?: SwarmPlan; fallbackTitle?: string }) {
  const [goalOpen, setGoalOpen] = useState(false)
  if (!hasSwarmPlan(plan)) return null
  const title = plan.goalTitle || fallbackTitle || t('swarm.goal')
  const expandable = Boolean(plan.goalLine || plan.threads.length > 0)
  return (
    <div className="shrink-0 border-b border-[var(--line)] bg-[var(--inset)]">
      <button
        type="button"
        disabled={!expandable}
        aria-expanded={expandable ? goalOpen : undefined}
        onClick={() => expandable && setGoalOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-[12px] text-[var(--ink-2)] enabled:cursor-pointer enabled:hover:bg-[var(--hover)]"
      >
        <Target size={12} className="shrink-0 text-[var(--ink-3)]" aria-hidden="true" />
        <strong className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">{title}</strong>
        {expandable && (
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--ink-4)]">
            {plan.threads.length > 0 && t('swarm.threads', { n: plan.threads.length })}
            {goalOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        )}
      </button>
      {goalOpen && expandable && (
        <div className="border-t border-[var(--line)] px-3.5 pt-2 pb-2.5 text-[11.5px] text-[var(--ink-3)]">
          {plan.goalLine && <p className="leading-[1.45] text-[var(--ink-2)]">{plan.goalLine}</p>}
          {plan.threads.length > 0 && (
            <ul className="mt-2 flex flex-col gap-1.5">
              {plan.threads.map((thread) => (
                <li key={thread.id} className="flex items-baseline gap-2">
                  <span className="font-medium text-[var(--ink-2)]">{thread.title}</span>
                  {thread.tasks.length > 0 && (
                    <span className="truncate font-mono text-[10.5px] text-[var(--ink-4)]">
                      {thread.tasks.join(', ')}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function ModalSidebar({
  swarm,
  findSession,
  onSelectSession,
}: {
  swarm: SwarmSnapshot
  findSession: (selfKey?: string) => Session | undefined
  onSelectSession: (session: Session) => void
}) {
  const { plan, members } = swarm
  const showPlan = hasSwarmPlan(plan)
  return (
    <aside className="quiet-scroll flex min-h-0 flex-col gap-4 overflow-y-auto border-r border-[var(--line)] bg-[var(--inset)] p-3.5">
      {showPlan && (
        <section>
          <h3 className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold tracking-[0.02em] text-[var(--ink-3)] uppercase">
            <Target size={12} aria-hidden="true" />
            {t('swarm.goal')}
          </h3>
          <p className="text-[12.5px] leading-[1.45] font-medium text-[var(--ink)]">
            {plan.goalTitle || swarm.title || t('swarm.goal')}
          </p>
          {plan.goalLine && <p className="mt-1 text-[12px] leading-[1.45] text-[var(--ink-3)]">{plan.goalLine}</p>}
        </section>
      )}

      {plan && plan.threads.length > 0 && (
        <section>
          <h3 className="mb-1.5 text-[11px] font-semibold tracking-[0.02em] text-[var(--ink-3)] uppercase">
            {t('swarm.threads', { n: plan.threads.length })}
          </h3>
          <ul className="flex flex-col gap-2">
            {plan.threads.map((thread) => (
              <li key={thread.id} className="rounded-[8px] border border-[var(--line)] bg-[var(--surface)] px-2.5 py-2">
                <p className="text-[12px] font-medium text-[var(--ink)]">{thread.title}</p>
                {thread.goal && <p className="mt-0.5 text-[11.5px] text-[var(--ink-3)]">{thread.goal}</p>}
                {thread.tasks.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {thread.tasks.map((task) => (
                      <span
                        key={task}
                        className="rounded-[4px] border border-[var(--line)] bg-[var(--inset)] px-1.5 py-px font-mono text-[10.5px] text-[var(--ink-3)]"
                      >
                        {task}
                      </span>
                    ))}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {members.length > 0 && (
        <section>
          <h3 className="mb-1.5 text-[11px] font-semibold tracking-[0.02em] text-[var(--ink-3)] uppercase">
            {t('swarm.members', { n: members.length })}
          </h3>
          <ul className="flex flex-col gap-1">
            {members.map((member) => {
              const matched = findSession(member.selfKey)
              const live = matched !== undefined && matched.status !== 'idle'
              const quiet = !live && matched?.openTurn === true
              const clickable = member.role !== 'coordinator' && matched !== undefined
              const statusText = live
                ? t('state.running')
                : quiet && matched
                  ? t('rail.quiet', { age: formatAge(matched.updatedAt) })
                  : ''
              const body = (
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {matched && <AgentMark agent={matched.agent} size={13} />}
                    <MemberStatus session={matched} />
                    <span
                      className={`min-w-0 flex-1 truncate text-[12px] font-medium ${member.killed ? 'text-[var(--ink-4)] line-through' : 'text-[var(--ink)]'}`}
                    >
                      {member.name}
                    </span>
                    {statusText && (
                      <span className="shrink-0 font-mono text-[10.5px] text-[var(--ink-3)]">{statusText}</span>
                    )}
                  </div>
                  {member.model && (
                    <span className="truncate font-mono text-[10.5px] text-[var(--ink-4)]">
                      {compactModel(member.model)}
                    </span>
                  )}
                </div>
              )
              return (
                <li key={member.name}>
                  {clickable && matched ? (
                    <button
                      type="button"
                      onClick={() => onSelectSession(matched)}
                      className="flex w-full cursor-pointer items-center rounded-[7px] px-2 py-1.5 text-left transition-colors hover:bg-[var(--hover)]"
                    >
                      {body}
                    </button>
                  ) : (
                    <div className="flex items-center rounded-[7px] px-2 py-1.5">{body}</div>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </aside>
  )
}

export function SwarmBoard({
  swarm,
  loading,
  error,
  modal,
  findSession,
  onSelectSession,
  onRetry,
  onOpenLink,
}: SwarmBoardProps) {
  const [membersExpanded, setMembersExpanded] = useState(false)
  const [focusedSeq, setFocusedSeq] = useState<number | null>(null)
  const [following, setFollowing] = useState(true)
  const [farFromBottom, setFarFromBottom] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const followingRef = useRef(true)
  const lastScrollRef = useRef({ top: 0, height: 0 })
  const focusTimerRef = useRef<number | undefined>(undefined)
  const still = useReducedMotion()

  const { knownMembers, sessionByMember, sortedMembers, knownSeqs, groups } = useMemo(() => {
    const members = swarm?.members ?? []
    const posts = swarm?.posts ?? []
    const names = new Set(members.map((m) => m.name))
    const byName = new Map<string, Session>()
    const rank = (member: SwarmMember) => {
      const matched = findSession(member.selfKey)
      if (matched && matched.status !== 'idle') return 0
      if (!member.killed) return 1
      return 2
    }
    for (const member of members) {
      const matched = findSession(member.selfKey)
      if (member.role !== 'coordinator' && matched) byName.set(member.name, matched)
    }
    return {
      knownMembers: names,
      sessionByMember: byName,
      sortedMembers: [...members].sort((a, b) => rank(a) - rank(b)),
      knownSeqs: new Set(posts.map((p) => p.seq)),
      groups: groupPosts(posts),
    }
  }, [swarm, findSession])

  // Open at the latest post and stick to bottom when new posts arrive while reading at bottom.
  const postCount = swarm?.posts.length ?? 0
  // biome-ignore lint/correctness/useExhaustiveDependencies: snap to bottom on initial load or new post while following
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el || !followingRef.current) return
    el.scrollTop = el.scrollHeight
    lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
    setFarFromBottom(false)
  }, [postCount, modal])

  const hasSwarm = Boolean(swarm)
  // biome-ignore lint/correctness/useExhaustiveDependencies: attach observer once swarm mounts and across modal layout switches
  useEffect(() => {
    if (!hasSwarm) return
    const content = contentRef.current
    const scrollerEl = scroller.current
    if (!content || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      const el = scroller.current
      if (!el) return
      if (followingRef.current) {
        el.scrollTop = el.scrollHeight
        lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
      } else {
        const dist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight)
        setFarFromBottom(dist > JUMP_PILL_DISTANCE_PX)
        if (dist <= FOLLOW_THRESHOLD_PX) {
          followingRef.current = true
          setFollowing(true)
          lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
        }
      }
    })
    observer.observe(content)
    if (scrollerEl) observer.observe(scrollerEl)
    return () => observer.disconnect()
  }, [hasSwarm, modal])

  useEffect(() => () => window.clearTimeout(focusTimerRef.current), [])

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const top = el.scrollTop
    const height = el.scrollHeight
    const dist = Math.max(0, height - top - el.clientHeight)
    const prev = lastScrollRef.current
    lastScrollRef.current = { top, height }
    setFarFromBottom(dist > JUMP_PILL_DISTANCE_PX)
    if (dist <= FOLLOW_THRESHOLD_PX) {
      if (!followingRef.current) {
        followingRef.current = true
        setFollowing(true)
      }
    } else if (top < prev.top && height >= prev.height) {
      if (followingRef.current) {
        followingRef.current = false
        setFollowing(false)
      }
    }
  }, [])

  const jumpToBottom = useCallback(() => {
    const el = scroller.current
    followingRef.current = true
    setFollowing(true)
    setFarFromBottom(false)
    if (!el) return
    lastScrollRef.current = { top: el.scrollTop, height: el.scrollHeight }
    el.scrollTo({ top: el.scrollHeight, behavior: still ? 'instant' : 'smooth' })
  }, [still])

  const jumpToSeq = useCallback(
    (seq: number) => {
      followingRef.current = false
      setFollowing(false)
      const el = scroller.current
      const target = document.getElementById(`swarm-post-${seq}`)
      if (el && target) {
        el.scrollTo({
          top: Math.max(0, target.offsetTop - el.clientHeight / 3),
          behavior: still ? 'instant' : 'smooth',
        })
      }
      setFocusedSeq(null)
      requestAnimationFrame(() => setFocusedSeq(seq))
      window.clearTimeout(focusTimerRef.current)
      focusTimerRef.current = window.setTimeout(() => setFocusedSeq(null), 1600)
    },
    [still],
  )

  if (loading && !swarm) {
    return (
      <div role="status" aria-label={t('app.loading')} className="grid gap-3 p-4">
        <i className="skeleton w-[42%]" />
        <i className="skeleton w-[86%]" />
        <i className="skeleton w-[68%]" />
      </div>
    )
  }

  if (error && !swarm) {
    return (
      <div className="p-4">
        <div className="note flex items-center justify-between gap-3" data-tone="bad">
          <span className="min-w-0">{t('transcript.refreshFailed', { error })}</span>
          {onRetry && (
            <Button onClick={onRetry} className="btn-small">
              {t('transcript.tryAgain')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  if (!swarm) {
    return <p className="p-4 text-[12.5px] text-[var(--ink-3)]">{t('swarm.empty')}</p>
  }

  const { plan } = swarm
  const overflowCount = Math.max(0, sortedMembers.length - MAX_COLLAPSED_CHIPS)
  const visibleMembers =
    membersExpanded || overflowCount === 0 ? sortedMembers : sortedMembers.slice(0, MAX_COLLAPSED_CHIPS)

  const ledger = (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {!modal && <SwarmGoalStrip plan={plan} fallbackTitle={swarm.title} />}

      {!modal && sortedMembers.length > 0 && (
        <div
          className={`flex shrink-0 flex-wrap gap-1.5 border-b border-[var(--line)] px-3 py-2 ${membersExpanded ? 'quiet-scroll max-h-[132px] overflow-y-auto' : ''}`}
        >
          {visibleMembers.map((member) => {
            const matched = findSession(member.selfKey)
            const live = matched !== undefined && matched.status !== 'idle'
            const drillTarget = sessionByMember.get(member.name)
            const chipClass = `inline-flex h-[24px] items-center gap-1.5 rounded-[6px] border px-2 text-[11.5px] font-medium transition-colors ${
              live
                ? 'border-[var(--line-strong)] bg-[var(--raised)] text-[var(--ink)]'
                : member.killed
                  ? 'border-[var(--line)] bg-[var(--surface)] text-[var(--ink-4)] line-through'
                  : 'border-[var(--line)] bg-[var(--surface)] text-[var(--ink-2)]'
            }`
            const content = (
              <>
                <MemberStatus session={matched} />
                <span>{member.name}</span>
              </>
            )
            return drillTarget ? (
              <button
                key={member.name}
                type="button"
                title={member.model ? `${member.name} · ${compactModel(member.model)}` : member.name}
                onClick={() => onSelectSession(drillTarget)}
                className={`${chipClass} cursor-pointer hover:border-[var(--line-strong)] hover:bg-[var(--hover)] hover:text-[var(--ink)]`}
              >
                {content}
              </button>
            ) : (
              <span
                key={member.name}
                title={member.model ? `${member.name} · ${compactModel(member.model)}` : member.name}
                className={chipClass}
              >
                {content}
              </span>
            )
          })}
          {overflowCount > 0 && (
            <button
              type="button"
              aria-expanded={membersExpanded}
              onClick={() => setMembersExpanded((prev) => !prev)}
              className="inline-flex h-[24px] cursor-pointer items-center rounded-[6px] border border-[var(--line)] bg-[var(--inset)] px-2 font-mono text-[11px] text-[var(--ink-3)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--ink)]"
            >
              {membersExpanded ? t('tree.less') : `+${overflowCount}`}
            </button>
          )}
        </div>
      )}

      <div
        ref={scroller}
        onScroll={onScroll}
        className="quiet-scroll relative min-h-0 flex-1 overflow-y-auto px-3.5 py-3 pb-6"
      >
        <div ref={contentRef} className="flex flex-col gap-3.5">
          {groups.length === 0 ? (
            <p className="py-4 text-[12px] text-[var(--ink-3)]">{t('swarm.noPosts')}</p>
          ) : (
            groups.map((group) => {
              const authorSession = sessionByMember.get(group.agent)
              return (
                <div key={group.key} className="flex flex-col gap-1">
                  {group.posts.map((post, idx) => (
                    <div
                      key={post.seq}
                      id={`swarm-post-${post.seq}`}
                      data-focused={focusedSeq === post.seq || undefined}
                      className="post-row grid grid-cols-[32px_minmax(0,1fr)] items-baseline gap-x-2 rounded-[6px] px-1 py-0.5"
                    >
                      <span className="text-right font-mono text-[11px] text-[var(--ink-4)]">#{post.seq}</span>
                      <div className="min-w-0">
                        {idx === 0 && (
                          <div className="mb-0.5 flex items-baseline gap-2">
                            {authorSession ? (
                              <button
                                type="button"
                                onClick={() => onSelectSession(authorSession)}
                                className="cursor-pointer text-[12.5px] font-semibold text-[var(--ink)] hover:underline"
                              >
                                {group.agent}
                              </button>
                            ) : (
                              <span className="text-[12.5px] font-semibold text-[var(--ink)]">{group.agent}</span>
                            )}
                            {group.time && (
                              <span className="ml-auto font-mono text-[10.5px] text-[var(--ink-4)]">{group.time}</span>
                            )}
                          </div>
                        )}
                        <div className="text-[12.5px] leading-[1.52] wrap-anywhere text-[var(--ink-2)]">
                          {post.text.split('\n').map((line, lineIdx) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: static line split per post
                            <Fragment key={lineIdx}>
                              {lineIdx > 0 && <br />}
                              {renderInlineLine(
                                line,
                                knownMembers,
                                sessionByMember,
                                knownSeqs,
                                onSelectSession,
                                jumpToSeq,
                                onOpenLink,
                              )}
                            </Fragment>
                          ))}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )
            })
          )}
        </div>
      </div>

      {!following && farFromBottom && (
        <button type="button" onClick={jumpToBottom} className="follow-pill">
          <span>{t('chat.followBottom')}</span>
        </button>
      )}
    </div>
  )

  if (modal) {
    return (
      <div className="grid min-h-0 flex-1 grid-cols-[268px_minmax(0,1fr)]">
        <ModalSidebar swarm={swarm} findSession={findSession} onSelectSession={onSelectSession} />
        {ledger}
      </div>
    )
  }

  return ledger
}
