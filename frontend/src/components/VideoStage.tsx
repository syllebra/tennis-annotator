import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { drawOverlay, hitTest, type StageView } from '../render';
import { hoverState, useStore } from '../store';
import type { Point } from '../math';
import { LANDMARK_LABELS } from '../math';
import { BallCam } from './BallCam';

const imageCache = new Map<string, { img: HTMLImageElement; ready: boolean }>();

const GLASS = 230;
const GLASS_ZOOM = 10;

interface GlassState {
  left: number;
  top: number;
  size: number;
  cx: number;
  cy: number;
  half: number;
  anchor: { x: number; y: number };
  cursor: { x: number; y: number };
  frame: number;
}

interface FineTarget {
  x: number;
  y: number;
  frame: number;
}

interface FineDrag {
  startX: number;
  startY: number;
  anchor: { x: number; y: number };
  frame: number;
  size: number;
  cx: number;
  cy: number;
  mode: 'selection' | 'wizard';
}

function nearestFrame(pts: number[], time: number): number {
  if (pts.length === 0) return 0;
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pts[mid]! <= time) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function VideoStage() {
  const containerRef = useRef<HTMLDivElement>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [frameBox, setFrameBox] = useState({ width: 0, height: 0 });
  const drawRef = useRef<() => void>(() => undefined);
  const viewRef = useRef<StageView | null>(null);
  const fineRef = useRef<FineDrag | null>(null);
  const [glass, setGlass] = useState<GlassState | null>(null);

  const activeId = useStore((s) => s.activeId);
  const meta = useStore((s) => s.meta);
  const doc = useStore((s) => s.doc);
  const frame = useStore((s) => s.currentFrame);
  const playing = useStore((s) => s.playing);
  const selection = useStore((s) => s.selection);
  const showCourt = useStore((s) => s.showCourt);
  const hideOtherTrajectories = useStore((s) => s.hideOtherTrajectories);
  const wizard = useStore((s) => s.wizard);
  const activeTrajectoryId = useStore((s) => s.activeTrajectoryId);
  const occlusionStart = useStore((s) => s.occlusionStart);
  const tool = useStore((s) => s.tool);
  const verify = useStore((s) => s.verify);

  const view: StageView | null = (() => {
    if (!doc) return null;
    const sequence = doc.sequences.find((s) => frame >= s.tStart && frame <= s.tEnd) ?? null;
    return {
      doc,
      sequence,
      frame,
      selection,
      showCourt,
      hideOtherTrajectories,
      wizard,
      activeTrajectoryId,
      occlusionStart,
      verify,
    };
  })();
  viewRef.current = view;

  const draw = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const cssW = canvas.clientWidth;
    const cssH = canvas.clientHeight;
    if (cssW === 0 || cssH === 0) return;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cssW, cssH);

    const state = useStore.getState();
    const video = videoRef.current;
    const current = state.currentFrame;
    let painted = false;

    if (!state.playing && state.activeId) {
      const key = `${current}@${Math.round(cssW * dpr)}`;
      const cached = imageCache.get(key);
      if (cached?.ready) {
        ctx.drawImage(cached.img, 0, 0, cssW, cssH);
        painted = true;
      } else if (!cached && state.meta) {
        const img = new Image();
        const entry = { img, ready: false };
        img.onload = () => {
          entry.ready = true;
          drawRef.current();
        };
        img.src = api.frameUrl(
          state.activeId,
          current,
          Math.min(Math.round(cssW * dpr), state.meta.table.width),
        );
        imageCache.set(key, entry);
        while (imageCache.size > 120) {
          const oldest = imageCache.keys().next().value;
          if (oldest === undefined) break;
          imageCache.delete(oldest);
        }
      }
    }

    if (!painted && video && video.readyState >= 2) {
      ctx.drawImage(video, 0, 0, cssW, cssH);
      painted = true;
    }
    if (!painted) {
      ctx.fillStyle = '#161b22';
      ctx.fillRect(0, 0, cssW, cssH);
      ctx.fillStyle = '#8b949e';
      ctx.font = '14px system-ui';
      ctx.fillText('Décodage de la frame…', 16, 28);
    }

    const currentView = viewRef.current;
    if (currentView) drawOverlay(ctx, cssW, cssH, currentView);
  }, []);

  drawRef.current = draw;

  // Fit the video inside the stage ourselves: CSS width:100% + aspect-ratio
  // + max-height stretches the box (and the canvas) when the window is short.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const compute = () => {
      const rect = container.getBoundingClientRect();
      const availableWidth = Math.max(16, rect.width - 20);
      const availableHeight = Math.max(16, rect.height - 20);
      const table = useStore.getState().meta?.table;
      const aspect = table && table.height > 0 ? table.width / table.height : 16 / 9;
      // width-first, then fall back to height-first: only one dimension is
      // rounded, so the on-screen ratio stays within half a pixel of the video
      let width = Math.floor(availableWidth);
      let height = Math.round(width / aspect);
      if (height > availableHeight) {
        height = Math.floor(availableHeight);
        width = Math.round(height * aspect);
      }
      const next = { width, height };
      setFrameBox((current) =>
        Math.abs(current.width - next.width) < 0.5 && Math.abs(current.height - next.height) < 0.5
          ? current
          : next,
      );
      setSize(next);
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(container);
    return () => observer.disconnect();
  }, [meta]);

  useEffect(() => {
    draw();
  }, [draw, frame, doc, selection, showCourt, hideOtherTrajectories, wizard, activeTrajectoryId, occlusionStart, size, playing]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const loop = () => {
      const state = useStore.getState();
      const video = videoRef.current;
      if (video && state.meta) {
        const table = state.meta.table;
        const traj = state.doc?.sequences
          .flatMap((s) => s.trajectories)
          .find((t) => t.id === state.activeTrajectoryId);
        if (state.verify && traj && video.currentTime >= (table.pts[traj.tEnd] ?? 0)) {
          video.currentTime = table.pts[traj.tStart] ?? 0;
        }
        state.syncFrame(nearestFrame(table.pts, video.currentTime));
      }
      drawRef.current();
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (playing) {
      const state = useStore.getState();
      const pts = state.meta?.table.pts ?? [];
      const target = pts[state.currentFrame] ?? 0;
      if (Math.abs(video.currentTime - target) > 0.04) video.currentTime = target;
      void video.play().catch(() => useStore.getState().setPlaying(false));
    } else {
      video.pause();
    }
  }, [playing]);

  const ratioFromEvent = (event: React.PointerEvent): Point => {
    const rect = canvasRef.current!.getBoundingClientRect();
    return [(event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height];
  };

  /** Position of the selected point/landmark, used to anchor the in-place magnifier. */
  const selectedRatio = (): { x: number; y: number; frame: number } | null => {
    const state = useStore.getState();
    const selection = state.selection;
    if (!selection || !state.doc) return null;
    if (selection.kind === 'point') {
      for (const seq of state.doc.sequences) {
        const traj = seq.trajectories.find((t) => t.id === selection.trajectoryId);
        const point = traj?.points[selection.index];
        if (point) return { x: point.x, y: point.y, frame: point.t };
      }
      return null;
    }
    const seq = state.doc.sequences.find(
      (item) => state.currentFrame >= item.tStart && state.currentFrame <= item.tEnd,
    );
    const keyframe = seq?.court.keyframes.find((k) => k.t === state.currentFrame);
    const landmark = keyframe?.landmarks[selection.landmarkId];
    if (keyframe && landmark) return { x: landmark.x, y: landmark.y, frame: keyframe.t };
    return null;
  };

  /** Opens the in-place magnifier and starts a sub-pixel (amplified) drag. */
  const startFineDrag = (
    event: React.PointerEvent,
    target?: FineTarget,
    mode: 'selection' | 'wizard' = 'selection',
  ) => {
    const state = useStore.getState();
    const table = state.meta?.table;
    const canvas = canvasRef.current;
    if (!table || !canvas) return;
    const found = target ?? selectedRatio();
    if (!found) return;
    const rect = canvas.getBoundingClientRect();
    const half = Math.max(8, Math.round(GLASS / (2 * GLASS_ZOOM)));
    const size = Math.max(16, Math.min(half * 2, Math.min(table.width, table.height)));
    const cx = Math.max(
      0,
      Math.min(table.width - size, Math.round(found.x * table.width) - Math.floor(size / 2)),
    );
    const cy = Math.max(
      0,
      Math.min(table.height - size, Math.round(found.y * table.height) - Math.floor(size / 2)),
    );
    const screenX = found.x * rect.width;
    const screenY = found.y * rect.height;
    fineRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      anchor: { x: found.x, y: found.y },
      frame: found.frame,
      size,
      cx,
      cy,
      mode,
    };
    setGlass({
      left: Math.max(0, Math.min(rect.width - GLASS, screenX - GLASS / 2)),
      top: Math.max(0, Math.min(rect.height - GLASS, screenY - GLASS / 2)),
      size,
      cx,
      cy,
      half,
      anchor: { x: found.x, y: found.y },
      cursor: { x: found.x, y: found.y },
      frame: found.frame,
    });
  };

  const stopFineDrag = () => {
    fineRef.current = null;
    setGlass(null);
    useStore.getState().endDrag();
  };

  const onPointerDown = (event: React.PointerEvent) => {
    const state = useStore.getState();
    if (!canvasRef.current || !viewRef.current) return;
    const ratio = ratioFromEvent(event);
    hoverState.x = ratio[0];
    hoverState.y = ratio[1];
    if (state.wizard) {
      const wizardBefore = state.wizard;
      const stepId = wizardBefore.ids[wizardBefore.index]!;
      state.wizardClick({ x: ratio[0], y: ratio[1] });
      const wizardAfter = useStore.getState().wizard;
      canvasRef.current.setPointerCapture?.(event.pointerId);
      if (wizardAfter) {
        const placed = wizardAfter.taken[stepId];
        if (placed) {
          startFineDrag(
            event,
            { x: placed.x, y: placed.y, frame: state.currentFrame },
            'wizard',
          );
        }
        return;
      }
      // last corner: the keyframe is committed, grab the landmark for fine-tuning
      const seq = viewRef.current?.sequence;
      if (seq) {
        state.select({ kind: 'landmark', landmarkId: stepId });
        state.beginDrag();
        startFineDrag(event, {
          x: ratio[0],
          y: ratio[1],
          frame: useStore.getState().currentFrame,
        });
      }
      return;
    }
    if (state.tool === 'anchor' || state.tool === 'path') {
      state.placeWithTool({ x: ratio[0], y: ratio[1] });
      if (useStore.getState().selection) {
        canvasRef.current.setPointerCapture?.(event.pointerId);
        startFineDrag(event);
      }
      return;
    }
    const rect = canvasRef.current.getBoundingClientRect();
    const hit = hitTest(
      viewRef.current,
      event.clientX - rect.left,
      event.clientY - rect.top,
      rect.width,
      rect.height,
    );
    if (!hit) {
      state.select(null);
      return;
    }
    if (hit.kind === 'landmark') {
      const seq = viewRef.current.sequence;
      const hasKeyframe = seq?.court.keyframes.some((k) => k.t === state.currentFrame);
      if (seq && !hasKeyframe && seq.court.keyframes.length > 0) {
        const nearest = seq.court.keyframes.reduce((best, k) =>
          Math.abs(k.t - state.currentFrame) < Math.abs(best.t - state.currentFrame) ? k : best,
        );
        state.jumpFrame(nearest.t);
      }
    }
    state.select(hit);
    state.beginDrag();
    canvasRef.current.setPointerCapture?.(event.pointerId);
    startFineDrag(event);
  };

  const onPointerMove = (event: React.PointerEvent) => {
    const state = useStore.getState();
    const ratio = ratioFromEvent(event);
    hoverState.x = ratio[0];
    hoverState.y = ratio[1];
    const fine = fineRef.current;
    const table = state.meta?.table;
    if (!fine || !table) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const zoom = GLASS / fine.size;
    const dx = (event.clientX - fine.startX) / zoom / rect.width;
    const dy = (event.clientY - fine.startY) / zoom / rect.height;
    // stay inside the magnified crop, so the crosshair never leaves the glass
    const minX = fine.cx / table.width;
    const maxX = (fine.cx + fine.size) / table.width;
    const minY = fine.cy / table.height;
    const maxY = (fine.cy + fine.size) / table.height;
    const x = Math.min(maxX, Math.max(minX, fine.anchor.x + dx));
    const y = Math.min(maxY, Math.max(minY, fine.anchor.y + dy));
    if (fine.mode === 'wizard') state.wizardMove({ x, y });
    else state.dragTo({ x, y });
    setGlass((current) => (current ? { ...current, cursor: { x, y } } : current));
  };

  const onPointerUp = () => {
    if (!fineRef.current) return;
    stopFineDrag();
  };


  return (
    <div className="stage" ref={containerRef}>
      <div
        className="stage-frame"
        ref={wrapperRef}
        style={{ width: frameBox.width || undefined, height: frameBox.height || undefined }}
      >
        <video
          ref={videoRef}
          className="stage-video"
          src={activeId ? api.mediaUrl(activeId) : undefined}
          muted
          playsInline
          preload="auto"
        />
        <canvas
          ref={canvasRef}
          className="stage-canvas"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
        {wizard && (
          <div className="stage-hint wizard">
            <span className="step">
              {wizard.index + 1}/{wizard.ids.length}
            </span>
            <span className="grow">
              {LANDMARK_LABELS[wizard.ids[wizard.index]!] ?? wizard.ids[wizard.index]}
            </span>
            <span className="dots">
              {wizard.ids.map((id, index) => (
                <span
                  key={id}
                  className={
                    index < wizard.index ? 'dot done' : index === wizard.index ? 'dot current' : 'dot'
                  }
                >
                  {index + 1}
                </span>
              ))}
            </span>
            <button className="link" onClick={() => useStore.getState().cancelWizard()}>
              annuler
            </button>
          </div>
        )}
        {verify && <BallCam />}
        {(tool === 'anchor' || tool === 'path') && (
          <div className="stage-hint armed">
            Clique la balle pour poser {tool === 'anchor' ? 'une ancre' : 'un point de passage'}
            <button className="link" onClick={() => useStore.getState().setTool('select')}>
              annuler
            </button>
          </div>
        )}
        {view?.sequence && view.sequence.court.keyframes.length === 0 && showCourt && (
          <div className="stage-hint subtle">C pour poser les 4 coins du court</div>
        )}
        {glass && activeId && meta && (
          <div
            className="glass"
            style={{ left: glass.left, top: glass.top, width: GLASS, height: GLASS }}
          >
            <img
              src={api.loupeUrl(
                activeId,
                glass.frame,
                glass.anchor.x * meta.table.width,
                glass.anchor.y * meta.table.height,
                glass.half,
              )}
              alt=""
              draggable={false}
            />
            <div
              className="glass-cross-v"
              style={{
                left: ((glass.cursor.x * meta.table.width - glass.cx) / glass.size) * GLASS,
              }}
            />
            <div
              className="glass-cross-h"
              style={{
                top: ((glass.cursor.y * meta.table.height - glass.cy) / glass.size) * GLASS,
              }}
            />
            <span className="glass-zoom mono">×{Math.round(GLASS / glass.size)}</span>
            <span className="glass-hint">glisse pour ajuster · relâche pour valider</span>
          </div>
        )}
        {meta?.needsProxy && meta.proxy.state !== 'done' && (
          <div className="stage-proxy">
            {meta.proxy.state === 'error'
              ? 'Lecture continue indisponible — navigation frame par frame uniquement'
              : `Préparation de la lecture… ${Math.round((meta.proxy.progress ?? 0) * 100)} %`}
          </div>
        )}
      </div>
    </div>
  );
}
