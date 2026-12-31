import { basename, childPath } from '../lib/paths.js';
import { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Section, Seg, Chk, Field, Matrix, KV } from '../components/primitives.jsx';
import { DetectedFrame } from '../components/DetectedFrame.jsx';
import { LivePreview } from '../components/LivePreview.jsx';
import { LiveDetectedFrame } from '../components/LiveDetectedFrame.jsx';
import { Ros2TopicPicker } from '../components/Ros2TopicPicker.jsx';
import { useCameraSource, CameraSourcePanel } from '../components/CameraSource.jsx';
import {
  Scene3D, Frustum3D, HMD3D, Controller3D, Flange3D, Chessboard3D, RigidLink3D,
} from '../components/scene3d.jsx';
import {
  FrameStrip, ResultsPanel, ErrorPanel, TargetPanel,
  CaptureControls, SolverButton, SolverPanel,
  trafficKindForRms, trafficColor,
} from '../components/panels.jsx';
import { makeT, applyT, composeT } from '../lib/math3d.js';
import { boardPayload, restoreBoard, DEFAULT_BOARD } from '../lib/board.js';
import { computeCoverage, cellIndexFor } from '../lib/coverage.js';
import { api, pickFolder, pickSaveFile, pickOpenFile, openPath, posesWsUrl } from '../api/client.js';
import { HandEyeGuide } from '../components/CaptureGuide.jsx';
import { guideFrame, poseProblem } from '../lib/handEyeGuide.js';
import { pushCaptureUndo } from '../lib/captureHistory.js';
import { useVoicePrompts } from '../lib/voice.js';
import { useVoiceCommands } from '../lib/voiceControl.js';

const CAMERA_SLOT_RE = /(?:^|\/)(head|left|right|back)(?:\/|$)/;

function cameraSlotFromSource(...sources) {
  for (const s of sources) {
    const m = CAMERA_SLOT_RE.exec((s || '').replaceAll('\\', '/'));
    if (m) return m[1];
  }
  return null;
}

const TRACKER_SOURCES = [
  { value: 'arx',     label: 'ARX 双臂' },
  { value: 'oculus',  label: 'Oculus Reader' },
  { value: 'pico',    label: 'PICO' },
  { value: 'ros2',    label: 'ROS2 topic' },
  { value: 'steamvr', label: 'SteamVR' },
  { value: 'file',    label: 'JSON file' },
];

