import { composeT, invT } from './math3d.js';

export const AXES = ['X', 'Y', 'Z'];
export const MIN_ROTATION = 12;
const HOLD_MS = 500;

export function poseProblem(sample, nowMs) {
  if (!sample || !Number.isFinite(sample.ts)) return 'tracker';
  if (Math.abs(nowMs - sample.ts * 1000) > 200) return 'stale';
  const { T } = sample;
  if (!Array.isArray(T) || T.length !== 4 ||
      !T.every(row => Array.isArray(row) && row.length === 4 && row.every(Number.isFinite))) return 'invalid';
  // Reject non-rigid tracker data before using the rotation transpose as an inverse.
  const columns = [0, 1, 2].map(i => [T[0][i], T[1][i], T[2][i]]);
  const [a, b, c] = columns;
  if (columns.some(v => Math.abs(Math.hypot(...v) - 1) > 0.001)) return 'invalid';
  const cross = [a[1]*b[2] - a[2]*b[1], a[2]*b[0] - a[0]*b[2], a[0]*b[1] - a[1]*b[0]];
  if (Math.abs(a[0]*b[0] + a[1]*b[1] + a[2]*b[2]) > 0.001 ||
      cross.some((v, i) => Math.abs(v - c[i]) > 0.001)) return 'invalid';
  if (Math.hypot(T[0][3], T[1][3], T[2][3]) < 0.02) return 'invalid';
  return null;
}

// Relative to the reference tracker frame, so rotating the world frame
// doesn't relabel the operator's axes. Translation alone adds no rotation.
function rotationDegrees(R) {
  const cosine = (R[0][0] + R[1][1] + R[2][2] - 1) / 2;
  return Math.acos(Math.max(-1, Math.min(1, cosine))) * 180 / Math.PI;
}

function relativeRotation(reference, T) {
  const R = composeT(invT(reference), T);
  const angle = rotationDegrees(R);
  // The skew part is 2 sin(theta) times the axis. Near a half turn its
  // sign is ambiguous, so avoid awarding either direction.
  if (angle < MIN_ROTATION || angle >= 179) return { angle, axis: null };
  const v = [R[2][1] - R[1][2], R[0][2] - R[2][0], R[1][0] - R[0][1]];
  const index = v.findIndex(x => Math.abs(x) >= 0.8 * Math.hypot(...v));
  const axis = index < 0 ? null : AXES[index] + (v[index] > 0 ? '+' : '-');
  return { angle, axis };
}

export function poseCoverage(poses) {
  const covered = new Set();
  for (const T of poses.slice(1)) {
    const { axis } = relativeRotation(poses[0], T);
    if (axis) covered.add(axis);
  }
  // Prefer a new axis over the opposite direction of a sampled axis.
  const next = AXES.find(axis => !covered.has(axis + '+') && !covered.has(axis + '-'))
    ?? AXES.flatMap(axis => [axis + '+', axis + '-']).find(key => !covered.has(key));
  return { covered, next };
}

function steady(anchor, corners, T, width) {
  if (corners.length !== anchor.corners.length) return false;
  const delta = composeT(invT(anchor.T), T);
  if (rotationDegrees(delta) > 1.5 || Math.hypot(delta[0][3], delta[1][3], delta[2][3]) > 0.005) return false;
  const motion = corners.reduce((sum, [x, y], i) =>
    sum + Math.hypot(x - anchor.corners[i][0], y - anchor.corners[i][1]), 0);
  return motion / corners.length < Math.max(2, width * 0.004);
}

// Called only for new detections. Dwell against the original anchor to
// catch slow drift. A detection outage must restart the entire hold.
export function guideFrame(previous, meta, sample, poses, nowMs) {
  const { corners, image_size: size, sharpness } = meta;
  const issue = poseProblem(sample, nowMs);
  if (issue) return { reason: issue };
  if (!size || !corners || corners.length < 4) return { reason: 'board' };
  if (sharpness != null && sharpness < 40) return { reason: 'blurry' };

  const { T } = sample;
  const rotation = poses.length ? relativeRotation(poses[0], T) : {};
  if (poses.some(saved => rotationDegrees(composeT(invT(saved), T)) < MIN_ROTATION)) {
    return { ...rotation, reason: 'axis' };
  }

  let anchor = previous?.anchor;
  if (!anchor || nowMs - previous.last > 350 || !steady(anchor, corners, T, size[0])) {
    anchor = { T, corners, start: nowMs };
  }
  const dwell = Math.min(1, (nowMs - anchor.start) / HOLD_MS);
  return { ...rotation, anchor, last: nowMs, dwell, reason: dwell >= 1 ? 'ready' : 'hold' };
}
