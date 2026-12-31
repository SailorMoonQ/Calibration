import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, streamWsUrl } from '../api/client.js';
import { useReportCamera } from '../lib/telemetry.jsx';

// JPEG-per-message WebSocket → canvas via createImageBitmap. The previous
// MJPEG-via-<img> path leaked Chromium connection slots on tab switch (the
// multipart parser doesn't reliably abort on src clear), so we fetch frames
// over a WebSocket and decode them off the main thread. Draws are coalesced
// through requestAnimationFrame so a 60 fps camera doesn't paint past the
// display refresh, and any in-flight bitmap is dropped on the next frame.
//
// Wire format, matched by /stream/ws and LiveDetectedFrame:
//   [u32 LE json_len][json meta][jpeg bytes]
// LivePreview ignores meta — we only need the JPEG bytes.
function parseFrame(buf) {
  const dv = new DataView(buf);
  const hLen = dv.getUint32(0, true);
  const jpeg = new Uint8Array(buf, 4 + hLen);
  return jpeg;
}

export function LivePreview({ device, fps = 30, quality = 70, mirror = false, onCanvas }) {
  const { t } = useTranslation();
  const [info, setInfo] = useState(null);
  const [status, setStatus] = useState('connecting');
  const canvasRef = useRef(null);
  // Hand the drawing surface to the parent when asked, so a consumer (the camera
  // parameters tab) can read pixels off the frames already being painted instead
  // of opening a second stream just to measure them.
  useEffect(() => { if (onCanvas) onCanvas(canvasRef); }, [onCanvas]);
  const wsRef = useRef(null);

  useEffect(() => {
    if (!device) return;
    let received = 0;
    let accepted = 0;
    let cancelled = false;
    let pending = null;        // ImageBitmap waiting to be drawn
    let rafId = null;

    const draw = () => {
      rafId = null;
      const bm = pending;
      pending = null;
      if (!bm) return;
      const c = canvasRef.current;
      if (!c || cancelled) { bm.close(); return; }
      if (c.width !== bm.width || c.height !== bm.height) {
        c.width = bm.width;
        c.height = bm.height;
      }
      const ctx = c.getContext('2d');
      ctx.drawImage(bm, 0, 0);
      bm.close();
    };

    (async () => {
      const wsUrl = await streamWsUrl(device, { fps, quality, detect: false });
      if (cancelled) return;
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;
      ws.onclose = () => {
        if (!cancelled) {
          clearInterval(id);
          setStatus('unavailable');
        }
      };
      ws.onmessage = async (ev) => {
        if (cancelled || !(ev.data instanceof ArrayBuffer)) return;
        const order = ++received;
        let jpeg;
        try { jpeg = parseFrame(ev.data); } catch { return; }
        const blob = new Blob([jpeg], { type: 'image/jpeg' });
        let bm;
        try { bm = await createImageBitmap(blob); }
        catch { return; }
        if (cancelled || ws.readyState !== WebSocket.OPEN || order <= accepted) {
          bm.close();
          return;
        }
        if (!accepted) setStatus('live');
        accepted = order;
        // Latest-wins: drop any bitmap that hasn't drawn yet so we never paint
        // older frames after newer ones have arrived.
        if (pending) pending.close();
        pending = bm;
        if (rafId == null) rafId = requestAnimationFrame(draw);
      };
    })();

    // Slow poll: capture_fps / advertised fps / resolution don't change often,
    // and each /stream/info call goes through source_manager.get + release with
    // a wait_frame inside, so over-polling adds real per-call cost. 2 s feels
    // live enough for the corner readout without thrashing the source.
    const id = setInterval(() => {
      api.streamInfo(device).then(i => !cancelled && setInfo(i)).catch(() => {});
    }, 2000);

    return () => {
      cancelled = true;
      clearInterval(id);
      if (rafId != null) cancelAnimationFrame(rafId);
      if (pending) { pending.close(); pending = null; }
      if (wsRef.current) {
        try { wsRef.current.close(); } catch { /* swallow */ }
        wsRef.current = null;
      }
      setStatus('connecting');
      setInfo(null);
    };
  }, [device, fps, quality]);
  useReportCamera(device, info?.capture_fps, fps);

  if (!device) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: '100%', height: '100%', color: 'var(--view-text-2)',
        fontFamily: 'JetBrains Mono', fontSize: 11,
      }}>{t('preview.pickCamera')}</div>
    );
  }

  const capFps = info?.capture_fps;
  const fpsColor = capFps == null
    ? 'var(--view-text-2)'
    : capFps >= fps * 0.85 ? 'var(--ok)'
    : capFps >= fps * 0.5 ? 'var(--warn)'
    : 'var(--err)';

  return (
    <>
      <canvas ref={canvasRef}
              style={{ width: '100%', height: '100%', objectFit: 'contain', display: 'block',
                       transform: mirror ? 'scaleX(-1)' : undefined }}/>
      {status !== 'live' && (
        <div style={{
          position: 'absolute', inset: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          color: 'var(--view-text-2)', fontFamily: 'JetBrains Mono', fontSize: 11,
          pointerEvents: 'none', padding: 16, textAlign: 'center',
          background: 'var(--view-bg)',
        }}>{status === 'connecting' ? t('preview.connecting') : t('preview.unavailable')}</div>
      )}
      <div className="vp-corner-read left">
        <div>{t('preview.capture')} <b style={{ color: fpsColor }}>{capFps != null ? capFps.toFixed(1) : '—'}</b> fps · {t('preview.target')} <b>{fps}</b></div>
        {info?.width != null && <div>{info.width}×{info.height}</div>}
        {info?.fps_advertised ? <div>drv {info.fps_advertised.toFixed(1)} fps</div> : null}
      </div>
    </>
  );
}
