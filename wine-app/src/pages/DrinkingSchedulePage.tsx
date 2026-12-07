import { useState, useEffect, useRef } from 'react'
import { useWineStore } from '../store/wineStore'
import { ScheduleService } from '../services/schedule.service'
import { buildDeliveryScheduleEntries } from '../services/deliveryPlanning.service'
import * as db from '../services/database'
import * as workflows from '../services/workflows.service'
import WineInfo from '../components/WineInfo'
import LocationBadge from '../components/LocationBadge'
import MessageModal from '../components/MessageModal'
import { useToastStore } from '../store/toastStore'
import { wineDisplayName, drinkingWindowSummary, drinkingWindowYears } from '../services/wine.service'
import { reasonChip, reasonVerb } from '../services/consumptionReason.service'
import { isPastPeriod, periodSummary } from '../services/schedulePeriod.service'
import { DELIVERY_CONFIG } from '../config/deliveryConfig'
import { CircleCheck, Package, Wine as WineIcon, RefreshCw, ChevronDown } from 'lucide-react'
import ConsumptionSheet from '../components/ConsumptionSheet'
import HoldButton from '../components/HoldButton'
import type { ConsumptionLogEntry } from '../types/index'
import PageHeading from '../components/PageHeading'
import WineDetailOverlay from '../components/WineDetailOverlay'

interface ScheduleEntry {
  month: string
  year: number
  wines: Array<{
    id: string
    producer: string
    name: string
    vintage: number
    region: string
    tier: number
    status: string
    consumed?: boolean
    consumedDate?: string
    consumedReason?: string
  }>
}

const MONTH_TO_NUMBER: Record<string, number> = {
  January: 1, February: 2, March: 3, April: 4, May: 5, June: 6,
  July: 7, August: 8, September: 9, October: 10, November: 11, December: 12
}

