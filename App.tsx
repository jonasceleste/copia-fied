import { useState, useRef, useEffect, useCallback } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://unpkg.com/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

import type { LatLng } from './utils';

// ── Types ───────────────────────────────────────────
interface Waypoint {
  id: string; name: string; x: number; y: number;
  color: string; description: string;
}
interface SavedRoute {
  id: string; name: string; points: { x: number; y: number }[];
  color: string; closed: boolean;
}
interface DrawLine {
  id: string; points: { x: number; y: number }[];
  color: string; closed: boolean;
}

type ToolMode = 'pan' | 'route' | 'draw' | 'waypoint' | 'pickStart' | 'calibrate1' | 'calibrate2';
type SheetType = 'pdfmaps' | 'addWaypoint' | 'waypointList' | 'routes' | 'draws' | 'calibrateInput' | null;

const COLORS = ['#34c759','#0a84ff','#ff9f0a','#ff453a','#bf5af2','#ff375f','#64d2ff','#ffd60a'];
const uid = () => Math.random().toString(36).slice(2, 10);

// ── pixel distance ──
function pxDist(a: {x:number;y:number}, b: {x:number;y:number}) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}
function totalPxDist(pts: {x:number;y:number}[]) {
  let d = 0;
  for (let i = 1; i < pts.length; i++) d += pxDist(pts[i-1], pts[i]);
  return d;
}
// Format distance: meters if calibrated, else pixels
function formatDist(px: number, mpp: number): string {
  if (mpp > 0) {
    const m = px * mpp;
    if (m >= 1000) return `${(m/1000).toFixed(2)} km`;
    if (m >= 100) return `${m.toFixed(0)} m`;
    if (m >= 1) return `${m.toFixed(1)} m`;
    return `${(m*100).toFixed(0)} cm`;
  }
  return `${px.toFixed(0)} px`;
}