export function HandEyeTab({ active, solvePattern, setSolvePattern, tweaks }) {
  const { t } = useTranslation();
  const [kind, setKind] = useState('hmd');
  const isHMD = kind === 'hmd';
  const trackerLabel = isHMD ? t('handeye.trackerHmd') : t('handeye.trackerController');
  const xmatLabel = isHMD ? 'T_hmd_cam' : 'T_ctrl_cam';

  const [board, setBoard] = useState(DEFAULT_BOARD);
  const [method, setMethod] = useState('park');
  const [showBoard, setShowBoard] = useState(true);

  const [trackerSource, setTrackerSource] = useState('file');
  // 3D glyph for the live pose: ARX is an arm end-flange, VR sources are
  // headset/controller. Falls back to kind (hmd vs ctrl) for non-arx sources.
  const TrackerGlyph = trackerSource === 'arx' ? Flange3D : (isHMD ? HMD3D : Controller3D);
  const [oculusDevice, setOculusDevice] = useState('');
  const [picoDevice, setPicoDevice] = useState('');
  const [arxDevice, setArxDevice] = useState('arx_ee_r');
  const [trackerRos2Topic, setTrackerRos2Topic] = useState('');
  const [steamvrSerial, setSteamvrSerial] = useState('');

  const [datasetPath, setDatasetPath] = useState('');
  const [datasetFiles, setDatasetFiles] = useState([]);
  const [posesPath, setPosesPath] = useState('');
  const [camInt, setCamInt] = useState(null); // { K, D, path, distortion_model }

  const [viewMode, setViewMode] = useState('live');

  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  // status carries a message plus an explicit error flag so the solver-status
  // colour is language-independent (no regex-matching the localized text).
  const [status, setStatusMsg] = useState('');
  const [statusErr, setStatusErr] = useState(false);
  const setStatus = (msg, isErr = false) => { setStatusMsg(msg); setStatusErr(isErr); };

  const say = useVoicePrompts(tweaks?.voicePrompts, setStatus);

  // Live tracker stream (used to attach pose to each captured image).
  const [connected, setConnected] = useState(false);
  const [poseHz, setPoseHz] = useState(0);
  const [poseStaleMs, setPoseStaleMs] = useState(null);
  const [livePoseT, setLivePoseT] = useState(null);  // 4x4 reflected for the 3D scene
  const wsRef = useRef(null);
  const latestPoseRef = useRef(null);  // {ts, T, device}
  const poseTickWindowRef = useRef([]); // last ~1s of wall_ts for fps calc

  const deviceKey = useMemo(() => {
    if (trackerSource === 'arx')     return arxDevice || 'arx_ee_r';
    if (trackerSource === 'oculus')  return oculusDevice || (kind === 'ctrl' ? 'controller_R' : 'hmd');
    if (trackerSource === 'pico')    return picoDevice || (kind === 'ctrl' ? 'pico_ctrl_r' : 'pico_hmd');
    if (trackerSource === 'steamvr') return steamvrSerial || (kind === 'ctrl' ? 'controller_R' : 'tracker_0');
    return null;
  }, [trackerSource, oculusDevice, picoDevice, arxDevice, steamvrSerial, kind]);

  const onConnectTracker = useCallback(async () => {
    if (wsRef.current) return;
    if (trackerSource === 'file' || trackerSource === 'ros2') {
      setStatus(t('handeye.notSupportedLive', { source: trackerSource }));
      return;
    }
    const device = deviceKey;
    if (!device) { setStatus(t('handeye.pickTrackerDevice')); return; }
    setStatus(t('handeye.connectingTracker'));
    try {
      const url = await posesWsUrl({ fps: 30, sources: [trackerSource] });
      // Re-check after the await: a second click while the URL resolved would
      // otherwise open a second socket and leak the first.
      if (wsRef.current) return;
      const ws = new WebSocket(url);
      wsRef.current = ws;
      ws.onopen = () => { setConnected(true); setStatus(t('handeye.wsOpen', { source: trackerSource })); };
      ws.onclose = () => {
        if (wsRef.current !== ws) return;
        setConnected(false);
        wsRef.current = null;
        latestPoseRef.current = null;
        setPoseStaleMs(null);
        setPoseHz(0);
        setLivePoseT(null);
      };
      ws.onerror = () => setStatus(t('handeye.wsError'));
      ws.onmessage = (ev) => {
        if (wsRef.current !== ws) return;
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'error') { setStatus(t('handeye.sourceError', { source: m.source, message: m.message })); return; }
        if (m.type !== 'sample' || !m.poses) return;
        const T = m.poses[device];
        if (!T) return;
        const ts = (typeof m.wall_ts === 'number') ? m.wall_ts : (Date.now() / 1000);
        latestPoseRef.current = { ts, T, device };
        const win = poseTickWindowRef.current;
        win.push(ts);
        const cutoff = ts - 1.0;
        while (win.length && win[0] < cutoff) win.shift();
      };
    } catch (e) { setStatus(t('handeye.connectFailed', { error: e.message })); }
  }, [trackerSource, deviceKey, t]);

  const onDisconnectTracker = useCallback(() => {
    const ws = wsRef.current;
    if (!ws) return;
    try { ws.close(); } catch { /* swallow */ }
    wsRef.current = null;
    setConnected(false);
    latestPoseRef.current = null;
    setPoseStaleMs(null);
    setPoseHz(0);
    setLivePoseT(null);
  }, []);

  // Refresh staleness/fps readout twice a second from the ref-held buffer,
  // and reflect the latest pose into React state at 10 Hz so the 3D scene
  // animates smoothly without re-rendering on every WS tick.
  useEffect(() => {
    if (!connected) return;
    const slow = setInterval(() => {
      const lp = latestPoseRef.current;
      if (lp) setPoseStaleMs(Math.max(0, Math.round((Date.now() / 1000 - lp.ts) * 1000)));
      setPoseHz(poseTickWindowRef.current.length);
    }, 500);
    const fast = setInterval(() => {
      const lp = latestPoseRef.current;
      setLivePoseT(poseProblem(lp, Date.now()) ? null : lp.T);
    }, 100);
    return () => { clearInterval(slow); clearInterval(fast); };
  }, [connected]);

  // Always disconnect on unmount.
  useEffect(() => () => onDisconnectTracker(), [onDisconnectTracker]);

  const [captureMode, setCaptureMode] = useState('free');
  const guided = captureMode === 'pose';
  const [autoCapture, setAutoCapture] = useState(false);
  const [autoCaptureRate, setAutoCaptureRate] = useState(0.5);  // seconds between snaps

  // Hold the latest onSnap/onDrop/onUndo in refs so the keyboard handler always
  // calls the up-to-date closure without resubscribing on every state tick.
  const onSnapRef = useRef(null);
  const onDropRef = useRef(null);
  const onUndoRef = useRef(null);
  const onRunRef = useRef(null);
  const lastVoiceCommandRef = useRef({ command: '', ts: 0 });

  const acceptVoiceCommand = useCallback((command) => {
    const now = performance.now();
    const last = lastVoiceCommandRef.current;
    if (last.command === command && now - last.ts < 1200) return false;
    lastVoiceCommandRef.current = { command, ts: now };
    return true;
  }, []);

  const voiceHandlers = useMemo(() => ({
    calibrate: () => {
      if (!acceptVoiceCommand('calibrate')) return;
      onRunRef.current?.();
    },
    photo: () => {
      if (!acceptVoiceCommand('snap')) return;
      onSnapRef.current?.();
    },
    capture: () => {
      if (!acceptVoiceCommand('snap')) return;
      onSnapRef.current?.();
    },
  }), [acceptVoiceCommand]);

  useVoiceCommands(active === 'handeye' && !!tweaks?.voiceCommands, voiceHandlers);

  // Undo stack — bounded LIFO, entries: { kind:'snap'|'drop', path, trashPath? }
  const undoStackRef = useRef([]);
  const pushUndo = entry => pushCaptureUndo(undoStackRef.current, entry);

  // Keep a ref-shadowed count so the keyboard handler can read it without
  // closing over stale state.
  const datasetCountRef = useRef(0);
  useEffect(() => { datasetCountRef.current = datasetFiles.length; }, [datasetFiles.length]);

  const refreshDataset = async () => {
    if (!datasetPath) return [];
    const r = await api.listDataset(datasetPath);
    setDatasetFiles(r.files);
    return r.files;
  };

  const lastAutoSnapRef = useRef(0);
  const snapInFlightRef = useRef(false);

  const errByPath = useMemo(() => {
    if (!result?.ok) return null;
    const m = new Map();
    (result.detected_paths || []).forEach((name, i) => m.set(name, result.per_frame_err?.[i] ?? null));
    return m;
  }, [result]);

  // err is null for frames the solver didn't use (board not detected / no pose) —
  // the strip renders those as a grey "—", never a green 0.00 (which would read
  // as "perfect" when it actually means "not measured").
  const frames = useMemo(() => datasetFiles.map((p, i) => {
    const e = errByPath?.get(basename(p));
    return { id: i + 1, err: e == null ? null : e, tx: 0, ty: 0, rot: 0 };
  }), [datasetFiles, errByPath]);
  const [selected, setSelected] = useState(1);
  const selectedPath = datasetFiles[selected - 1];

  const cam = useCameraSource({
    pollEnabled: viewMode === 'live' || datasetFiles.length === 0,
  });
  const { liveDevice } = cam;
  const [saved, setSaved] = useState(null);
  const [guide, setGuide] = useState(null);
  const guideRef = useRef(null);
  const lastDetection = useRef(null);
  const setup = useMemo(() => ({
    liveDevice, trackerSource, deviceKey, kind, solvePattern, board,
  }), [liveDevice, trackerSource, deviceKey, kind, solvePattern, board]);
  const session = useMemo(() => ({ datasetPath, setup }), [datasetPath, setup]);
  const currentSession = useRef(session);
  useEffect(() => {
    currentSession.current = session;
    undoStackRef.current = [];
  }, [session]);

  // Keep dropped records for undo. Only successfully saved images still
  // present in this session contribute to directions or grid coverage.
  const activeRecords = saved?.setup === setup && saved.dir === datasetPath ? saved : null;
  const recordedCount = activeRecords?.count ?? 0;
  const { poses, cells } = useMemo(() => {
    const files = new Set(datasetFiles.map(basename));
    const present = (activeRecords?.frames ?? []).filter(frame => files.has(frame.name));
    return {
      poses: present.filter(frame => frame.T).map(frame => frame.T),
      cells: new Set(present.map(frame => frame.cell).filter(cell => cell != null)),
    };
  }, [activeRecords, datasetFiles]);

  const stream = useMemo(() => ({
    session, connected, viewMode, guided, autoCapture, poses,
  }), [session, connected, viewMode, guided, autoCapture, poses]);
  useEffect(() => {
    guideRef.current = null;
    lastDetection.current = null;
  }, [stream]);

  useEffect(() => {
    if (!datasetPath) return;
    let cancelled = false;
    api.listDataset(datasetPath).then(r => {
      if (cancelled) return;
      setDatasetFiles(r.files);
      setSelected(1);
      setStatus(t('common.images', { count: r.count }));
    }).catch(e => !cancelled && setStatus(t('common.listingFailed', { error: e.message })));
    return () => { cancelled = true; };
  }, [datasetPath, t]);

  const onPickDataset = async () => {
    const p = await pickFolder(datasetPath || undefined);
    if (p && p !== datasetPath) { setDatasetFiles([]); setDatasetPath(p); }
  };

  const onPickPoses = async () => {
    const p = await pickOpenFile({ filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (p) { setPosesPath(p); setStatus(t('handeye.posesLoaded', { name: basename(p) })); }
  };

  const onLoadIntrinsics = async () => {
    const p = await pickOpenFile({});
    if (!p) return;
    try {
      const isCameraIntrix = basename(p) === 'camera_intrix.yaml';
      const slot = isCameraIntrix ? cameraSlotFromSource(liveDevice, datasetPath) : null;
      const resp = await api.loadCalibration(p, slot ? { slot } : {});
      const d = resp.data || {};
      if (!d.K || !d.D) { setStatus(t('handeye.noKdInYaml', { name: basename(p) })); return; }
      const distortionModel = (d.distortion_model || d.model || 'pinhole').toLowerCase();
      setCamInt({
        K: d.K,
        D: d.D,
        path: p,
        distortion_model: distortionModel.includes('fish') || distortionModel.includes('equidistant') ? 'fisheye' : 'pinhole',
        camera_slot: d.camera_slot || slot || null,
        image_size: d.image_size || null,
      });
      const name = d.camera_slot ? `${basename(p)}:${d.camera_slot}` : basename(p);
      setStatus(t('handeye.intrinsicsLoaded', { name }));
    } catch (e) { setStatus(t('handeye.intrinsicsLoadFailed', { error: e.message })); }
  };

  const captureFrame = async cell => {
    let dir = datasetPath;
    if (!dir) {
      const picked = await pickFolder();
      if (!picked) { setStatus(t('common.pickSessionFolder')); return; }
      setDatasetPath(picked); dir = picked;
    }
    if (!liveDevice) { setStatus(t('common.pickCamera')); return; }

    // Read pose snapshot BEFORE the snap so time skew is bounded by image-write
    // latency, not the snap RPC round trip. lp may be null (image-only snap).
    const lp = connected ? latestPoseRef.current : null;
    if (guided || connected) {
      const problem = poseProblem(lp, Date.now());
      if (problem === 'tracker') { setStatus(t('handeye.noPoseYet')); return false; }
      if (problem === 'stale') {
        setStatus(t('handeye.poseStale', { ms: Math.round(Date.now() - lp.ts * 1000) }));
        return false;
      }
      if (problem) { setStatus(t('handeye.poseDegenerate')); return false; }
    }

    let imagePath;
    try {
      const r = await api.snap(liveDevice, dir);
      imagePath = r.path;
    } catch (e) { setStatus(t('common.snapFailed', { error: e.message })); return; }

    const fname = basename(imagePath);

    let count = recordedCount;
    if (lp) {
      const posesPathLocal = childPath(dir, 'poses.json');
      const meta = { tracker_source: trackerSource, device: lp.device, kind };
      let appended = false;
      for (let attempt = 0; attempt < 2 && !appended; attempt++) {
        try {
          const r = await api.appendHandeyePose({
            poses_path: posesPathLocal, basename: fname, T: lp.T, ts: lp.ts, meta,
          });
          appended = true;
          count = r.n;
        } catch (e) {
          if (attempt === 1) {
            if (currentSession.current.datasetPath !== dir || currentSession.current.setup !== setup) return false;
            // The image reached disk. Keep it visible and undoable, but leave
            // it out of paired coverage and stop before creating more orphans.
            setAutoCapture(false);
            pushUndo({ kind: 'snap', path: imagePath });
            setStatus(t('handeye.imagePoseAppendFailed', { error: e.message }), true);
            const files = await api.listDataset(dir);
            if (currentSession.current.datasetPath === dir) {
              setDatasetFiles(files.files);
              setSelected(files.files.indexOf(imagePath) + 1 || files.files.length);
            }
            return false;
          }
        }
      }
    }
    if (currentSession.current.datasetPath !== dir || currentSession.current.setup !== setup) return false;
    if (lp) setPosesPath(childPath(dir, 'poses.json'));
    const frame = { name: fname, cell, T: lp?.T };
    setSaved({ dir, setup, count, frames: [...(activeRecords?.frames ?? []), frame] });
    pushUndo({ kind: 'snap', path: imagePath });
    setStatus(t(lp ? 'handeye.snappedPose' : 'handeye.snapImageOnly', { name: fname }));
    say(lp ? 'pair' : 'captured', 600);

    const ls = await api.listDataset(dir);
    if (currentSession.current.datasetPath !== dir || currentSession.current.setup !== setup) return false;
    setDatasetFiles(ls.files);
    setSelected(ls.files.length);
    return true;
  };

  const onSnap = async (cell = null) => {
    if (snapInFlightRef.current || busy) return false;
    snapInFlightRef.current = true;
    try {
      return await captureFrame(cell);
    } catch (error) {
      setStatus(t('common.snapFailed', { error: error.message }), true);
      return false;
    } finally {
      snapInFlightRef.current = false;
    }
  };

  const onDrop = async () => {
    if (!selectedPath) { setStatus(t('common.noFrameSelected')); return; }
    const name = basename(selectedPath);
    try {
      const r = await api.deleteFrame(selectedPath);
      pushUndo({ kind: 'drop', path: selectedPath, trashPath: r.trash_path });
      const files = await refreshDataset();
      const newLen = files?.length ?? 0;
      setSelected(Math.min(Math.max(1, selected), Math.max(1, newLen)));
      if (newLen === 0) setViewMode('live');
      setStatus(t('common.dropped', { name }));
    } catch (e) { setStatus(t('common.dropFailed', { error: e.message }), true); }
  };

  const onUndo = async () => {
    const stack = undoStackRef.current;
    if (!stack.length) { setStatus(t('common.nothingToUndo')); return; }
    const entry = stack.pop();
    try {
      if (entry.kind === 'snap') {
        await api.deleteFrame(entry.path);
        const files = await refreshDataset();
        const newLen = files?.length ?? 0;
        setSelected(Math.min(Math.max(1, selected), Math.max(1, newLen)));
        if (newLen === 0) setViewMode('live');
        setStatus(t('common.undidSnap', { name: basename(entry.path) }));
      } else if (entry.kind === 'drop') {
        await api.restoreFrame(entry.trashPath, entry.path);
        const files = await refreshDataset();
        const idx = files.findIndex(p => p === entry.path);
        if (idx >= 0) { setSelected(idx + 1); setViewMode('frame'); }
        setStatus(t('common.undidDrop', { name: basename(entry.path) }));
      }
    } catch (e) {
      stack.push(entry);
      setStatus(t('common.undoFailed', { error: e.message }), true);
    }
  };
  useEffect(() => {
    onSnapRef.current = onSnap;
    onUndoRef.current = onUndo;
    onDropRef.current = onDrop;
  });

  // Keyboard shortcuts: ←/→ frame nav, Space=snap, Ctrl+Z=undo, Del/Bksp=drop.
  // Mirror the FisheyeTab handler exactly so muscle memory transfers.
  useEffect(() => {
    const handler = (e) => {
      const tag = (e.target?.tagName || '').toUpperCase();
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'TEXTAREA') return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setSelected(s => Math.max(1, s - 1));
        setViewMode('frame');
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setSelected(s => Math.min(datasetCountRef.current || 1, s + 1));
        setViewMode('frame');
      } else if (e.key === ' ') {
        e.preventDefault();
        onSnapRef.current?.();
      } else if ((e.key === 'z' || e.key === 'Z') && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        onUndoRef.current?.();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        onDropRef.current?.();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const onAutoMeta = useCallback(async meta => {
    if (!liveDevice || !datasetPath || snapInFlightRef.current || busy) return;
    if (meta.det_seq != null && meta.det_seq === lastDetection.current) return;
    lastDetection.current = meta.det_seq;
    const { corners, image_size: size } = meta;
    if (guided) {
      const sample = connected ? latestPoseRef.current : null;
      const state = guideFrame(guideRef.current, meta, sample, poses, Date.now());
      guideRef.current = state;
      setGuide({ stream, ...state });
      if (state.reason !== 'ready') return;
    }
    if (!autoCapture || !size || !corners || corners.length < 4) return;
    const now = performance.now();
    if (now - lastAutoSnapRef.current < autoCaptureRate * 1000) return;

    const [x, y] = corners.reduce(([sx, sy], [cx, cy]) => [sx + cx, sy + cy], [0, 0]);
    const idx = cellIndexFor(x / corners.length, y / corners.length, size);
    if (idx == null || (!guided && cells.has(idx))) return;
    lastAutoSnapRef.current = now;
    guideRef.current = null;
    await onSnapRef.current?.(idx);
  }, [guided, connected, poses, stream, cells, autoCapture, autoCaptureRate, liveDevice, datasetPath, busy]);

  const onRun = async () => {
    if (!datasetPath) { setStatus(t('handeye.pickDatasetFolder'), true); say('solveFail'); return; }
    // Any tracker source works for solving — live capture (oculus/pico/steamvr)
    // already writes poses.json next to the images and points posesPath at it,
    // so the solver consumes it exactly like a hand-picked JSON file. The only
    // hard requirement is that some poses.json exists, checked next.
    if (!posesPath) { setStatus(t('handeye.pickPosesJson'), true); say('solveFail'); return; }
    if (!camInt) { setStatus(t('handeye.loadCamIntrinsics'), true); say('solveFail'); return; }
    setBusy(true); setStatus(t('handeye.solvingAxxb')); say('solveStart');
    try {
      const res = await api.calibrate('handeye', {
        method, kind, pattern: solvePattern,
        board: boardPayload(board),
        dataset_path: datasetPath,
        poses_path: posesPath,
        K: camInt.K, D: camInt.D,
        distortion_model: camInt.distortion_model,
      });
      setResult(res);
      setStatus(res.ok
        ? t('handeye.rmsResult', { rot: res.rms.toFixed(3), trans: res.final_cost.toFixed(2), message: res.message })
        : t('common.failed', { message: res.message }), !res.ok);
      say(res.ok ? 'solveOk' : 'solveFail');
    } catch (e) { setStatus(t('common.error', { error: e.message }), true); say('solveFail'); } finally { setBusy(false); }
  };
  useEffect(() => { onRunRef.current = onRun; });

  const onSaveYaml = async () => {
    if (!result?.ok) { setStatus(t('common.nothingToSave')); return; }
    const p = await pickSaveFile({ defaultPath: `handeye_${kind}.yaml` });
    if (!p) return;
    try {
      await api.saveCalibration({
        path: p, kind: 'handeye',
        result, board: boardPayload(board), dataset_path: datasetPath || null,
      });
      setStatus(t('common.saved', { path: p }));
    } catch (e) { setStatus(t('common.saveFailed', { error: e.message })); }
  };

  const onLoadYaml = async () => {
    const p = await pickOpenFile({});
    if (!p) return;
    try {
      const resp = await api.loadCalibration(p);
      const d = resp.data || {};
      setBoard(current => restoreBoard(d.board, current));
      setResult({
        ok: true, rms: d.rms ?? 0,
        K: d.K || null, D: d.D || [], T: d.T || null,
        per_frame_err: d.frames?.per_frame_err || [],
        per_frame_rotation_deg: d.frames?.per_frame_rotation_deg || [],
        per_frame_residuals: [], detected_paths: d.frames?.names || [],
        iterations: d.frames?.used || 0,
        // rms here is rotation rms (degrees); final_cost is translation rms (mm).
        // Prefer explicit rot_rms/pos_rms when the YAML carries them.
        final_cost: d.pos_rms ?? d.final_cost ?? 0,
        message: `loaded from ${p}`,
      });
      setStatus(t('common.loaded', { path: p }));
    } catch (e) { setStatus(t('common.loadFailed', { error: e.message })); }
  };

  const Tmat = result?.T ?? [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  const tVec = [Tmat[0][3], Tmat[1][3], Tmat[2][3]];
  const tMm = tVec.map(v => v * 1000);
  const tNorm = Math.hypot(...tMm);

  const rpyDeg = (() => {
    const R = [[Tmat[0][0], Tmat[0][1], Tmat[0][2]],
               [Tmat[1][0], Tmat[1][1], Tmat[1][2]],
               [Tmat[2][0], Tmat[2][1], Tmat[2][2]]];
    const r = (v) => (v * 180) / Math.PI;
    const sy = Math.hypot(R[0][0], R[1][0]);
    if (sy < 1e-6) return [r(Math.atan2(-R[1][2], R[1][1])), r(Math.atan2(-R[2][0], sy)), 0];
    return [r(Math.atan2(R[2][1], R[2][2])), r(Math.atan2(-R[2][0], sy)), r(Math.atan2(R[1][0], R[0][0]))];
  })();

  const rotationDeg = result?.per_frame_rotation_deg ?? [];
  const translationMm = result?.per_frame_err ?? [];

  const rotRms = result?.ok ? result.rms : 0;
  const transRms = result?.ok ? result.final_cost : 0;
  // Traffic-light thresholds for hand-eye quality: rotation in degrees,
  // translation in millimetres. The overall pill reflects the worse axis.
  const HE_ROT_OK = 0.5, HE_ROT_WARN = 1.0;        // degrees
  const HE_TRANS_OK = 2.0, HE_TRANS_WARN = 5.0;    // mm
  const rotKind = result?.ok ? trafficKindForRms(rotRms, HE_ROT_OK, HE_ROT_WARN) : 'idle';
  const transKind = result?.ok ? trafficKindForRms(transRms, HE_TRANS_OK, HE_TRANS_WARN) : 'idle';
  const overallKind = result?.ok
    ? (rotKind === 'err' || transKind === 'err' ? 'err'
      : rotKind === 'warn' || transKind === 'warn' ? 'warn' : 'ok')
    : 'idle';
  const overallColor = trafficColor(overallKind);
  const vpW = 900, vpH = 620;

  // Coverage. Two sources, in order of preference:
  //   1. After solve — derive from per_frame_residuals + image_size, the
  //      authoritative "where on the sensor did detected boards actually
  //      land" view. Same path Intrinsics uses.
  //   2. During recording — fall back to the cells the live auto-capture
  //      callback has already claimed, so the user sees the grid fill
  //      out as they wave the rig around even before solving.
  const coverage = useMemo(() => {
    const fromSolve = computeCoverage(result?.per_frame_residuals, result?.image_size);
    if (fromSolve.filled > 0) return fromSolve;
    const { total } = fromSolve;
    const grid = Array.from({ length: total }, (_, index) => cells.has(index));
    const filled = grid.filter(Boolean).length;
    return { cells: grid, filled, total, percent: Math.round((filled / total) * 100) };
  }, [result, cells]);

  return (
    <div className="workspace">
      <div className="rail">
        <div className="rail-header">
          <span>{t('handeye.railTitlePrefix', { tracker: trackerLabel })}</span>
          <span className="mono" style={{color:'var(--text-4)'}}>AX=XB</span>
        </div>
        <div className="rail-scroll">
          <CameraSourcePanel source={cam} onLivePreview={() => setViewMode('live')}/>
          <Section
            title={t('handeye.trackerSource')}
            hint={
              trackerSource === 'file'    ? (posesPath ? basename(posesPath) : t('handeye.pickJson')) :
              trackerSource === 'arx'     ? (arxDevice || t('handeye.pickDevice')) :
              trackerSource === 'oculus' || trackerSource === 'pico' ? deviceKey :
              trackerSource === 'ros2'    ? (trackerRos2Topic || t('handeye.pickTopic')) :
                                            (steamvrSerial || t('handeye.pickTracker'))
            }
          >
            <Field label={t('handeye.source')}>
              <select className="select" value={trackerSource} disabled={connected}
                onChange={e => setTrackerSource(e.target.value)}>
                {TRACKER_SOURCES.map(s => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
            </Field>
            {trackerSource !== 'arx' && (
              <Field label={t('handeye.body')}>
                <select className="select" value={kind} disabled={connected}
                  onChange={e => setKind(e.target.value)}>
                  <option value="hmd">HMD</option>
                  <option value="ctrl">{t('handeye.trackerController')}</option>
                </select>
              </Field>
            )}
            {trackerSource === 'arx' && (
              <>
                <Field label={t('handeye.arm')}>
                  <select className="select" value={arxDevice} disabled={connected}
                    onChange={e => setArxDevice(e.target.value)}>
                    <option value="arx_ee_r">{t('handeye.armRight')}</option>
                    <option value="arx_ee_l">{t('handeye.armLeft')}</option>
                  </select>
                </Field>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                  {t('handeye.arxHint')}
                </div>
              </>
            )}
            {trackerSource === 'oculus' && (
              <>
                <Field label={t('handeye.device')}>
                  <select className="select" value={oculusDevice} disabled={connected}
                    onChange={e => setOculusDevice(e.target.value)}>
                    <option value="">{kind === 'ctrl' ? 'controller_R' : 'hmd'}</option>
                    <option value="quest3">Quest 3</option>
                    <option value="quest2">Quest 2</option>
                    <option value="questpro">Quest Pro</option>
                  </select>
                </Field>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                  {t('handeye.questHint')}
                </div>
              </>
            )}
            {trackerSource === 'pico' && (
              <>
                <Field label={t('handeye.device')}>
                  <select className="select" value={picoDevice} disabled={connected}
                    onChange={e => setPicoDevice(e.target.value)}>
                    <option value="">{t('common.none')}</option>
                    <option value="pico_ctrl_l">{t('handeye.controllerL')}</option>
                    <option value="pico_ctrl_r">{t('handeye.controllerR')}</option>
                    <option value="pico_hmd">{t('handeye.headset')}</option>
                  </select>
                </Field>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                  {t('handeye.picoHint')}
                </div>
              </>
            )}
            {trackerSource === 'ros2' && (
              <Ros2TopicPicker
                topic={trackerRos2Topic}
                onTopic={setTrackerRos2Topic}/>
            )}
            {trackerSource === 'steamvr' && (
              <>
                <Field label={t('handeye.serial')}>
                  <input className="input" value={steamvrSerial} placeholder={t('handeye.serialPlaceholder')} disabled={connected}
                    onChange={e => setSteamvrSerial(e.target.value)}/>
                </Field>
                <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-3)' }}>
                  {t('handeye.steamvrHint')}
                </div>
              </>
            )}
            {trackerSource === 'file' && (
              <>
                <Field label={t('handeye.file')}>
                  <input className="input" value={posesPath} placeholder={t('handeye.filePlaceholder')}
                    onChange={e => setPosesPath(e.target.value)}/>
                </Field>
                <button className="btn" onClick={onPickPoses}>{t('handeye.pickJsonBtn')}</button>
              </>
            )}
            {(trackerSource === 'arx' || trackerSource === 'oculus' || trackerSource === 'pico' || trackerSource === 'steamvr') && (
              <>
                <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:6 }}>
                  {!connected
                    ? <button className="btn primary" onClick={onConnectTracker}>{t('handeye.connect')}</button>
                    : <button className="btn ghost" onClick={onDisconnectTracker}>{t('handeye.disconnect')}</button>}
                </div>
                {connected && (
                  <div className="mono" style={{ fontSize: 10.5,
                    color: (poseStaleMs ?? 999) < 200 ? 'var(--ok)' : 'var(--warn)' }}>
                    ● {deviceKey} · {poseHz} Hz · {poseStaleMs == null ? '—' : `${poseStaleMs} ms`}
                  </div>
                )}
              </>
            )}
          </Section>
          <Section title={t('handeye.dataset')} hint={datasetFiles.length ? t('common.images', { count: datasetFiles.length }) : t('common.notLoaded')}>
            <Field label={t('common.folder')}>
              <input className="input" value={datasetPath} placeholder={t('framePlaceholder.pathOrPlaceholder')}
                onChange={e => { setDatasetPath(e.target.value); setDatasetFiles([]); }}/>
            </Field>
            <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr 1fr', gap:6 }}>
              <button className="btn" onClick={onPickDataset}>{t('handeye.pick')}</button>
              <button className="btn" disabled={!datasetPath}
                onClick={() => datasetPath && openPath(datasetPath)}>{t('handeye.open')}</button>
              <button className="btn ghost" onClick={() => { setDatasetPath(''); setDatasetFiles([]); }}>{t('common.clear')}</button>
            </div>
            {recordedCount > 0 && (
              <div className="mono" style={{ fontSize: 10.5, color:'var(--text-3)' }}>
                {t('handeye.posesEntries', { count: recordedCount })}
              </div>
            )}
          </Section>
          <Section title={t('handeye.cameraIntrinsics')} hint={camInt ? basename(camInt.path) : t('handeye.required')}>
            <button className="btn" onClick={onLoadIntrinsics}>{t('handeye.loadYamlCheck', { check: camInt ? '✓' : '' })}</button>
          </Section>
          <TargetPanel board={board} onBoard={next => {
            if (busy) return;
            setBoard(next);
            setResult(null);
          }}/>
          <Section title={t('handeye.method')} hint={`${solvePattern.replace('_', '-')} · ${method}`}>
            <Field stacked label={t('handeye.pattern')}>
              <Seg value={solvePattern} onChange={setSolvePattern} full options={[
                {value:'eye_in_hand', label:t('handeye.eyeInHand')},
                {value:'eye_to_hand', label:t('handeye.eyeToHand')},
              ]}/>
            </Field>
            <Field stacked label={t('handeye.methodLabel')}>
              <Seg value={method} onChange={setMethod} full options={[
                {value:'tsai',label:'Tsai'},{value:'park',label:'Park'},
                {value:'horaud',label:'Horaud'},{value:'daniilidis',label:'Dan.'},{value:'andreff',label:'Andreff'}
              ]}/>
            </Field>
          </Section>
          <CaptureControls
            autoCapture={autoCapture} onAuto={setAutoCapture}
            autoRate={autoCaptureRate} onAutoRate={setAutoCaptureRate}
            onSnap={() => onSnap()} onDrop={onDrop} guided={guided}
            coverage={coverage.percent} coverageCells={coverage.cells}/>
        </div>
        <SolverButton onSolve={onRun} onSave={result?.ok ? onSaveYaml : null} busy={busy} label={t('handeye.solveAxxb')}
          status={status}
          statusKind={
            !status ? undefined :
            statusErr ? 'err' :
            result?.ok ? 'ok' : 'warn'
          }/>
      </div>

      <div className="viewport">
        <div className="vp-toolbar">
          <Seg value={viewMode} onChange={setViewMode} options={[
            {value:'live',label:t('handeye.viewLive')},{value:'frame',label:t('handeye.viewFrame')},{value:'scene',label:t('handeye.viewScene')}
          ]}/>
          {viewMode === 'live' && (
            <Seg value={captureMode} onChange={value => {
              if (value !== captureMode) {
                setCaptureMode(value);
                setAutoCapture(false);
              }
            }} options={[
              { value: 'free', label: t('guide.free') },
              { value: 'pose', label: t('guide.pose') },
            ]}/>
          )}
          <Chk checked={showBoard} onChange={setShowBoard}>{t('handeye.board')}</Chk>
          <div className="spacer"/>
          <div className="read">
            {result?.ok
              ? <>{result.iterations > 0 && <>{t('handeye.pairs')} <b>{result.iterations}</b> · </>}rot <b style={{color: trafficColor(rotKind)}}>{rotRms.toFixed(3)}°</b> · trans <b style={{color: trafficColor(transKind)}}>{transRms.toFixed(2)} mm</b></>
              : <>{t('handeye.awaitingSolve')}</>}
          </div>
        </div>
        <FrameStrip frames={frames} selected={selected}
          onSelect={(id) => { setSelected(id); setViewMode('frame'); }}
          coverage={coverage.percent}
          okBelow={HE_TRANS_OK} warnBelow={HE_TRANS_WARN}
          errUnit=" mm" errHint={t('handeye.perFrameErrHint')} colorMode="mid-good"/>
        {guided && viewMode === 'live' && (
          <HandEyeGuide poses={poses} guide={guide?.stream === stream ? guide : null} solvePattern={solvePattern}
            camera={liveDevice} dataset={datasetPath} connected={connected} auto={autoCapture} say={say}/>
        )}
        <div className="vp-body" style={{ gridTemplateColumns: '1fr 0.7fr', gap: 1, background: 'var(--view-border)' }}>
          <div className="vp-cell">
            <span className="vp-label">{t('handeye.sceneLabel')}</span>
            <Scene3D w={vpW*0.6} h={vpH}>
              {(cam) => {
                const Tboard = makeT(-Math.PI/2, 0, 0, 0, 0, -0.15);
                const T_tracker_cam = makeT(
                  rpyDeg[0] * Math.PI / 180, rpyDeg[1] * Math.PI / 180, rpyDeg[2] * Math.PI / 180,
                  tVec[0], tVec[1], tVec[2],
                );
                const Tcam = livePoseT ? composeT(livePoseT, T_tracker_cam) : null;
                return (
                  <g>
                    {showBoard && <Chessboard3D T={Tboard} cam={cam} cols={board.cols} rows={board.rows} sq={board.sq}/>}
                    {livePoseT && <TrackerGlyph T={livePoseT} cam={cam}/>}
                    {Tcam && <Frustum3D T={Tcam} cam={cam} fov={0.7} aspect={1.6} label="cam"/>}
                    {livePoseT && Tcam && (
                      <RigidLink3D a={applyT(livePoseT,[0,0,0])} b={applyT(Tcam,[0,0,0])} cam={cam} color="#e3bd56"/>
                    )}
                  </g>
                );
              }}
            </Scene3D>
          </div>
          <div className="vp-cell" style={{ background: 'var(--view-bg)', overflow:'hidden' }}>
            <span className="vp-label">{viewMode !== 'live' && selectedPath ? t('handeye.camImageNamed', { name: basename(selectedPath) }) : t('handeye.camImage')}</span>
            {viewMode === 'live' && liveDevice ? (
              (autoCapture || guided)
                ? <LiveDetectedFrame device={liveDevice} board={board}
                    showCorners={showBoard} showOrigin={true}
                    onMeta={onAutoMeta}/>
                : <LivePreview device={liveDevice}/>
            ) : selectedPath ? (
              <DetectedFrame path={selectedPath} board={board}
                showCorners={showBoard} showOrigin={true} overlay="none"/>
            ) : (
              <div className="mono" style={{
                display:'flex', alignItems:'center', justifyContent:'center',
                width:'100%', height:'100%', color:'var(--text-4)', padding:12, textAlign:'center',
              }}>{t('handeye.noFramePick')}</div>
            )}
          </div>
        </div>
      </div>

      <div className="rail">
        <div className="rail-header">
          <span>{t('handeye.resultsPrefix', { label: xmatLabel })}</span>
          <span className="mono" style={{color: result?.ok ? overallColor : 'var(--text-4)'}}>
            {result?.ok ? `● ${rotRms.toFixed(2)}° / ${transRms.toFixed(1)} mm` : busy ? t('common.solvingDot') : t('common.idleDot')}
          </span>
        </div>
        <ResultsPanel result={result} busy={busy}>
          <Section title={t('handeye.transform')}>
            <Matrix m={Tmat}/>
            <KV items={[
              ['t  (mm)', `[ ${tMm[0].toFixed(1)}, ${tMm[1].toFixed(1)}, ${tMm[2].toFixed(1)} ]`, ''],
              ['rpy (°)', `[ ${rpyDeg[0].toFixed(3)}, ${rpyDeg[1].toFixed(3)}, ${rpyDeg[2].toFixed(3)} ]`, ''],
              ['||t||',   `${tNorm.toFixed(2)} mm`, 'pos'],
            ]}/>
          </Section>
          <ErrorPanel
            rms={rotRms} frames={rotationDeg} histData={rotationDeg}
            title={t('handeye.rotationError')} unit="°"
            okBelow={HE_ROT_OK} warnBelow={HE_ROT_WARN}/>
          <ErrorPanel
            rms={transRms} frames={translationMm} histData={translationMm}
            title={t('handeye.translationError')} unit="mm"
            okBelow={HE_TRANS_OK} warnBelow={HE_TRANS_WARN}/>
          <Section title={t('handeye.consistency')} hint={t('handeye.consistencyHint')}>
            <KV items={[
              [t('handeye.rotRms'),   `${rotRms.toFixed(3)}°`,    result?.ok ? (rotKind === 'ok' ? 'pos' : rotKind) : ''],
              [t('handeye.transRms'), `${transRms.toFixed(2)} mm`, result?.ok ? (transKind === 'ok' ? 'pos' : transKind) : ''],
              [t('handeye.nPairs'),   result?.iterations ? `${result.iterations}` : '—', ''],
            ]}/>
          </Section>
          <SolverPanel iters={result?.iterations || 0}
            cost={transRms} costUnit="mm" costLabel={t('handeye.transRms')}
            cond={0}
            algo={t('handeye.algo', { method })}/>
        </ResultsPanel>
        <div style={{ padding: 10, borderTop: '1px solid var(--border-soft)', background: 'var(--surface-2)', display: 'flex', gap: 6 }}>
          <button className="btn" style={{flex:1}} onClick={onLoadYaml}>{t('common.load')}</button>
          <button className="btn primary" style={{flex:1}} onClick={onSaveYaml} disabled={!result?.ok}>{t('common.saveYaml')}</button>
        </div>
      </div>
    </div>
  );
}
