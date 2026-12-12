// Playback instrumentation, on with ?stats in the URL (?stats=av adds the
// flash/beep sync measurement). Counts what the viewer actually puts on screen.

export const STATS = new URLSearchParams(location.search).has("stats")
export const AV = new URLSearchParams(location.search).get("stats") === "av"

export interface PlaybackReport {
  seconds: number
  ticksPerSecond: number
  presented: number
  perSecond: number[]
  dropped: number // due frames that never reached the screen
  late: number // frames shown one or more refreshes late (the previous one repeated)
  droppedAfter1s: number
  lateAfter1s: number
  maxGapMs: number
  maxGapAfter1sMs: number
  maxTickMs: number
  longTasks: number
  longTaskMaxMs: number
  drawMsMax: number
  drawMsAvg: number
  av: number[] // picture minus sound, ms, one per flash
}

export function createPlaybackStats() {
  let s = fresh()
  function fresh() {
    return {
      start: 0,
      ticks: 0,
      lastTick: 0,
      maxTick: 0,
      presented: 0,
      perSecond: [] as number[],
      dropped: 0,
      late: 0,
      droppedAfter: 0,
      lateAfter: 0,
      maxGap: 0,
      maxGapAfter: 0,
      lastPresent: 0,
      lastTarget: -1,
      shown: false,
      dueTs: 0,
      longTasks: 0,
      longTaskMax: 0,
      draws: 0,
      drawSum: 0,
      drawMax: 0,
      flashes: [] as { frame: number; ts: number }[],
      beeps: [] as number[],
    }
  }

  if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("longtask")) {
    new PerformanceObserver((list) => {
      if (!s.start) return
      for (const e of list.getEntries()) {
        s.longTasks++
        s.longTaskMax = Math.max(s.longTaskMax, e.duration)
      }
    }).observe({ entryTypes: ["longtask"] })
  }

  return {
    reset() {
      s = fresh()
    },
    /** One display refresh while playing. step: frames per refresh at this speed. */
    tick(target: number, ts: number, dir: number, step: number, showingTarget: boolean, drewMs: number | null) {
      if (!s.start) s.start = ts
      const after = ts - s.start > 1000
      s.ticks++
      if (s.lastTick) s.maxTick = Math.max(s.maxTick, ts - s.lastTick)
      s.lastTick = ts
      if (drewMs !== null) {
        s.draws++
        s.drawSum += drewMs
        s.drawMax = Math.max(s.drawMax, drewMs)
      }
      if (target !== s.lastTarget) {
        if (s.lastTarget >= 0) {
          const jump = Math.round(((target - s.lastTarget) * dir) / step)
          let missed = Math.max(0, jump - 1)
          if (!s.shown) missed++
          s.dropped += missed
          if (after) s.droppedAfter += missed
        }
        s.lastTarget = target
        s.shown = false
        s.dueTs = ts
      }
      if (showingTarget && !s.shown) {
        s.shown = true
        s.presented++
        const sec = Math.floor((ts - s.start) / 1000)
        s.perSecond[sec] = (s.perSecond[sec] ?? 0) + 1
        if (ts > s.dueTs) {
          s.late++
          if (after) s.lateAfter++
        }
        if (s.lastPresent) {
          const gap = ts - s.lastPresent
          s.maxGap = Math.max(s.maxGap, gap)
          if (after) s.maxGapAfter = Math.max(s.maxGapAfter, gap)
        }
        s.lastPresent = ts
      }
    },
    flash(frame: number, ts: number) {
      s.flashes.push({ frame, ts })
    },
    beep(perfMs: number) {
      s.beeps.push(perfMs)
    },
    report(displayLagMs: number): PlaybackReport {
      const secs = s.start ? (s.lastTick - s.start) / 1000 : 0
      // pair each presented flash with the nearest beep
      const av: number[] = []
      for (const f of s.flashes) {
        const shown = f.ts + displayLagMs
        let best = Infinity
        for (const b of s.beeps) if (Math.abs(shown - b) < Math.abs(best)) best = shown - b
        if (Math.abs(best) < 250) av.push(Math.round(best * 10) / 10)
      }
      return {
        seconds: Math.round(secs * 10) / 10,
        ticksPerSecond: secs ? Math.round((s.ticks / secs) * 10) / 10 : 0,
        presented: s.presented,
        perSecond: s.perSecond.slice(),
        dropped: s.dropped,
        late: s.late,
        droppedAfter1s: s.droppedAfter,
        lateAfter1s: s.lateAfter,
        maxGapMs: Math.round(s.maxGap * 10) / 10,
        maxGapAfter1sMs: Math.round(s.maxGapAfter * 10) / 10,
        maxTickMs: Math.round(s.maxTick * 10) / 10,
        longTasks: s.longTasks,
        longTaskMaxMs: Math.round(s.longTaskMax),
        drawMsMax: Math.round(s.drawMax * 100) / 100,
        drawMsAvg: s.draws ? Math.round((s.drawSum / s.draws) * 100) / 100 : 0,
        av,
      }
    },
    running: () => s.start > 0,
    lastSecond: () => {
      const i = s.perSecond.length - 2
      return i >= 0 ? s.perSecond[i] : s.perSecond[0] ?? 0
    },
  }
}

export type PlaybackStats = ReturnType<typeof createPlaybackStats>

/**
 * An AudioWorklet on the mixed output. It reports when a beep starts (after
 * 50 ms of silence) and every click: a jump between two samples larger than
 * ?click= allows (default 0.06, twice the largest step of a 440 Hz sine at
 * half scale).
 */
export const CLICK_LIMIT = Number(new URLSearchParams(location.search).get("click") ?? 0.06)
export const TAP_WORKLET = `
class SpliceTap extends AudioWorkletProcessor {
  constructor(o) { super(); this.quiet = 1e9; this.last = 0; this.limit = o.processorOptions.limit; this.ring = new Float32Array(16); this.r = 0 }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (!ch) { this.last = 0; return true }
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i]
      const jump = Math.abs(v - this.last)
      if (jump > this.limit) {
        const before = []
        for (let k = 0; k < 8; k++) before.push(Math.round(this.ring[(this.r + 8 + k) % 16] * 1000) / 1000)
        const after = []
        for (let k = i; k < Math.min(ch.length, i + 8); k++) after.push(Math.round(ch[k] * 1000) / 1000)
        this.port.postMessage({ t: "click", time: currentTime + i / sampleRate, jump, before, after, block: i })
      }
      this.ring[this.r] = v; this.r = (this.r + 1) % 16
      this.last = v
      if (Math.abs(v) > 0.05) { if (this.quiet > 2400) this.port.postMessage({ t: "beep", time: currentTime + i / sampleRate }); this.quiet = 0 }
      else this.quiet++
    }
    return true
  }
}
registerProcessor("splice-tap", SpliceTap)
`