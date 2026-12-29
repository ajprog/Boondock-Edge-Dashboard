import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { TextDecoder, TextEncoder } from 'util';
import { ReadableStream, WritableStream } from 'stream/web';
import api from '../../utils/apiClient';
import RecorderDevices from './RecorderDevices';
import { LocalRecorder, mergeTelemetry } from './localRecorder';
import { ESPLoader } from 'esptool-js';

jest.mock('../../utils/apiClient', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('esptool-js', () => ({ Transport: class { async disconnect() {} }, ESPLoader: jest.fn() }));

function serialPort() {
  const device = new EventTarget();
  device.writes = [];
  device.open = jest.fn(async () => {
    device.readable = new ReadableStream({
      start(controller) {
        device.receive = line => controller.enqueue(new TextEncoder().encode(line));
      }
    });
    device.writable = new WritableStream({
      write(bytes) { device.writes.push(new TextDecoder().decode(bytes)); }
    });
  });
  device.close = jest.fn(async () => {
    expect(device.readable.locked || device.writable.locked).toBe(false);
  });
  return device;
}

beforeEach(() => {
  Object.assign(global, { TextDecoder, TextEncoder, IS_REACT_ACT_ENVIRONMENT: true, isSecureContext: true });
  jest.useFakeTimers();
});
afterEach(() => jest.useRealTimers());

test('split health and legacy identity survive partial config until the MAC changes', () => {
  let data = {};
  for (const line of [
    { status: 'ok', data: { fw: 'TANGO-2026-05-09', mac: 'aa:bb:cc:dd:ee:ff' } },
    { ty: 'config', ath: 50 }, { ty: 'health', wi: true }, { ty: 'health', rc: 4 }
  ]) data = mergeTelemetry(data, JSON.stringify(line), 'now');
  expect(data.config.data.fw).toBe('TANGO-2026-05-09');
  expect(data.health.system.data.wi).toBe(true);
  expect(data.health.recording.data.rc).toBe(4);
  expect(mergeTelemetry(data, '{"ty":"short","mc":"ABCDEF012345"}', 'later').config).toBeUndefined();
});

test('local commands only reach selected hardware and switching source releases the ports', async () => {
  const first = serialPort();
  const second = serialPort();
  navigator.serial = { requestPort: jest.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second) };
  api.get.mockImplementation(async url => ({ data: url === '/channels'
    ? [{ name: 'Main radio', mac: 'AA:BB:CC:DD:EE:FF' }] : {} }));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const click = async selector => act(async () => { container.querySelector(selector).click(); });
  const button = async text => act(async () => {
    [...container.querySelectorAll('button')].find(el => el.textContent.trim() === text).click();
  });
  try {
    const mount = async () => root.render(<RecorderDevices enabled />);
    await act(mount);
    expect(container.querySelector('[name="usb-source"]').checked).toBe(true);
    await click('[name="usb-source"]:not(:checked)');
    api.get.mockClear();
    await button('Connect USB Device');
    await button('Connect USB Device');
    first.receive('{"ty":"config","fw":"TANGO-2026-');
    first.receive('05-09","mc":"AABBCCDDEEFF"}\r\n');
    await new Promise(resolve => require('timers').setImmediate(resolve));
    await act(async () => jest.advanceTimersByTime(500));
    expect(container.textContent).toContain('Main radio');
    await button('Refresh');
    await act(async () => { jest.advanceTimersByTime(5000); });
    expect(first.writes).toContain('health ?\r\n');
    expect(second.writes).not.toContain('health ?\r\n');
    first.writes = [];
    second.writes = [];
    await button('Reboot');
    expect(first.writes).toEqual(['reboot\r\n']);
    expect(second.writes).toEqual([]);
    expect(api.post).not.toHaveBeenCalled();
    await act(async () => first.dispatchEvent(new Event('disconnect')));
    expect(container.textContent).not.toContain('Main radio');
    expect(api.get).not.toHaveBeenCalled();
    await click('[name="usb-source"]:not(:checked)');
    expect(second.close).toHaveBeenCalled();
    expect(api.get).toHaveBeenCalledWith('/recorders/devices');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test('flash validates all three files before leaving monitor mode and resumes after write failure', async () => {
  const device = serialPort();
  const session = new LocalRecorder('test', device, jest.fn());
  await session.open();
  api.get.mockResolvedValue({ data: new ArrayBuffer(0) });
  await expect(session.flash('test', jest.fn())).rejects.toThrow('Invalid ESP32');
  expect(device.close).not.toHaveBeenCalled();
  api.get.mockImplementation(async url => {
    const image = new Uint8Array(64);
    image.set(url.endsWith('partitions.bin') ? [0xaa, 0x50] : [0xe9]);
    return { data: image.buffer };
  });
  const writeFlash = jest.fn().mockRejectedValueOnce(new Error('Write failed'));
  const after = jest.fn();
  ESPLoader.mockImplementation(() => ({ chip: { CHIP_NAME: 'ESP32' }, main: jest.fn(), writeFlash, after }));
  await expect(session.flash('test', jest.fn())).rejects.toThrow('Write failed');
  expect(device.open).toHaveBeenCalledTimes(2);
  expect(writeFlash.mock.calls[0][0].fileArray.map(f => f.address)).toEqual([0x1000, 0x8000, 0x10000]);
  await session.flash('test', jest.fn());
  expect(after).toHaveBeenCalledWith('hard_reset');
  await session.close();
});

test('local configuration uses serial only and masks the password in sent and echoed commands', async () => {
  const device = serialPort();
  const session = new LocalRecorder('test', device, jest.fn());
  await session.open();
  const configuring = session.configure({ ssid: 'Radio', host_ip: '192.168.1.1', host_port: 4000 }, 'test-secret');
  for (let i = 0; i < 6; ++i) {
    await new Promise(resolve => require('timers').setImmediate(resolve));
    jest.advanceTimersByTime(2500);
  }
  await configuring;
  expect(device.writes).toHaveLength(7);
  expect(device.writes[1]).toBe('set wifi[0].password test-secret\r\n');
  expect(device.writes.slice(-2)).toEqual(['save\r\n', 'reboot\r\n']);
  device.receive('> ' + device.writes[1]);
  await new Promise(resolve => require('timers').setImmediate(resolve));
  expect(session.messages).toHaveLength(8);
  expect(JSON.stringify(session.messages)).not.toContain('test-secret');
  expect(api.post).not.toHaveBeenCalled();
  await session.close();
});

test('audio frames do not flood the console and are cleared on recorder change', async () => {
  const device = serialPort();
  const session = new LocalRecorder('test', device, jest.fn());
  await session.open();
  const line = JSON.stringify({ ty: 'audio', mc: 'ABCDEF012345', db: Array(10).fill(-42) });
  device.receive((line + '\n').repeat(10));
  await new Promise(resolve => require('timers').setImmediate(resolve));
  expect(session.messages).toHaveLength(0);
  expect(session.telemetry.audio).toHaveLength(6);
  expect(mergeTelemetry(session.telemetry, '{"ty":"short","mc":"123456ABCDEF"}', 'now').audio).toBeUndefined();
  await session.close();
});