export default function DrinkingSchedulePage() {
  const wines = useWineStore(state => state.wines)
  const loadWines = useWineStore(state => state.loadWines)
  const scheduleUpdateTrigger = useWineStore(state => state.scheduleUpdateTrigger)
  const showToast = useToastStore(state => state.show)
  const [isConsuming, setIsConsuming] = useState(false)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [schedule, setSchedule] = useState<ScheduleEntry[]>([])
  const [isRegenerating, setIsRegenerating] = useState(false)
  const [activeYear, setActiveYear] = useState<number | null>(null)
  /** Which tile is showing its "logged" tick, briefly, after a tap. */
  const [flashId, setFlashId] = useState<string | null>(null)
  const yearRefs = useRef(new Map<number, HTMLElement>())
  // Hold-to-log: a bottle being logged with a chosen date and note
  const [logging, setLogging] = useState<{ wineId: string; label: string } | null>(null)
  /** The wine whose detail is open over the schedule. */
  const [viewingId, setViewingId] = useState<string | null>(null)
  // An already-logged bottle being annotated from the toast
  const [amending, setAmending] = useState<{ entry: ConsumptionLogEntry; label: string } | null>(null)

  /** Log a bottle, then offer to annotate or undo it from the toast. */
  const logConsumption = async (
    wineId: string,
    label: string,
    consumedDate: string,
    notes?: string,
    reason?: string
  ) => {
    const entry = await workflows.consumeWine(wineId, consumedDate, notes, reason)
    await loadWines()
    await generateDrinkingSchedule()

    showToast(`${label} ${reasonVerb(reason)}`, {
      action: {
        label: notes ? 'Edit note' : 'Add note',
        run: () => setAmending({ entry, label }),
      },
      onUndo: async () => {
        try {
          await workflows.undoConsumeWine(entry.id)
          await loadWines()
          await generateDrinkingSchedule()
        } catch (error) {
          showToast(`Undo failed: ${(error as Error).message}`, { type: 'error' })
        }
      },
    })
  }

  /** Short tap: log it now, with today's date. */
  const handleMarkConsumed = async (wineId: string, producerName: string, wineName: string) => {
    setIsConsuming(true)
    // Acknowledge the tap immediately: the schedule takes a moment to
    // regenerate, and an icon with no label that does nothing visible
    // reads as a tap that missed.
    setFlashId(wineId)
    setTimeout(() => setFlashId(current => (current === wineId ? null : current)), 1200)
    try {
      const today = new Date().toISOString().split('T')[0]
      await logConsumption(wineId, wineDisplayName(producerName, wineName), today)
    } catch (error) {
      setMessage({
        type: 'error',
        text: `Failed to mark consumed: ${(error as Error).message}`,
      })
    } finally {
      setIsConsuming(false)
    }
  }

  /** Hold: pick the date it was actually drunk, and note it. */
  const handleLogWithDetail = (wineId: string, producerName: string, wineName: string) => {
    setLogging({ wineId, label: wineDisplayName(producerName, wineName) })
  }

  // Generate drinking schedule
  const generateDrinkingSchedule = async () => {
    setIsRegenerating(true)
    try {
      const config = await db.getCellarConfig()
      // Shared planner: same locked-window handling as the delivery page,
      // so wine availability here matches the delivery schedule exactly.
      const deliverySchedule = await buildDeliveryScheduleEntries(wines)

      if (wines.length === 0) {
        setSchedule([])
        return
      }

      // The whole log, before the schedule exists. The planner needs to
      // know what has been drunk in order to plan what is left, so it
      // cannot be fetched year by year off the back of a schedule that
      // has not been built yet.
      const allLogs = await db.getAllConsumptionLog()
      const consumedCounts: Record<string, number> = {}
      for (const log of allLogs) {
        consumedCounts[log.wine_id] = (consumedCounts[log.wine_id] ?? 0) + 1
      }

      // Generate drinking schedule using ScheduleService with ALL wines.
      // No horizon is passed: the planner runs until every bottle has a
      // slot. The old guess — years ≈ wines ÷ 30 — counted wines rather
      // than bottles and ignored the consumption rate entirely, so
      // halving the rate doubled the real span while the plan stayed the
      // same length and quietly dropped everything past the end.
      const drinkingSchedule = ScheduleService.generateDrinkingSchedule(wines, deliverySchedule, undefined, undefined, config.annual_consumption_target || DELIVERY_CONFIG.annualTarget, consumedCounts)

      if (drinkingSchedule.length === 0) {
        setSchedule([])
        return
      }

      // Group schedule entries by year/month for timeline display
      const grouped: Record<string, ScheduleEntry['wines']> = {}

      // Queue the same logs per wine in date order, so each marks exactly
      // one scheduled entry — a wine scheduled twice needs two drinks for
      // two ticks. Queues are keyed by wine alone (not wine-year) so
      // drinking a bottle early still ticks off a slot the engine had
      // planned for a later year. Previously these were re-fetched year by
      // year from the finished schedule, which silently dropped any drink
      // in a year the schedule no longer covered.
      const logQueues = new Map<string, Array<{ date: string; reason?: string }>>()
      for (const log of [...allLogs].sort((a, b) => a.consumed_date.localeCompare(b.consumed_date))) {
        if (!logQueues.has(log.wine_id)) logQueues.set(log.wine_id, [])
        logQueues.get(log.wine_id)!.push({ date: log.consumed_date, reason: log.reason })
      }

      // Entries arrive sorted by year/month, so earlier scheduled slots
      // claim earlier consumption logs.
      drinkingSchedule.forEach(entry => {
        const queue = logQueues.get(entry.wineId)
        const logged = queue && queue.length > 0 ? queue.shift() : undefined
        const consumedDate = logged?.date

        // Consumed wines file under the month they were actually drunk;
        // everything else stays in its scheduled slot.
        let key = `${entry.suggestedYear}-${entry.suggestedMonth}`
        if (consumedDate) {
          const actual = new Date(consumedDate)
          if (!Number.isNaN(actual.getTime())) {
            key = `${actual.getFullYear()}-${actual.getMonth() + 1}`
          }
        }

        if (!grouped[key]) {
          grouped[key] = []
        }

        grouped[key].push({
          id: entry.wineId,
          producer: entry.producer ?? '',
          name: entry.name,
          vintage: entry.vintage,
          region: entry.region ?? '',
          tier: entry.tier,
          status: entry.status,
          consumed: !!consumedDate,
          consumedDate,
          consumedReason: logged?.reason,
        })
      })

      const monthNames = ['', 'January', 'February', 'March', 'April', 'May', 'June',
                         'July', 'August', 'September', 'October', 'November', 'December']

      const timeline: ScheduleEntry[] = Object.entries(grouped)
        .map(([key, winesInPeriod]) => {
          const [yearStr, monthStr] = key.split('-')
          const year = parseInt(yearStr)
          const month = parseInt(monthStr)
          return {
            month: monthNames[month] || 'Month',
            year,
            wines: winesInPeriod.sort((a, b) => b.tier - a.tier),
          }
        })
        .sort((a, b) => a.year !== b.year ? a.year - b.year : (MONTH_TO_NUMBER[a.month] || 0) - (MONTH_TO_NUMBER[b.month] || 0))

      setSchedule(timeline)
    } finally {
      setIsRegenerating(false)
    }
  }

  // Generate schedule on mount and when data changes
  useEffect(() => {
    generateDrinkingSchedule()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleUpdateTrigger])

  const years = [...new Set(schedule.map(entry => entry.year))]
  const thisYear = new Date().getFullYear()

  /**
   * Which year the rail marks, before anything has been scrolled.
   *
   * The observer below only fires for a separator inside a band 20-40%
   * down the viewport, and on load the first one sits above that band —
   * so nothing fired and no year was ever marked until you scrolled
   * past the second. Derived rather than seeded through an effect:
   * there is nothing to synchronise, only a default to fall back on
   * until the observer has something to say.
   */
  const markedYear =
    activeYear !== null && years.includes(activeYear)
      ? activeYear
      : years.includes(thisYear)
        ? thisYear
        : years[0]

  // Highlight the year currently in view as the user scrolls
  useEffect(() => {
    if (years.length === 0) return
    const observer = new IntersectionObserver(
      observed => {
        const visible = observed.filter(o => o.isIntersecting)
        if (visible.length > 0) {
          const year = Number(visible[0].target.getAttribute('data-year'))
          if (!Number.isNaN(year)) setActiveYear(year)
        }
      },
      { rootMargin: '-20% 0px -60% 0px' }
    )
    for (const el of yearRefs.current.values()) observer.observe(el)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schedule])

  /**
   * How much rail there is to put labels on: the viewport, less the
   * fixed inset at each end (top-24 / bottom-24 = 96px apiece).
   */
  const [railHeight, setRailHeight] = useState(() =>
    typeof window === 'undefined' ? 720 : window.innerHeight - 192
  )
  useEffect(() => {
    const measure = () => setRailHeight(window.innerHeight - 192)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
    }
  }, [])

  /**
   * The years the rail actually shows.
   *
   * The whole point of the rail is that one screen holds the entire
   * drinking period, so it can never scroll — which means that past a
   * certain span the labels have to thin out rather than pile up. Every
   * second year first, then every third, and so on, at whatever stride
   * keeps them legible on this screen.
   *
   * Two labels are non-negotiable: the last year, so the far end of the
   * plan is always named, and the year you are in — the marker has to
   * sit on the year you are actually reading, not near it. The marked
   * year takes its nearest neighbour's place rather than squeezing in
   * beside it, so the spacing stays even.
   */
  const railYears = (() => {
    const maxLabels = Math.max(2, Math.floor(railHeight / 16))
    if (years.length <= maxLabels) return years

    const stride = Math.ceil(years.length / maxLabels)
    const picked: number[] = []
    for (let i = 0; i < years.length; i += stride) picked.push(years[i])

    const lastYear = years[years.length - 1]
    if (picked[picked.length - 1] !== lastYear) picked[picked.length - 1] = lastYear

    if (markedYear !== undefined && !picked.includes(markedYear)) {
      let nearest = 0
      for (let i = 1; i < picked.length; i++) {
        if (Math.abs(picked[i] - markedYear) < Math.abs(picked[nearest] - markedYear)) {
          nearest = i
        }
      }
      picked[nearest] = markedYear
      picked.sort((a, b) => a - b)
    }
    return picked
  })()

  /**
   * Periods opened or shut against their default.
   *
   * The default is the rule below — past is folded away, the present and
   * what is coming is open — and this holds only the exceptions to it.
   * Storing the exception rather than the state means the rule keeps
   * applying as time passes: a month does not stay pinned open in
   * October because it was opened in September.
   */
  const [flipped, setFlipped] = useState<Set<string>>(new Set())

  const toggle = (key: string) => {
    setFlipped(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const isOpen = (key: string, openByDefault: boolean) =>
    openByDefault !== flipped.has(key)

  /**
   * The schedule, grouped so a whole year can fold into one line.
   *
   * A past year holds nothing but bottles already drunk — the planner
   * starts at the current year, and consumed wines are filed under the
   * month they were actually opened — so it is history, and history does
   * not need scrolling past to reach what to drink tonight. Twelve
   * collapsed months would be no better than twelve open ones, which is
   * why the year folds rather than each month within it.
   */
  const timelineYears = years.map(year => ({
    year,
    months: schedule.filter(entry => entry.year === year),
  }))

  const countOf = (entries: ScheduleEntry[]) =>
    periodSummary(entries.flatMap(entry => entry.wines))

  const jumpToYear = (year: number) => {
    yearRefs.current.get(year)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  return (
    <div className="px-6 max-w-3xl mx-auto py-8">
      {viewingId && <WineDetailOverlay wineId={viewingId} onClose={() => setViewingId(null)} />}

      {/* Hold-to-log: choose the date actually drunk, plus a note */}
      {logging && (
        <ConsumptionSheet
          isOpen
          onClose={() => setLogging(null)}
          wineLabel={logging.label}
          initialDate={new Date().toISOString().split('T')[0]}
          onSubmit={async ({ consumedDate, notes, reason }) => {
            await logConsumption(logging.wineId, logging.label, consumedDate, notes || undefined, reason)
          }}
        />
      )}

      {/* Annotating a bottle already logged */}
      {amending && (
        <ConsumptionSheet
          isOpen
          isAmendment
          onClose={() => setAmending(null)}
          wineLabel={amending.label}
          initialDate={amending.entry.consumed_date}
          initialNotes={amending.entry.notes}
          initialReason={amending.entry.reason}
          onSubmit={async ({ consumedDate, notes, reason }) => {
            await workflows.amendConsumption(amending.entry.id, { consumedDate, notes, reason })
            await loadWines()
            await generateDrinkingSchedule()
            showToast('Tasting note saved')
          }}
        />
      )}

      {/* Message Notification */}
      {message && (
        <MessageModal
          type={message.type}
          text={message.text}
          onClose={() => setMessage(null)}
        />
      )}

      {/* The whole drinking period on one screen.

          The rail is fixed and spans the viewport, and the years are
          spaced evenly down it — so the entire span of the collection,
          however many decades that now runs to, is always in front of
          you and only the marker for where you are moves. A pill of
          stacked labels said the same thing in twice the width and
          scrolled its own jump targets out of reach.

          Labels sit *on* the line in the page's own colour, cutting it
          rather than standing beside it, which keeps the rail to 24px
          and off the cards. */}
      {years.length > 1 && (
        <nav
          aria-label="Jump to year"
          className="fixed left-1 top-24 bottom-24 z-40 w-6 flex flex-col items-center justify-between"
        >
          <span
            aria-hidden="true"
            className="absolute inset-y-0 left-1/2 -translate-x-[1px] w-[2px] bg-outline-variant"
          />
          {railYears.map(year => {
            const active = markedYear === year
            return (
              <button
                key={year}
                onClick={() => jumpToYear(year)}
                aria-current={active ? 'true' : undefined}
                className="relative bg-background px-1 py-0.5 leading-none transition-colors"
              >
                {active && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-0 -m-1 rounded-full bg-primary-container/30 blur-[5px]"
                  />
                )}
                <span
                  className={`relative ${
                    active
                      ? 'text-[11px] font-bold text-primary-container'
                      : 'text-[9px] font-medium text-outline'
                  }`}
                >
                  &rsquo;{String(year).slice(-2)}
                </span>
              </button>
            )
          })}
        </nav>
      )}

      {/* Header: single line, matching the delivery page */}
      <PageHeading
        title="Drinking Schedule"
        action={
          <button
          onClick={generateDrinkingSchedule}
          disabled={isRegenerating}
          title="Regenerate schedule"
          aria-label="Regenerate schedule"
          className="btn-primary shrink-0 !px-4 disabled:opacity-50 flex items-center gap-2"
        >
          <RefreshCw size={16} className={isRegenerating ? 'animate-spin' : ''} aria-hidden="true" />
            <span className="hidden sm:inline">{isRegenerating ? 'Working...' : 'Regenerate'}</span>
          </button>
        }
      />

      {/* Timeline */}
      {schedule.length === 0 ? (
        <div className="text-center py-12">
          <p className="text-outline mb-4">No wines available to drink yet</p>
          <p className="text-outline-variant text-sm">Add wines to your collection or schedule deliveries from storage to see drinking schedule</p>
        </div>
      ) : (
        // Extra left padding clears the fixed year rail on narrow screens
        <div className={`space-y-8 ${years.length > 1 ? 'pl-7 md:pl-0' : ''}`}>
          {timelineYears.map(({ year, months }) => {
            const yearIsPast = isPastPeriod(year, 12)
            const yearOpen = isOpen(`y:${year}`, !yearIsPast)

            return (
              <section key={year} className="relative space-y-8">
                {/* Year separator, and the anchor the jump rail scrolls
                    to. A past year is a button; the current one and
                    everything ahead stay the plain divider they were,
                    since there is nothing there worth hiding. */}
                <div
                  ref={el => {
                    if (el) yearRefs.current.set(year, el)
                  }}
                  data-year={year}
                  className="scroll-mt-20"
                >
                  {yearIsPast ? (
                    <button
                      onClick={() => toggle(`y:${year}`)}
                      aria-expanded={yearOpen}
                      className="w-full flex items-center gap-3 text-left group"
                    >
                      <span className="h-[1px] flex-1 bg-outline-variant/30" />
                      <span className="flex items-center gap-2 px-2 font-headline text-lg tracking-widest text-outline font-bold group-hover:text-outline-variant transition-colors">
                        <ChevronDown
                          size={14}
                          aria-hidden="true"
                          className="transition-transform duration-200"
                          style={{ transform: yearOpen ? 'rotate(0deg)' : 'rotate(-90deg)' }}
                        />
                        {year}
                        <span className="text-xs font-normal tracking-normal">
                          {countOf(months)}
                        </span>
                      </span>
                      <span className="h-[1px] flex-1 bg-outline-variant/30" />
                    </button>
                  ) : (
                    <div className="flex items-center">
                      <div className="h-[1px] flex-1 bg-outline-variant/30"></div>
                      <span className="px-4 font-headline text-lg tracking-widest text-primary-container font-bold">
                        {year}
                      </span>
                      <div className="h-[1px] flex-1 bg-outline-variant/30"></div>
                    </div>
                  )}
                </div>

                {yearOpen &&
                  months.map((entry, idx) => {
                    const monthIsPast = isPastPeriod(year, MONTH_TO_NUMBER[entry.month] || 0)
                    const monthKey = `m:${year}-${entry.month}`
                    const monthOpen = isOpen(monthKey, !monthIsPast)

                    return (
                      <section key={`${year}-${idx}`}>
                        {monthIsPast ? (
                          <button
                            onClick={() => toggle(monthKey)}
                            aria-expanded={monthOpen}
                            className="w-full flex items-center gap-2 mb-4 text-left text-outline hover:text-on-surface transition-colors"
                          >
                            <ChevronDown
                              size={15}
                              aria-hidden="true"
                              className="shrink-0 transition-transform duration-200"
                              style={{ transform: monthOpen ? 'rotate(0deg)' : 'rotate(-90deg)' }}
                            />
                            <span className="font-headline text-xl">{entry.month}</span>
                            <span className="text-xs">{countOf([entry])}</span>
                          </button>
                        ) : (
                          <h3 className="font-headline text-xl text-on-surface mb-4">
                            {entry.month}
                          </h3>
                        )}

                        {/* Wines in this period: compact rows, status/action on the right */}
                        {monthOpen && (
                        <div className="space-y-2.5">
                  {entry.wines.map((wine, idx) => {
                    const isConsumed = wine.consumed || false
                    const consumedDate = wine.consumedDate ? new Date(wine.consumedDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : null
                    const wineData = wines.find(w => w.id === wine.id)
                    const isAtHome = (wineData?.quantity_at_home || 0) > 0

                    return (
                      <div
                        key={`${entry.year}-${entry.month}-${wine.id}-${idx}`}
                        /* Three states, not two. A wine already drunk and
                           a wine still in storage were both simply dimmed,
                           so "done" and "not yet" looked alike; only the
                           icon told them apart. Storage now dims the whole
                           row, consumed keeps its check, and a wine you
                           can actually open tonight is the only one at
                           full strength. */
                        className={`flex items-center gap-3 p-4 rounded-[14px] transition-all ${
                          isConsumed
                            ? 'panel opacity-60'
                            : isAtHome
                              ? 'panel'
                              : 'panel bg-surface-container-lowest opacity-[0.55]'
                        }`}
                      >
                        {/* The whole description opens the wine; the
                            tile on the right stays the drinking action. */}
                        <button
                          type="button"
                          onClick={() => setViewingId(wine.id)}
                          aria-label={`Show details of ${wineDisplayName(wine.producer, wine.name)}`}
                          className="flex-1 min-w-0 text-left"
                        >
                          {/* No classification: dropped from the cellar
                              cards as clutter, and it is no less clutter
                              here. */}
                          <WineInfo
                            wine={wine}
                            producerSize="base"
                            nameSize="sm"
                            showClassification={false}
                            layout="vertical"
                          />
                          <p className={`text-xs font-light mt-0.5 ${isConsumed ? 'text-outline-variant' : 'text-outline'}`}>
                            {wine.vintage} · {wine.region}
                            {/* Only when it wasn't drunk: a schedule of
                                bottles to open needs no reminder that a
                                bottle was opened. */}
                            {isConsumed && reasonChip(wine.consumedReason) && (
                              <span className="ml-2 text-outline-variant">
                                · {reasonChip(wine.consumedReason)}
                              </span>
                            )}
                          </p>
                          {/* The window, spelled out. This is the screen
                              where you decide whether to open something,
                              and the month heading only says when the
                              planner put it here — not how long you have.
                              The verb comes from the same state machine as
                              the cellar's chip, so the two screens cannot
                              drift apart. */}
                          {wineData && !isConsumed && (
                            <div className="mt-0.5 flex items-center gap-3">
                              <p
                                className={`text-xs ${
                                  isAtHome ? 'text-primary-container' : 'text-outline'
                                }`}
                              >
                                {isAtHome
                                  ? drinkingWindowSummary(wineData)
                                  : `In storage \u00b7 ${drinkingWindowYears(wineData)}`}
                              </p>
                              {/* How many are left, where the schedule
                                  proposes opening one: whether to follow
                                  the suggestion depends on whether it is
                                  the last bottle. Counts only — drinking
                                  is the tile on the right. */}
                              <LocationBadge wine={wineData} />
                            </div>
                          )}
                        </button>

                        {/* Status / action, right-aligned to keep rows short */}
                        {isConsumed ? (
                          <div
                            className="shrink-0 flex flex-col items-center gap-0.5 text-success"
                            title={`Consumed ${consumedDate ?? ''}`}
                          >
                            <CircleCheck size={16} aria-hidden="true" />
                            <span className="text-[9px] text-outline-variant">{consumedDate}</span>
                          </div>
                        ) : !isAtHome ? (
                          /* Muted tile, no action: this bottle is not
                              here yet. Tapping through to reschedule its
                              delivery is worth doing and is parked. */
                          <div
                            className="shrink-0 h-10 w-10 rounded-[10px] bg-surface-container-high flex items-center justify-center text-outline"
                            title="In storage — pending delivery"
                          >
                            <Package size={16} aria-hidden="true" />
                          </div>
                        ) : (
                          <HoldButton
                            onTap={() => handleMarkConsumed(wine.id, wine.producer, wine.name)}
                            onHold={() => handleLogWithDetail(wine.id, wine.producer, wine.name)}
                            disabled={isConsuming}
                            title="Tap to mark consumed, hold to set the date and add a note"
                            aria-label={`Mark ${wineDisplayName(wine.producer, wine.name)} as consumed`}
                            className="shrink-0 h-10 w-10 rounded-[10px] bg-primary-container text-on-primary hover:bg-primary disabled:opacity-50 transition-colors"
                          >
                            {/* A tap on an icon with no label leaves you
                                wondering whether it registered; the tile
                                answers for a moment before the row
                                becomes a consumed one. */}
                            {flashId === wine.id ? (
                              <CircleCheck size={18} aria-hidden="true" />
                            ) : (
                              <WineIcon size={16} aria-hidden="true" />
                            )}
                          </HoldButton>
                        )}
                      </div>
                    )
                  })}
                </div>
                        )}
                      </section>
                    )
                  })}
              </section>
            )
          })}
        </div>
      )}
    </div>
  )
}
