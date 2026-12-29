import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { appendFrames, default as RecorderLevels } from './RecorderLevels';
import { autoConfigPassword, rememberPassword } from './autoConfigPassword';
import { clearSensitiveSession } from '../AuthContext';

test('only the same SSID can reuse the password before logout', () => {
  rememberPassword('Radio', 'test-only');
  expect(autoConfigPassword('Radio')).toBe('test-only');
  expect(autoConfigPassword('Other')).toBeUndefined();
  clearSensitiveSession();
  expect(autoConfigPassword('Radio')).toBeUndefined();
});

const frame = { timestamp: '2026-01-01T00:00:01Z', data: { db: Array(10).fill(-41), clip: 1, rec: 2, ath: 25 } };

test('overlapping serial polls preserve 10 samples and flag clipping and recording', () => {
  const points = appendFrames([], [frame, frame]);
  expect(points).toHaveLength(10);
  expect(points.map(p => p.state).slice(0, 3)).toEqual([2, 1, 0]);
  expect(points[9].time - points[0].time).toBe(900);
});

test('graph streams only on request and places the threshold on the meter scale', async () => {
  global.IS_REACT_ACT_ENVIRONMENT = true;
  const send = jest.fn().mockResolvedValue({ data: { success_count: 1 } });
  const container = document.createElement('div');
  const root = createRoot(container);
  const mount = async frames => root.render(<RecorderLevels port="USB" send={send} frames={frames} threshold={25} />);
  try {
    await act(async () => mount([]));
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).toContain('-55.0 dB (25)');
    await act(async () => container.querySelector('button').click());
    expect(send).toHaveBeenCalledWith({ ports: ['USB'], command: 'AUDIO ON' });
    await act(async () => mount([frame]));
    expect(container.textContent).toContain('-41.0 dB');
    expect(container.querySelector('svg path[stroke-dasharray]').getAttribute('d')).toBe('M0 75H600');
    await act(async () => container.querySelector('button').click());
    expect(send).toHaveBeenLastCalledWith({ ports: ['USB'], command: 'AUDIO OFF' });
  } finally {
    await act(async () => root.unmount());
  }
});
