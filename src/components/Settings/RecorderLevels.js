import React, { useEffect, useRef, useState } from 'react';
import buttons from '../ui/Button.module.css';

const percent = db => Math.max(0, Math.min(100, db + 80));
const graphPercent = db => Math.max(0, Math.min(100, (db + 80) * 100 / 65));
const graphTicks = [-15, -30, -40, -50, -60, -70, -80];
const format = db => Number.isFinite(db) ? db.toFixed(1) : '—';
const colors = ['#21996b', '#e78621', '#dc3535'];

export function appendFrames(previous, frames) {
  const points = previous.slice();
  for (const { timestamp, data } of frames) {
    const end = Date.parse(timestamp);
    if (!Number.isFinite(end) || !Array.isArray(data?.db) ||
        data.db.length !== 10 || !data.db.every(Number.isFinite)) {
      console.debug('Invalid recorder audio frame', { timestamp, samples: data?.db });
      continue;
    }
    if (end <= (points.at(-1)?.time ?? 0)) continue;
    const start = Math.max(points.at(-1)?.time ?? 0, end - 1000);
    data.db.forEach((db, i) => {
      const flag = 1 << i;
      points.push({ db, time: start + (end - start) * (i + 1) / 10,
        state: data.clip & flag ? 2 : data.rec & flag ? 1 : 0 });
    });
  }
  return points.length === previous.length ? previous : points.slice(-3000);
}

function History({ points, seconds, threshold, now }) {
  const paths = ['', '', ''];
  let last;
  for (const point of points) {
    const x = 600 * (1 - (now - point.time) / (seconds * 1000));
    if (x < 0) continue;
    const y = 100 - graphPercent(point.db);
    const start = last && point.time - last.time < 400 ? last.xy : [x, y];
    paths[point.state] += `M${start.join(' ')}L${x.toFixed(2)} ${y.toFixed(1)}`;
    last = { time: point.time, xy: [x.toFixed(2), y.toFixed(1)] };
  }
  return (
    <div>
      <div style={{ display: 'flex', gap: 8 }}>
        <div className="tinyText mutedText" style={{ position: 'relative', width: 24, flexShrink: 0, height: 120, marginBlock: 6 }}>
          {graphTicks.map(v => <span key={v} style={{ position: 'absolute', top: `${100 - graphPercent(v)}%`, right: 0, transform: 'translateY(-50%)' }}>{v}</span>)}
        </div>
        <svg role="img" aria-label={`Audio level in dB over ${seconds} seconds`} viewBox="0 0 600 100"
          preserveAspectRatio="none" style={{ width: '100%', height: 120, marginBlock: 6, overflow: 'visible' }}>
          {graphTicks.map(v => <path key={v} d={`M0 ${100 - graphPercent(v)}H600`} stroke="currentColor" opacity=".15" />)}
          {threshold != null && threshold >= -80 && threshold <= -15 &&
            <path d={`M0 ${100 - graphPercent(threshold)}H600`} stroke="currentColor" strokeDasharray="6 5" />}
          {paths.map((d, i) => d && <path key={i} d={d} stroke={colors[i]} strokeWidth="2" fill="none"
            strokeLinecap="round" vectorEffect="non-scaling-stroke" />)}
        </svg>
      </div>
      <div className="rowBetween tinyText">
        <span>−{seconds}s</span>
        {['Level', 'Recording', 'Clipping'].map((label, i) => <span key={label}><span style={{ color: colors[i] }}>●</span> {label}</span>)}
        <span>Now</span>
      </div>
    </div>
  );
}

export default function RecorderLevels({ port, frames, short, threshold, send, suspended }) {
  const [open, setOpen] = useState(false);
  const [seconds, setSeconds] = useState(30);
  const [points, setPoints] = useState([]);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now);
  const lastArrival = useRef(0);
  const beforeOpen = useRef(0);
  const latest = points.at(-1);

  useEffect(() => {
    if (!open || suspended) return;
    let active = true;
    const enable = async () => {
      try {
        const { data } = await send({ ports: [port], command: 'AUDIO ON' });
        if (!data.success_count) throw new Error();
      } catch {
        if (active) setError('Unable to request audio levels.');
      }
    };
    enable();
    const renew = setInterval(enable, 15000);
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => {
      active = false;
      clearInterval(renew);
      clearInterval(tick);
      // A closed tab or interrupted connection also expires on the device.
    };
  }, [open, suspended, send, port]);

  useEffect(() => {
    if (open && !suspended && frames?.length) {
      const fresh = frames.filter(frame => Date.parse(frame.timestamp) > beforeOpen.current);
      if (fresh.length) setPoints(prev => appendFrames(prev, fresh));
    }
  }, [frames, open, suspended]);

  useEffect(() => {
    if (latest) {
      lastArrival.current = Date.now();
      setError('');
      setNow(Date.now());
    }
  }, [latest]);

  const live = open && !suspended && latest && now - lastArrival.current < 6000;
  const frame = frames?.at(-1)?.data;
  const values = live ? points.slice(-10).map(point => point.db) : [];
  const min = live ? Math.min(...values) : short?.mi;
  const max = live ? Math.max(...values) : short?.mx;
  const db = live ? latest.db : short?.cd;
  const trigger = (live ? frame?.ath : undefined) ?? threshold;
  const limit = Number.isFinite(trigger) ? trigger - 80 : null;
  const toggle = () => {
    if (open) send({ ports: [port], command: 'AUDIO OFF' }).catch(() => {});
    beforeOpen.current = Date.parse(frames?.at(-1)?.timestamp) || 0;
    setPoints([]);
    setError('');
    setNow(Date.now());
    setOpen(!open);
  };
  return (
    <div className="stack">
      <div className="rowBetween">
        <strong className="smallText">Audio level · {format(db)} dB</strong>
        <button type="button" className={`${buttons.button} ${buttons.secondary} ${buttons.small}`}
          disabled={suspended} aria-expanded={open} onClick={toggle}>{open ? 'Hide graph' : 'Show graph'}</button>
      </div>
      <div style={{ position: 'relative', height: 10, background: 'rgba(128,128,128,.23)', borderRadius: 3 }}>
        <div style={{ width: Number.isFinite(db) ? percent(db) + '%' : 0, height: '100%', borderRadius: 3,
          background: colors[live ? latest.state : short?.rg ? 1 : 0] }} />
        {limit != null && <div style={{ position: 'absolute', insetBlock: -4, left: percent(limit) + '%',
          borderLeft: '2px solid currentColor' }} />}
      </div>
      <div className="rowBetween tinyText mutedText">
        <span>Min {format(min)} · Max {format(max)} dB</span>
        {limit != null && <span>Threshold {format(limit)} dB ({trigger})</span>}
      </div>
      {open && <>
        <div className="rowBetween">
          <span className="smallText" role="status">{suspended ? 'Paused' : error || (live ? 'Live' : 'Waiting for levels · requires AUDIO ON firmware')}</span>
          <select aria-label="Audio history" value={seconds} onChange={e => setSeconds(Number(e.target.value))}>
            <option value="30">30 sec</option><option value="60">1 min</option><option value="300">5 min</option>
          </select>
        </div>
        <History points={points} seconds={seconds} threshold={limit}
          now={latest ? latest.time + Math.max(0, now - lastArrival.current) : now} />
      </>}
    </div>
  );
}
