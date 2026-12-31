import { useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { COVERAGE_COLS, pickGuidanceCell } from '../lib/coverage.js';
import { GUIDED_STEPS } from '../lib/guidedSequence.js';
import { AXES, MIN_ROTATION, poseCoverage } from '../lib/handEyeGuide.js';

function GuideStrip({ diagram, title, detail, metric, dwell }) {
  return (
    <div className="capture-guide">
      {diagram}
      <div className="guide-copy">
        <strong>{title}</strong>
        <span>{detail}</span>
      </div>
      <div className="guide-metric mono">{metric}</div>
      <div className="guide-dwell" style={{ width: `${100 * (dwell ?? 0)}%` }}/>
    </div>
  );
}

export function PinholeGuide({ capture, guided, auto, dataset, mirror, target }) {
  const { t } = useTranslation();
  const { counts, guidedProgress } = capture;
  const hud = auto && dataset ? capture.autoHud : null;
  const step = GUIDED_STEPS[guidedProgress.step];
  const next = guided ? null : pickGuidanceCell(counts);
  const filled = counts.filter(n => n > 0).length;
  const col = next % COVERAGE_COLS;
  const location = next == null ? t('guide.full') : t('guide.region', {
    row: Math.floor(next / COVERAGE_COLS) + 1,
    col: mirror ? COVERAGE_COLS - col : col + 1,
  });
  const title = guided
    ? (step ? t('guided.steps.' + step.id) : t('guided.done'))
    : location;
  let detail = guided && step ? t('guided.hint.' + (step.scale ?? step.pose)) : t('guide.gridHelp');
  if (!dataset) detail = t('common.pickSessionFolder');
  else if (hud && hud.reason !== 'pose' && hud.reason !== 'done') {
    detail = t('intrinsics.auto_' + hud.reason);
  }
  if (guided && !step) detail = t('guide.fullSteps');

  return (
    <GuideStrip title={title} detail={detail} dwell={hud?.dwell}
      metric={<>
        {guided && step && <span>{t('guide.step', {
          step: guidedProgress.step + 1, total: GUIDED_STEPS.length,
          shot: guidedProgress.shots + 1, shots: step.shots,
        })}</span>}
        <span>{t('guide.covered', { filled, total: counts.length })}</span>
      </>}
      diagram={
        <div className="guide-map" aria-hidden="true"
          style={{ gridTemplateColumns: `repeat(${COVERAGE_COLS}, 1fr)`, direction: mirror ? 'rtl' : 'ltr' }}>
          {counts.map((n, index) => (
            <i key={index} className={index === next ? 'target' : n >= target ? 'full' : n ? 'partial' : ''}/>
          ))}
        </div>
      }/>
  );
}

const POSE_CLIPS = {
  tracker: 'tracker', stale: 'tracker', invalid: 'tracker', board: 'board',
  blurry: 'hold', axis: 'axis', reference: 'reference', hold: 'hold',
};

export function HandEyeGuide({ poses, guide, solvePattern, camera, dataset, connected, auto, say }) {
  const { t } = useTranslation();
  const { covered, next } = useMemo(() => poseCoverage(poses), [poses]);
  let reason = guide?.reason ?? 'board';
  if (!camera) reason = 'camera';
  else if (!dataset) reason = 'folder';
  else if (!connected) reason = 'tracker';
  else if (!poses.length && (reason === 'hold' || reason === 'ready')) reason = 'reference';
  else if (reason === 'ready' && auto) reason = 'saving';
  else if (reason === 'axis' && !next) reason = 'more';

  const cue = POSE_CLIPS[reason];
  useEffect(() => {
    if (!cue) return;
    // Ignore transient motion between poses and let save confirmations finish.
    const timer = setTimeout(() => say(cue, 4000), reason === 'reference' ? 0 : 1200);
    return () => clearTimeout(timer);
  }, [cue, reason, say]);

  return (
    <GuideStrip title={t('guide.' + reason, { axis: next, degrees: MIN_ROTATION })}
      detail={t('guide.' + solvePattern)} dwell={guide?.dwell}
      metric={<>
        <span>{t('guide.pairs', { number: poses.length })}</span>
        {guide?.angle != null && <span>{t('guide.delta', { angle: guide.angle.toFixed(1) })}</span>}
      </>}
      diagram={
        <div className="guide-axes" aria-label={t('guide.axes')}>
          {AXES.map(axis => (
            <div key={axis}>
              {['-', '', '+'].map(sign => (
                <span key={sign} className={!sign ? 'axis' : covered.has(axis + sign) ? 'full'
                  : poses.length && (next === axis || next === axis + sign) ? 'target' : ''}>
                  {sign || axis}
                </span>
              ))}
            </div>
          ))}
        </div>
      }/>
  );
}
