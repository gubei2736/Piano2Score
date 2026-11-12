import type { TimeMapPoint } from "../types/api";

const EPSILON = 1e-9;

/**
 * Compute segment linear interpolation/extrapolation along a monotonic anchor list.
 */
function piecewiseLinearMap(
  x: number,
  anchors: TimeMapPoint[],
  getX: (p: TimeMapPoint) => number,
  getY: (p: TimeMapPoint) => number
): number {
  const n = anchors.length;
  if (n === 0) {
    return 0;
  }
  if (n === 1) {
    return getY(anchors[0]);
  }

  const firstX = getX(anchors[0]);
  if (x < firstX) {
    const dx = getX(anchors[1]) - firstX;
    if (Math.abs(dx) <= EPSILON) {
      return getY(anchors[0]);
    }
    const slope = (getY(anchors[1]) - getY(anchors[0])) / dx;
    return getY(anchors[0]) + slope * (x - firstX);
  }

  const lastX = getX(anchors[n - 1]);
  if (x >= lastX) {
    const prev = anchors[n - 2];
    const curr = anchors[n - 1];
    const dx = getX(curr) - getX(prev);
    if (Math.abs(dx) <= EPSILON) {
      return getY(curr);
    }
    const slope = (getY(curr) - getY(prev)) / dx;
    return getY(curr) + slope * (x - lastX);
  }

  // Binary search for index k such that getX(anchors[k]) <= x < getX(anchors[k + 1]).
  let lo = 0;
  let hi = n - 2;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const xMid = getX(anchors[mid]);
    const xNext = getX(anchors[mid + 1]);
    if (x < xMid) {
      hi = mid - 1;
    } else if (x >= xNext) {
      lo = mid + 1;
    } else {
      const dx = xNext - xMid;
      if (Math.abs(dx) <= EPSILON) {
        return getY(anchors[mid]);
      }
      const ratio = (x - xMid) / dx;
      return getY(anchors[mid]) + ratio * (getY(anchors[mid + 1]) - getY(anchors[mid]));
    }
  }

  return getY(anchors[n - 1]);
}

/**
 * Forward piecewise linear mapping: physical seconds -> score quarterLength.
 * Fully symmetric with backend step2_beat_track.py.
 */
export function secToQl(sec: number, timeMap: TimeMapPoint[]): number {
  return piecewiseLinearMap(
    sec,
    timeMap,
    (p) => p.sec,
    (p) => p.ql
  );
}

/**
 * Reverse piecewise linear mapping: score quarterLength -> physical seconds.
 */
export function qlToSec(ql: number, timeMap: TimeMapPoint[]): number {
  return piecewiseLinearMap(
    ql,
    timeMap,
    (p) => p.ql,
    (p) => p.sec
  );
}

/**
 * Locate the active measure and beat for a given physical timestamp.
 */
export function secToMeasureBeat(
  sec: number,
  timeMap: TimeMapPoint[]
): { measure: number; beat: number; ql: number } {
  if (timeMap.length === 0) {
    return { measure: 1, beat: 1, ql: 0 };
  }
  const ql = secToQl(sec, timeMap);

  if (sec < timeMap[0].sec) {
    return { measure: timeMap[0].measure, beat: timeMap[0].beat, ql };
  }

  let lo = 0;
  let hi = timeMap.length - 1;
  let idx = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeMap[mid].sec <= sec) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return {
    measure: timeMap[idx].measure,
    beat: timeMap[idx].beat,
    ql,
  };
}

/**
 * Get the physical time span [startSec, endSec] of a measure from time_map anchors.
 */
export function getMeasureSecRange(
  measure: number,
  timeMap: TimeMapPoint[],
  barQl = 4.0
): { startSec: number; endSec: number } | null {
  const firstIdx = timeMap.findIndex((p) => p.measure === measure);
  if (firstIdx === -1) {
    if (timeMap.length === 0) return null;
    const startQl = Math.max(0, (measure - 1) * barQl);
    const endQl = measure * barQl;
    const startSec = Math.max(0, qlToSec(startQl, timeMap));
    const endSec = Math.max(startSec + 0.25, qlToSec(endQl, timeMap));
    return { startSec, endSec };
  }
  let lastIdx = firstIdx;
  while (lastIdx + 1 < timeMap.length && timeMap[lastIdx + 1].measure === measure) {
    lastIdx++;
  }
  const startSec = timeMap[firstIdx].sec;
  let endSec: number;
  if (lastIdx + 1 < timeMap.length) {
    endSec = timeMap[lastIdx + 1].sec;
  } else if (lastIdx > 0) {
    const step = timeMap[lastIdx].sec - timeMap[lastIdx - 1].sec;
    endSec = timeMap[lastIdx].sec + Math.max(step, 0.25);
  } else {
    endSec = startSec + 1.0;
  }
  return { startSec, endSec };
}