// ── App ─────────────────────────────────────────────
export default function App() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const needRender = useRef(true);
  const dpr = useRef(window.devicePixelRatio || 1);
  const animRef = useRef(0);
  const fileRef = useRef<HTMLInputElement>(null);

  // ── View state (pan & zoom on the PDF image) ──
  const view = useRef({
    offX: 0, offY: 0, zoom: 1,
  });

  // ── PDF ──
  const pdfImg = useRef<HTMLImageElement | null>(null);
  const pdfW = useRef(0);
  const pdfH = useRef(0);

  // ── Data ──
  const waypoints = useRef<Waypoint[]>([]);
  const routes = useRef<SavedRoute[]>([]);
  const draws = useRef<DrawLine[]>([]);
  const curPoints = useRef<{x:number;y:number}[]>([]);
  const curDrawPoints = useRef<{x:number;y:number}[]>([]);

  // Gesture refs
  const dragging = useRef(false);
  const lastPtr = useRef({ x: 0, y: 0 });
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const pinchDist0 = useRef(0);
  const pinchZoom0 = useRef(1);
  const pinchCenter0 = useRef({ x: 0, y: 0 });
  const pinchOff0 = useRef({ x: 0, y: 0 });
  const moved = useRef(false);

  // ── State (UI) ──
  const [tool, setTool] = useState<ToolMode>('pan');
  const [sheet, setSheet] = useState<SheetType>(null);
  const [overlay, setOverlay] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [hasPDF, setHasPDF] = useState(false);
  const [pdfName, setPdfName] = useState('');
  const [wpForm, setWpForm] = useState({ name: '', desc: '', color: COLORS[0] });
  const [wpsList, setWpsList] = useState<Waypoint[]>([]);
  const [routesList, setRoutesList] = useState<SavedRoute[]>([]);
  const [drawsList, setDrawsList] = useState<DrawLine[]>([]);
  const [recDist, setRecDist] = useState(0);
  const [drawDist, setDrawDist] = useState(0);
  const [routeCount, setRouteCount] = useState(0);
  const [drawCount, setDrawCount] = useState(0);
  const cursorPos = useRef<{x:number;y:number}|null>(null);
  const [showPickStart, setShowPickStart] = useState(false);
  const pendingWP = useRef<{x:number;y:number}|null>(null);

  // GPS
  const [gpsOn, setGpsOn] = useState(false);
  const [gpsInfo, setGpsInfo] = useState({ speed: 0, alt: 0, acc: 0 });
  const gpsPos = useRef<LatLng | null>(null);
  const watchId = useRef<number | null>(null);

  // Calibration: meters per pixel in the PDF image (original scale, not zoomed)
  const metersPerPixel = useRef<number>(0);
  const [metersPerPxDisplay, setMetersPerPxDisplay] = useState(0);
  const calibP1 = useRef<{x:number;y:number}|null>(null);
  const calibP2 = useRef<{x:number;y:number}|null>(null);
  const [calibInput, setCalibInput] = useState('');

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg(null), 2500);
  }, []);

  // ── screen <-> image coords ──
  const screenToImg = useCallback((sx: number, sy: number) => {
    const v = view.current;
    return {
      x: (sx - v.offX) / v.zoom,
      y: (sy - v.offY) / v.zoom,
    };
  }, []);
  const imgToScreen = useCallback((ix: number, iy: number) => {
    const v = view.current;
    return {
      x: ix * v.zoom + v.offX,
      y: iy * v.zoom + v.offY,
    };
  }, []);

  // ── Render ──
  const render = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const d = dpr.current;
    const w = canvas.width / d;
    const h = canvas.height / d;
    const v = view.current;

    ctx.save();
    ctx.scale(d, d);

    // Background
    ctx.fillStyle = '#111a16';
    ctx.fillRect(0, 0, w, h);

    // Draw grid if no PDF
    if (!pdfImg.current) {
      ctx.strokeStyle = '#1e2e22';
      ctx.lineWidth = 0.5;
      const gs = 40;
      for (let x = 0; x < w; x += gs) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke(); }
      for (let y = 0; y < h; y += gs) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
      // "Import" text
      ctx.fillStyle = '#2a4030';
      ctx.font = '600 16px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Importe um mapa PDF para começar', w / 2, h / 2);
    }

    // PDF image
    if (pdfImg.current) {
      const dw = pdfW.current * v.zoom;
      const dh = pdfH.current * v.zoom;
      ctx.drawImage(pdfImg.current, v.offX, v.offY, dw, dh);
    }

    // Helper: draw polyline on image coords
    const drawPolyScreen = (pts: {x:number;y:number}[], color: string, lineW: number, dashed: boolean, closed: boolean) => {
      if (pts.length < 2 && !closed) { if (pts.length === 1) { const s = imgToScreen(pts[0].x, pts[0].y); ctx.beginPath(); ctx.arc(s.x, s.y, 4, 0, Math.PI*2); ctx.fillStyle = color; ctx.fill(); } return; }
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = lineW;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.setLineDash(dashed ? [6, 4] : []);
      for (let i = 0; i < pts.length; i++) {
        const s = imgToScreen(pts[i].x, pts[i].y);
        if (i === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
      }
      if (closed && pts.length > 2) ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);
      // Dots
      for (const pt of pts) {
        const s = imgToScreen(pt.x, pt.y);
        ctx.beginPath(); ctx.arc(s.x, s.y, 3, 0, Math.PI*2);
        ctx.fillStyle = color; ctx.fill();
      }
    };

    // Saved routes
    for (const r of routes.current) {
      drawPolyScreen(r.points, r.color || '#0a84ff', 3, false, r.closed);
      // Distance label
      if (r.points.length >= 2) {
        const mid = r.points[Math.floor(r.points.length / 2)];
        const ms = imgToScreen(mid.x, mid.y);
        const dist = totalPxDist(r.points);
        const label = formatDist(dist, metersPerPixel.current);
        ctx.font = '600 11px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(0,0,0,0.7)';
        ctx.fillText(label, ms.x + 1, ms.y - 12 + 1);
        ctx.fillStyle = r.color || '#0a84ff';
        ctx.fillText(label, ms.x, ms.y - 12);
      }
    }

    // Helper for roundRect fallback
    const roundRect = (x: number, y: number, w: number, h: number, r: number) => {
      if ((ctx as any).roundRect) {
        ctx.beginPath();
        (ctx as any).roundRect(x, y, w, h, r);
      } else {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.quadraticCurveTo(x + w, y, x + w, y + r);
        ctx.lineTo(x + w, y + h - r);
        ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
        ctx.lineTo(x + r, y + h);
        ctx.quadraticCurveTo(x, y + h, x, y + h - r);
        ctx.lineTo(x, y + r);
        ctx.quadraticCurveTo(x, y, x + r, y);
        ctx.closePath();
      }
    };

    // Saved draws — with per-segment distance labels
    for (const dr of draws.current) {
      drawPolyScreen(dr.points, dr.color || '#ff9f0a', 2, true, dr.closed);
      // Label each segment
      for (let i = 1; i < dr.points.length; i++) {
        const a = dr.points[i - 1];
        const b = dr.points[i];
        const sa = imgToScreen(a.x, a.y);
        const sb = imgToScreen(b.x, b.y);
        const segDist = pxDist(a, b);
        const segLabel = formatDist(segDist, metersPerPixel.current);
        const mx = (sa.x + sb.x) / 2;
        const my = (sa.y + sb.y) / 2;
        ctx.font = '700 11px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        // Background pill
        const tw = ctx.measureText(segLabel).width + 10;
        ctx.fillStyle = 'rgba(0,0,0,0.85)';
        roundRect(mx - tw / 2, my - 18, tw, 18, 6);
        ctx.fill();
        ctx.fillStyle = '#ff9f0a';
        ctx.fillText(segLabel, mx, my - 5);
      }
      // Total distance label
      if (dr.points.length >= 2) {
        const last = dr.points[dr.points.length - 1];
        const ls = imgToScreen(last.x, last.y);
        const totalLabel = `Σ ${formatDist(totalPxDist(dr.points), metersPerPixel.current)}`;
        ctx.font = '600 11px -apple-system, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(0,0,0,0.8)';
        ctx.fillText(totalLabel, ls.x + 11, ls.y + 1);
        ctx.fillStyle = '#e8f0ea';
        ctx.fillText(totalLabel, ls.x + 10, ls.y);
      }
    }

    // Current route being recorded
    if (curPoints.current.length > 0) {
      drawPolyScreen(curPoints.current, '#34c759', 3, false, false);
    }

    // Current draw
    if (curDrawPoints.current.length > 0) {
      drawPolyScreen(curDrawPoints.current, '#ff9f0a', 2, true, false);
      // Preview line to cursor
      const cp = cursorPos.current;
      if (cp && (tool === 'draw')) {
        const last = curDrawPoints.current[curDrawPoints.current.length - 1];
        const s1 = imgToScreen(last.x, last.y);
        const s2 = imgToScreen(cp.x, cp.y);
        ctx.beginPath();
        ctx.strokeStyle = '#ff9f0a';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 4]);
        ctx.moveTo(s1.x, s1.y);
        ctx.lineTo(s2.x, s2.y);
        ctx.stroke();
        ctx.setLineDash([]);
        // Helper for roundRect
        const rr = (x: number, y: number, w: number, h: number, r: number) => {
          if ((ctx as any).roundRect) {
            ctx.beginPath();
            (ctx as any).roundRect(x, y, w, h, r);
          } else {
            ctx.beginPath();
            ctx.moveTo(x + r, y);
            ctx.lineTo(x + w - r, y);
            ctx.quadraticCurveTo(x + w, y, x + w, y + r);
            ctx.lineTo(x + w, y + h - r);
            ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
            ctx.lineTo(x + r, y + h);
            ctx.quadraticCurveTo(x, y + h, x, y + h - r);
            ctx.lineTo(x, y + r);
            ctx.quadraticCurveTo(x, y, x + r, y);
            ctx.closePath();
          }
        };
        // Distance label for current segment
        const segDist = pxDist(last, cp);
        const segLabel = formatDist(segDist, metersPerPixel.current);
        const mx = (s1.x + s2.x) / 2;
        const my = (s1.y + s2.y) / 2;
        ctx.font = '700 12px -apple-system, sans-serif';
        ctx.textAlign = 'center';
        const tw = ctx.measureText(segLabel).width + 12;
        ctx.fillStyle = 'rgba(0,0,0,0.9)';
        rr(mx - tw / 2, my - 22, tw, 18, 6);
        ctx.fill();
        ctx.fillStyle = '#ff9f0a';
        ctx.fillText(segLabel, mx, my - 9);
        // Total distance
        const totalDist = totalPxDist(curDrawPoints.current) + segDist;
        const totalLabel = `Σ ${formatDist(totalDist, metersPerPixel.current)}`;
        ctx.font = '600 11px -apple-system, sans-serif';
        const twt = ctx.measureText(totalLabel).width + 10;
        ctx.fillStyle = 'rgba(0,0,0,0.85)';
        rr(mx - twt / 2, my + 4, twt, 16, 6);
        ctx.fill();
        ctx.fillStyle = '#e8f0ea';
        ctx.fillText(totalLabel, mx, my + 15);
      }
    }

    // Calibration points
    const cp1 = calibP1.current;
    const cp2 = calibP2.current;
    if (cp1) {
      const s1 = imgToScreen(cp1.x, cp1.y);
      ctx.beginPath(); ctx.arc(s1.x, s1.y, 8, 0, Math.PI*2);
      ctx.strokeStyle = '#bf5af2'; ctx.lineWidth = 3; ctx.stroke();
      ctx.beginPath(); ctx.arc(s1.x, s1.y, 3, 0, Math.PI*2);
      ctx.fillStyle = '#bf5af2'; ctx.fill();
    }
    if (cp2) {
      const s2 = imgToScreen(cp2.x, cp2.y);
      ctx.beginPath(); ctx.arc(s2.x, s2.y, 8, 0, Math.PI*2);
      ctx.strokeStyle = '#bf5af2'; ctx.lineWidth = 3; ctx.stroke();
      ctx.beginPath(); ctx.arc(s2.x, s2.y, 3, 0, Math.PI*2);
      ctx.fillStyle = '#bf5af2'; ctx.fill();
      // Line between
      if (cp1) {
        const s1 = imgToScreen(cp1.x, cp1.y);
        ctx.beginPath();
        ctx.strokeStyle = '#bf5af2';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.moveTo(s1.x, s1.y); ctx.lineTo(s2.x, s2.y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // Waypoints
    for (const wp of waypoints.current) {
      const s = imgToScreen(wp.x, wp.y);
      if (s.x < -30 || s.x > w + 30 || s.y < -30 || s.y > h + 30) continue;
      // pin
      ctx.beginPath();
      ctx.moveTo(s.x, s.y - 16);
      ctx.bezierCurveTo(s.x - 9, s.y - 16, s.x - 11, s.y - 5, s.x - 11, s.y);
      ctx.bezierCurveTo(s.x - 11, s.y + 7, s.x, s.y + 14, s.x, s.y + 14);
      ctx.bezierCurveTo(s.x, s.y + 14, s.x + 11, s.y + 7, s.x + 11, s.y);
      ctx.bezierCurveTo(s.x + 11, s.y - 5, s.x + 9, s.y - 16, s.x, s.y - 16);
      ctx.closePath();
      ctx.fillStyle = wp.color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(s.x, s.y - 4, 3.5, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.9)';
      ctx.fill();
      // label
      ctx.font = '600 11px -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(0,0,0,0.6)';
      ctx.fillText(wp.name, s.x + 1, s.y - 24 + 1);
      ctx.fillStyle = '#e8f0ea';
      ctx.fillText(wp.name, s.x, s.y - 24);
    }

    // GPS dot (if on PDF, approximate)
    if (gpsPos.current && hasPDF) {
      // We don't have geo-ref, just show at center as indicator
    }

    ctx.restore();
  }, [imgToScreen, hasPDF]);

  // ── Canvas Setup ──
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const resize = () => {
      const d = window.devicePixelRatio || 1;
      dpr.current = d;
      canvas.width = window.innerWidth * d;
      canvas.height = window.innerHeight * d;
      canvas.style.width = window.innerWidth + 'px';
      canvas.style.height = window.innerHeight + 'px';
      needRender.current = true;
    };
    resize();
    window.addEventListener('resize', resize);
    // Load saved
    try {
      const saved = localStorage.getItem('fieldmaps2');
      if (saved) {
        const d = JSON.parse(saved);
        if (d.waypoints) { waypoints.current = d.waypoints; setWpsList([...d.waypoints]); }
        if (d.routes) { routes.current = d.routes; setRoutesList([...d.routes]); }
        if (d.draws) { draws.current = d.draws; setDrawsList([...d.draws]); }
        if (typeof d.metersPerPixel === 'number') {
          metersPerPixel.current = d.metersPerPixel;
          setMetersPerPxDisplay(d.metersPerPixel);
        }
      }
    } catch { /* */ }
    return () => window.removeEventListener('resize', resize);
  }, []);

  // Render loop
  useEffect(() => {
    const loop = () => { if (needRender.current) { render(); needRender.current = false; } animRef.current = requestAnimationFrame(loop); };
    animRef.current = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(animRef.current);
  }, [render]);

  // Save
  const saveData = useCallback(() => {
    try {
      localStorage.setItem('fieldmaps2', JSON.stringify({
        waypoints: waypoints.current,
        routes: routes.current,
        draws: draws.current,
        metersPerPixel: metersPerPixel.current,
      }));
    } catch { /* */ }
  }, []);

  // GPS
  useEffect(() => {
    if (!gpsOn) {
      if (watchId.current !== null) { navigator.geolocation.clearWatch(watchId.current); watchId.current = null; }
      return;
    }
    if (!navigator.geolocation) { showToast('GPS não disponível'); setGpsOn(false); return; }
    watchId.current = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude, longitude, speed, altitude, accuracy } = pos.coords;
        gpsPos.current = { lat: latitude, lng: longitude };
        setGpsInfo({ speed: speed ? Math.round(speed * 3.6) : 0, alt: altitude ? Math.round(altitude) : 0, acc: accuracy ? Math.round(accuracy) : 0 });
        needRender.current = true;
      },
      () => showToast('Erro GPS'),
      { enableHighAccuracy: true, maximumAge: 1000 }
    );
    return () => { if (watchId.current !== null) { navigator.geolocation.clearWatch(watchId.current); watchId.current = null; } };
  }, [gpsOn, showToast]);

  // ── Gestures ──
  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    moved.current = false;
    if (ptrs.current.size === 1) {
      dragging.current = true;
      lastPtr.current = { x: e.clientX, y: e.clientY };
    } else if (ptrs.current.size === 2) {
      dragging.current = false;
      const pts = Array.from(ptrs.current.values());
      pinchDist0.current = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchZoom0.current = view.current.zoom;
      pinchCenter0.current = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      pinchOff0.current = { x: view.current.offX, y: view.current.offY };
    }
  }, []);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    // Track cursor position for draw preview
    if (tool === 'draw') {
      cursorPos.current = screenToImg(e.clientX, e.clientY);
      needRender.current = true;
    }
    if (ptrs.current.size === 2) {
      moved.current = true;
      const pts = Array.from(ptrs.current.values());
      const nd = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const scale = nd / pinchDist0.current;
      const newZoom = Math.max(0.1, Math.min(20, pinchZoom0.current * scale));
      const cx = (pts[0].x + pts[1].x) / 2;
      const cy = (pts[0].y + pts[1].y) / 2;
      // zoom toward pinch center
      const imgCx = (pinchCenter0.current.x - pinchOff0.current.x) / pinchZoom0.current;
      const imgCy = (pinchCenter0.current.y - pinchOff0.current.y) / pinchZoom0.current;
      view.current.zoom = newZoom;
      view.current.offX = cx - imgCx * newZoom;
      view.current.offY = cy - imgCy * newZoom;
      needRender.current = true;
    } else if (dragging.current && ptrs.current.size === 1) {
      const dx = e.clientX - lastPtr.current.x;
      const dy = e.clientY - lastPtr.current.y;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) moved.current = true;
      // Pan is always available regardless of active tool
      view.current.offX += dx;
      view.current.offY += dy;
      needRender.current = true;
      lastPtr.current = { x: e.clientX, y: e.clientY };
    }
  }, [tool]);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    ptrs.current.delete(e.pointerId);
    if (ptrs.current.size === 0) {
      dragging.current = false;
      // Tap (not a drag)
      if (!moved.current) {
        const imgP = screenToImg(e.clientX, e.clientY);
        if (tool === 'route') {
          curPoints.current.push(imgP);
          const dist = totalPxDist(curPoints.current);
          setRecDist(dist);
          setRouteCount(curPoints.current.length);
          needRender.current = true;
        } else if (tool === 'draw') {
          curDrawPoints.current.push(imgP);
          const dist = totalPxDist(curDrawPoints.current);
          setDrawDist(dist);
          setDrawCount(curDrawPoints.current.length);
          cursorPos.current = null; // reset cursor preview after tap
          needRender.current = true;
        } else if (tool === 'waypoint') {
          pendingWP.current = imgP;
          setWpForm(prev => ({ ...prev, name: `Ponto ${waypoints.current.length + 1}` }));
          setTool('pan');
          setSheet('addWaypoint');
          setOverlay(true);
        } else if (tool === 'pickStart') {
          // User tapped to pick route start point
          curPoints.current = [imgP];
          setRecDist(0);
          setRouteCount(1);
          setTool('route');
          setShowPickStart(false);
          showToast('Ponto inicial marcado! Toque para adicionar pontos.');
          needRender.current = true;
        } else if (tool === 'calibrate1') {
          calibP1.current = imgP;
          setTool('calibrate2');
          showToast('Toque no 2º ponto de referência');
          needRender.current = true;
        } else if (tool === 'calibrate2' && calibP1.current) {
          calibP2.current = imgP;
          const px = pxDist(calibP1.current, imgP);
          showToast(`Distância no mapa: ${px.toFixed(1)} px — informe a real`);
          setCalibInput('');
          setSheet('calibrateInput');
          setOverlay(true);
          needRender.current = true;
        }
      }
    }
  }, [tool, screenToImg, showToast]);

  const handleWheel = useCallback((e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY > 0 ? 0.9 : 1.1;
    const v = view.current;
    const imgX = (e.clientX - v.offX) / v.zoom;
    const imgY = (e.clientY - v.offY) / v.zoom;
    v.zoom = Math.max(0.1, Math.min(20, v.zoom * factor));
    v.offX = e.clientX - imgX * v.zoom;
    v.offY = e.clientY - imgY * v.zoom;
    needRender.current = true;
  }, []);

  // ── PDF Import ──
  const handlePDFFile = useCallback(async (file: File) => {
    try {
      const ab = await file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({ data: ab }).promise;
      const page = await pdf.getPage(1);
      const scale = 2;
      const vp = page.getViewport({ scale });
      const offC = document.createElement('canvas');
      offC.width = vp.width; offC.height = vp.height;
      const ctx2 = offC.getContext('2d');
      if (!ctx2) return;
      await page.render({ canvasContext: ctx2, viewport: vp }).promise;
      const dataURL = offC.toDataURL('image/png');
      const img = new Image();
      img.onload = () => {
        pdfImg.current = img;
        pdfW.current = vp.width;
        pdfH.current = vp.height;
        setHasPDF(true);
        setPdfName(file.name.replace('.pdf', ''));
        // Fit to screen
        const canvas = canvasRef.current;
        if (canvas) {
          const sw = canvas.width / dpr.current;
          const sh = canvas.height / dpr.current;
          const fitZ = Math.min(sw / vp.width, sh / vp.height) * 0.95;
          view.current.zoom = fitZ;
          view.current.offX = (sw - vp.width * fitZ) / 2;
          view.current.offY = (sh - vp.height * fitZ) / 2;
        }
        needRender.current = true;
        showToast('Mapa importado!');
      };
      img.src = dataURL;
    } catch (err) {
      console.error(err);
      showToast('Erro ao processar PDF');
    }
  }, [showToast]);

  const handleFileInput = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f && f.type === 'application/pdf') handlePDFFile(f);
    if (e.target) e.target.value = '';
  }, [handlePDFFile]);

  // ── Actions ──
  const finishRoute = useCallback(() => {
    if (curPoints.current.length >= 2) {
      const r: SavedRoute = {
        id: uid(), name: `Rota ${routes.current.length + 1}`,
        points: [...curPoints.current], color: '#0a84ff', closed: false,
      };
      routes.current.push(r);
      setRoutesList([...routes.current]);
      saveData();
      showToast(`Rota salva: ${formatDist(totalPxDist(curPoints.current), metersPerPixel.current)}`);
    } else {
      showToast('Adicione pelo menos 2 pontos');
    }
    curPoints.current = [];
    setRecDist(0); setRouteCount(0);
    setTool('pan');
    needRender.current = true;
  }, [showToast, saveData]);

  const finishDraw = useCallback(() => {
    if (curDrawPoints.current.length >= 2) {
      const dr: DrawLine = {
        id: uid(), points: [...curDrawPoints.current], color: '#ff9f0a', closed: false,
      };
      draws.current.push(dr);
      setDrawsList([...draws.current]);
      saveData();
      showToast(`Medição salva: ${formatDist(totalPxDist(curDrawPoints.current), metersPerPixel.current)}`);
    } else {
      showToast('Adicione pelo menos 2 pontos');
    }
    curDrawPoints.current = [];
    cursorPos.current = null;
    setDrawDist(0); setDrawCount(0);
    setTool('pan');
    needRender.current = true;
  }, [showToast, saveData]);

  const undoRoutePoint = useCallback(() => {
    if (curPoints.current.length > 0) {
      curPoints.current.pop();
      setRecDist(totalPxDist(curPoints.current));
      setRouteCount(curPoints.current.length);
      needRender.current = true;
    }
  }, []);

  const undoDrawPoint = useCallback(() => {
    if (curDrawPoints.current.length > 0) {
      curDrawPoints.current.pop();
      setDrawDist(totalPxDist(curDrawPoints.current));
      setDrawCount(curDrawPoints.current.length);
      needRender.current = true;
    }
  }, []);

  const cancelTool = useCallback(() => {
    curPoints.current = [];
    curDrawPoints.current = [];
    cursorPos.current = null;
    setRecDist(0); setRouteCount(0);
    setDrawDist(0); setDrawCount(0);
    setTool('pan');
    setShowPickStart(false);
    needRender.current = true;
  }, []);

  const saveWaypoint = useCallback(() => {
    if (!pendingWP.current) return;
    const wp: Waypoint = {
      id: uid(),
      name: wpForm.name || `Ponto ${waypoints.current.length + 1}`,
      x: pendingWP.current.x, y: pendingWP.current.y,
      color: wpForm.color, description: wpForm.desc,
    };
    waypoints.current.push(wp);
    setWpsList([...waypoints.current]);
    saveData();
    setSheet(null); setOverlay(false);
    showToast(`Waypoint "${wp.name}" adicionado`);
    needRender.current = true;
  }, [wpForm, showToast, saveData]);

  const deleteWaypoint = useCallback((id: string) => {
    waypoints.current = waypoints.current.filter(w => w.id !== id);
    setWpsList([...waypoints.current]);
    saveData();
    needRender.current = true;
    showToast('Waypoint removido');
  }, [showToast, saveData]);

  const deleteRoute = useCallback((id: string) => {
    routes.current = routes.current.filter(r => r.id !== id);
    setRoutesList([...routes.current]);
    saveData();
    needRender.current = true;
    showToast('Rota removida');
  }, [showToast, saveData]);

  const deleteDraw = useCallback((id: string) => {
    draws.current = draws.current.filter(d => d.id !== id);
    setDrawsList([...draws.current]);
    saveData();
    needRender.current = true;
    showToast('Medição removida');
  }, [showToast, saveData]);

  const fitPDF = useCallback(() => {
    if (!pdfImg.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const sw = canvas.width / dpr.current;
    const sh = canvas.height / dpr.current;
    const fitZ = Math.min(sw / pdfW.current, sh / pdfH.current) * 0.95;
    view.current.zoom = fitZ;
    view.current.offX = (sw - pdfW.current * fitZ) / 2;
    view.current.offY = (sh - pdfH.current * fitZ) / 2;
    needRender.current = true;
  }, []);

  const removePDF = useCallback(() => {
    pdfImg.current = null;
    pdfW.current = 0; pdfH.current = 0;
    setHasPDF(false); setPdfName('');
    needRender.current = true;
  }, []);

  const openSheet = useCallback((s: SheetType) => { setSheet(s); setOverlay(true); }, []);
  const closeSheet = useCallback(() => { setSheet(null); setOverlay(false); }, []);

  const startPickStart = useCallback(() => {
    curPoints.current = [];
    setRecDist(0); setRouteCount(0);
    setTool('pickStart');
    setShowPickStart(true);
    showToast('Toque no mapa para marcar o ponto inicial');
  }, [showToast]);

  // ── Calibration ──
  const startCalibrate = useCallback(() => {
    calibP1.current = null;
    calibP2.current = null;
    setTool('calibrate1');
    closeSheet();
    showToast('Toque no 1º ponto de referência');
  }, [closeSheet]);

  const confirmCalibrate = useCallback(() => {
    const m = parseFloat(calibInput.replace(',', '.'));
    if (isNaN(m) || m <= 0 || !calibP1.current || !calibP2.current) {
      showToast('Informe uma distância válida em metros');
      return;
    }
    const px = pxDist(calibP1.current, calibP2.current);
    const mpp = m / px;
    metersPerPixel.current = mpp;
    setMetersPerPxDisplay(mpp);
    saveData();
    setTool('pan');
    closeSheet();
    setCalibInput('');
    showToast(`Escala salva: 1 px = ${mpp < 1 ? (mpp*100).toFixed(2) + ' cm' : mpp.toFixed(3) + ' m'}`);
    needRender.current = true;
  }, [calibInput, saveData, closeSheet, showToast]);

  const clearCalibrate = useCallback(() => {
    metersPerPixel.current = 0;
    setMetersPerPxDisplay(0);
    saveData();
    needRender.current = true;
    showToast('Calibração removida');
  }, [saveData, showToast]);

  // ── Drop zone ──
  const handleDragOver = useCallback((e: React.DragEvent) => { e.preventDefault(); }, []);
  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f && f.type === 'application/pdf') handlePDFFile(f);
  }, [handlePDFFile]);

  const toolColor = tool === 'route' ? '#34c759' : tool === 'draw' ? '#ff9f0a' : tool === 'waypoint' ? '#bf5af2' : tool === 'pickStart' ? '#0a84ff' : (tool === 'calibrate1' || tool === 'calibrate2') ? '#bf5af2' : '#34c759';

  // ── JSX ──
  return (
    <div className="app" onDragOver={handleDragOver} onDrop={handleDrop}>
      <canvas ref={canvasRef} className="map-canvas"
        onPointerDown={handlePointerDown} onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp} onWheel={handleWheel} />

      {/* Crosshair for tools */}
      {(tool === 'waypoint' || tool === 'route' || tool === 'draw' || tool === 'pickStart' || tool === 'calibrate1' || tool === 'calibrate2') && (
        <div className="xhair on">
          <svg width="32" height="32" viewBox="0 0 32 32" fill="none">
            <circle cx="16" cy="16" r="6" stroke={toolColor} strokeWidth="2" fill={toolColor + '22'}/>
            <line x1="16" y1="2" x2="16" y2="10" stroke={toolColor} strokeWidth="1.5" strokeLinecap="round"/>
            <line x1="16" y1="22" x2="16" y2="30" stroke={toolColor} strokeWidth="1.5" strokeLinecap="round"/>
            <line x1="2" y1="16" x2="10" y2="16" stroke={toolColor} strokeWidth="1.5" strokeLinecap="round"/>
            <line x1="22" y1="16" x2="30" y2="16" stroke={toolColor} strokeWidth="1.5" strokeLinecap="round"/>
          </svg>
        </div>
      )}

      {/* Top bar */}
      <div className="topbar">
        {hasPDF ? (
          <div className="search-box" style={{ cursor: 'pointer' }} onClick={() => openSheet('pdfmaps')}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--warn)" strokeWidth="2" strokeLinecap="round">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
            </svg>
            <span style={{ flex: 1, fontSize: 14, fontWeight: 500, color: 'var(--text)' }}>{pdfName}</span>
          </div>
        ) : (
          <div className="search-box" style={{ cursor: 'pointer' }} onClick={() => fileRef.current?.click()}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
            </svg>
            <span style={{ flex: 1, fontSize: 14, color: 'var(--muted)' }}>Importar mapa PDF…</span>
          </div>
        )}
        <input ref={fileRef} type="file" accept=".pdf,application/pdf" style={{ display: 'none' }} onChange={handleFileInput} />
      </div>

      {/* Right controls */}
      <div className="rc">
        {hasPDF && (
          <div className="ibtn" onClick={fitPDF} title="Ajustar">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
            </svg>
          </div>
        )}
        <div className={`ibtn${gpsOn ? ' on' : ''}`} onClick={() => setGpsOn(p => !p)}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/><circle cx="12" cy="12" r="7" opacity=".4"/>
          </svg>
        </div>
      </div>

      {/* Tool bar (active route) */}
      {tool === 'route' && (
        <div className="routebar on">
          <div className="rpill">{routeCount} pontos · {formatDist(recDist, metersPerPixel.current)}</div>
          <div className="rfinish" onClick={undoRoutePoint} style={{ background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)' }}>Desfazer</div>
          <div className="rfinish" onClick={finishRoute}>Salvar</div>
          <div className="rfinish" onClick={cancelTool} style={{ background: 'rgba(255,69,58,.15)', color: 'var(--danger)', border: '1px solid rgba(255,69,58,.3)' }}>✕</div>
        </div>
      )}

      {/* Tool bar (active draw) */}
      {tool === 'draw' && (
        <div className="routebar on">
          <div className="rpill" style={{ borderColor: '#ff9f0a', color: '#ff9f0a' }}>{drawCount} pontos · {formatDist(drawDist, metersPerPixel.current)}</div>
          <div className="rfinish" onClick={undoDrawPoint} style={{ background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)' }}>Desfazer</div>
          <div className="rfinish" onClick={finishDraw} style={{ background: '#ff9f0a' }}>Salvar</div>
          <div className="rfinish" onClick={cancelTool} style={{ background: 'rgba(255,69,58,.15)', color: 'var(--danger)', border: '1px solid rgba(255,69,58,.3)' }}>✕</div>
        </div>
      )}

      {/* Pick start bar */}
      {showPickStart && tool === 'pickStart' && (
        <div className="routebar on">
          <div className="rpill" style={{ borderColor: '#0a84ff', color: '#0a84ff' }}>Toque no mapa para o ponto inicial</div>
          <div className="rfinish" onClick={cancelTool} style={{ background: 'rgba(255,69,58,.15)', color: 'var(--danger)', border: '1px solid rgba(255,69,58,.3)' }}>Cancelar</div>
        </div>
      )}

      {/* Calibrate bar */}
      {(tool === 'calibrate1' || tool === 'calibrate2') && (
        <div className="routebar on">
          <div className="rpill" style={{ borderColor: '#bf5af2', color: '#bf5af2' }}>
            {tool === 'calibrate1' ? 'Toque no 1º ponto' : 'Toque no 2º ponto'}
          </div>
          <div className="rfinish" onClick={() => { calibP1.current = null; calibP2.current = null; setTool('pan'); needRender.current = true; }}
            style={{ background: 'rgba(255,69,58,.15)', color: 'var(--danger)', border: '1px solid rgba(255,69,58,.3)' }}>Cancelar</div>
        </div>
      )}

      {/* GPS Stats */}
      {gpsOn && (
        <div className="statsbar on">
          <div className="si"><div className="sv">{gpsInfo.speed}</div><div className="sl">km/h</div></div>
          <div className="si"><div className="sv">{gpsInfo.alt || '—'}</div><div className="sl">m alt</div></div>
          <div className="si"><div className="sv">{gpsInfo.acc || '—'}</div><div className="sl">m prec</div></div>
        </div>
      )}

      {/* Overlay */}
      <div className={`overlay${overlay ? ' on' : ''}`} onClick={closeSheet} />

      {/* Toast */}
      <div className={`toast${toastMsg ? ' on' : ''}`}>{toastMsg || ''}</div>

      {/* Bottom Bar */}
      <div className="bottombar">
        <div className={`tab${tool === 'pickStart' || tool === 'route' ? ' on' : ''}`} onClick={() => {
          if (tool === 'route') return;
          if (routesList.length > 0 && tool === 'pan') { openSheet('routes'); return; }
          startPickStart();
        }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
          </svg>
          <span className="tablabel">Rota</span>
        </div>
        <div className={`tab${tool === 'draw' ? ' on' : ''}`} onClick={() => {
          if (tool === 'draw') return;
          if (drawsList.length > 0 && tool === 'pan') { openSheet('draws'); return; }
          setTool('draw');
          showToast('Toque nos pontos para medir');
        }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M2 12h4l2-9 4 18 4-18 2 9h4"/>
          </svg>
          <span className="tablabel">Medir</span>
        </div>
        <div className={`tab${tool === 'waypoint' ? ' on' : ''}`} onClick={() => {
          if (tool === 'pan') { if (wpsList.length > 0) { openSheet('waypointList'); } else { setTool('waypoint'); showToast('Toque no mapa para marcar'); } }
          else setTool('waypoint');
        }}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 1 1 18 0z"/><circle cx="12" cy="10" r="3"/>
          </svg>
          <span className="tablabel">Pontos</span>
        </div>
        <div className="tab" onClick={() => openSheet('pdfmaps')}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
          </svg>
          <span className="tablabel">PDF</span>
        </div>
      </div>

      {/* ── SHEETS ── */}

      {/* PDF sheet */}
      <div className={`sheet${sheet === 'pdfmaps' ? ' open' : ''}`}>
        <div className="shandle" />
        <div className="sheader">
          <div className="stitle">Mapa PDF</div>
          <div className="sclose" onClick={closeSheet}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </div>
        </div>
        <div className="form">
          <button className="btnprimary" onClick={() => { closeSheet(); fileRef.current?.click(); }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
            </svg>
            {hasPDF ? 'Trocar PDF' : 'Importar PDF'}
          </button>
          {hasPDF && (
            <>
              <div style={{ fontSize: 13, color: 'var(--muted)', textAlign: 'center' }}>
                📄 {pdfName} — {pdfW.current}×{pdfH.current}px
              </div>
              {metersPerPxDisplay > 0 ? (
                <div style={{ fontSize: 12, color: 'var(--accent)', textAlign: 'center', padding: '6px', background: 'var(--accent-soft)', borderRadius: '8px', border: '1px solid var(--accent)' }}>
                  ✅ Escala calibrada: 1 px = {metersPerPxDisplay < 1 ? (metersPerPxDisplay*100).toFixed(2) + ' cm' : metersPerPxDisplay.toFixed(3) + ' m'}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: 'var(--warn)', textAlign: 'center', padding: '6px', background: 'rgba(255,159,10,.1)', borderRadius: '8px', border: '1px solid var(--warn)' }}>
                  ⚠️ Escala não calibrada — medições em pixels
                </div>
              )}
              <button className="btnprimary" onClick={startCalibrate}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                  <path d="M2 12h4l2-9 4 18 4-18 2 9h4"/>
                </svg>
                {metersPerPxDisplay > 0 ? 'Recalibrar escala' : 'Calibrar escala'}
              </button>
              <button className="btnsecondary" onClick={() => { fitPDF(); closeSheet(); }}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>
                </svg>
                Ajustar na tela
              </button>
              {metersPerPxDisplay > 0 && (
                <button className="btnsecondary btndanger" onClick={clearCalibrate}>
                  Remover calibração
                </button>
              )}
              <button className="btnsecondary btndanger" onClick={() => { removePDF(); closeSheet(); }}>
                Remover mapa
              </button>
            </>
          )}
        </div>
      </div>

      {/* Waypoint form */}
      <div className={`sheet${sheet === 'addWaypoint' ? ' open' : ''}`}>
        <div className="shandle" />
        <div className="sheader">
          <div className="stitle">Novo Waypoint</div>
          <div className="sclose" onClick={closeSheet}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></div>
        </div>
        <div className="form">
          <div>
            <label className="flabel">Nome</label>
            <input className="finput" value={wpForm.name} onChange={e => setWpForm(p => ({ ...p, name: e.target.value }))} placeholder="Nome do ponto" />
          </div>
          <div>
            <label className="flabel">Descrição</label>
            <textarea className="ftextarea" value={wpForm.desc} onChange={e => setWpForm(p => ({ ...p, desc: e.target.value }))} placeholder="Notas opcionais…" />
          </div>
          <div>
            <label className="flabel">Cor</label>
            <div className="cpicker">
              {COLORS.map(c => (
                <div key={c} className={`cdot${wpForm.color === c ? ' sel' : ''}`} style={{ background: c }} onClick={() => setWpForm(p => ({ ...p, color: c }))} />
              ))}
            </div>
          </div>
          <button className="btnprimary" onClick={saveWaypoint}>Salvar Waypoint</button>
        </div>
      </div>

      {/* Waypoints list */}
      <div className={`sheet${sheet === 'waypointList' ? ' open' : ''}`}>
        <div className="shandle" />
        <div className="sheader">
          <div className="stitle">Waypoints ({wpsList.length})</div>
          <div className="sclose" onClick={closeSheet}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></div>
        </div>
        <div style={{ padding: '8px 20px' }}>
          <button className="btnprimary" onClick={() => { closeSheet(); setTool('waypoint'); showToast('Toque no mapa para marcar'); }}>
            + Adicionar Waypoint
          </button>
        </div>
        {wpsList.length === 0 ? (
          <div className="empty"><p>Nenhum waypoint.</p></div>
        ) : wpsList.map(wp => (
          <div key={wp.id} className="witem" onClick={() => {
            const s = imgToScreen(wp.x, wp.y);
            const canvas = canvasRef.current;
            if (canvas) {
              const sw = canvas.width / dpr.current;
              const sh = canvas.height / dpr.current;
              view.current.offX += sw / 2 - s.x;
              view.current.offY += sh / 2 - s.y;
            }
            closeSheet(); needRender.current = true;
          }}>
            <div className="wdot" style={{ background: wp.color }} />
            <div className="winfo">
              <div className="wname">{wp.name}</div>
              <div className="wcoords">x:{wp.x.toFixed(0)} y:{wp.y.toFixed(0)}</div>
            </div>
            <div className="wdel" onClick={e => { e.stopPropagation(); deleteWaypoint(wp.id); }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </div>
          </div>
        ))}
      </div>

      {/* Routes list */}
      <div className={`sheet${sheet === 'routes' ? ' open' : ''}`}>
        <div className="shandle" />
        <div className="sheader">
          <div className="stitle">Rotas ({routesList.length})</div>
          <div className="sclose" onClick={closeSheet}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></div>
        </div>
        <div style={{ padding: '8px 20px', display: 'flex', gap: 8 }}>
          <button className="btnprimary" style={{ flex: 1 }} onClick={() => { closeSheet(); startPickStart(); }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/>
            </svg>
            Nova Rota
          </button>
        </div>
        {routesList.length === 0 ? (
          <div className="empty"><p>Nenhuma rota.</p></div>
        ) : routesList.map(r => (
          <div key={r.id} className="witem">
            <div className="wdot" style={{ background: r.color }} />
            <div className="winfo">
              <div className="wname">{r.name}</div>
              <div className="wcoords">{r.points.length} pontos · {formatDist(totalPxDist(r.points), metersPerPxDisplay)}</div>
            </div>
            <div className="wdel" onClick={() => deleteRoute(r.id)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </div>
          </div>
        ))}
      </div>

      {/* Calibrate Input Sheet */}
      <div className={`sheet${sheet === 'calibrateInput' ? ' open' : ''}`}>
        <div className="shandle" />
        <div className="sheader">
          <div className="stitle">Calibrar escala</div>
          <div className="sclose" onClick={() => { closeSheet(); calibP1.current = null; calibP2.current = null; setTool('pan'); needRender.current = true; }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </div>
        </div>
        <div className="form">
          <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>
            Você marcou dois pontos no mapa.<br/>
            Informe a distância <strong>real</strong> em metros entre eles (ex: uma régua de 100 m, um quarteirão, uma estrada com distância conhecida).
          </div>
          <div>
            <label className="flabel">Distância real (metros)</label>
            <input
              className="finput"
              type="number"
              step="0.1"
              inputMode="decimal"
              placeholder="Ex: 100"
              value={calibInput}
              onChange={e => setCalibInput(e.target.value)}
              autoFocus
            />
          </div>
          <button className="btnprimary" onClick={confirmCalibrate}>
            Confirmar escala
          </button>
          <button className="btnsecondary" onClick={() => { closeSheet(); calibP1.current = null; calibP2.current = null; setTool('pan'); needRender.current = true; }}>
            Cancelar
          </button>
        </div>
      </div>

      {/* Draws (measurements) list */}
      <div className={`sheet${sheet === 'draws' ? ' open' : ''}`}>
        <div className="shandle" />
        <div className="sheader">
          <div className="stitle">Medições ({drawsList.length})</div>
          <div className="sclose" onClick={closeSheet}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></div>
        </div>
        <div style={{ padding: '8px 20px', display: 'flex', gap: 8 }}>
          <button className="btnprimary" style={{ flex: 1, background: '#ff9f0a' }} onClick={() => { closeSheet(); setTool('draw'); showToast('Toque nos pontos para medir'); }}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <path d="M2 12h4l2-9 4 18 4-18 2 9h4"/>
            </svg>
            Nova Medição
          </button>
        </div>
        {drawsList.length === 0 ? (
          <div className="empty"><p>Nenhuma medição.</p></div>
        ) : drawsList.map(dr => (
          <div key={dr.id} className="witem">
            <div className="wdot" style={{ background: dr.color }} />
            <div className="winfo">
              <div className="wname">Medição</div>
              <div className="wcoords">{dr.points.length} pontos · {formatDist(totalPxDist(dr.points), metersPerPxDisplay)}</div>
            </div>
            <div className="wdel" onClick={() => deleteDraw(dr.id)}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
