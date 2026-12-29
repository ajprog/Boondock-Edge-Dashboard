import api from '../../utils/apiClient';

export function mergeTelemetry(previous, line, timestamp) {
  let data;
  try {
    data = JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1));
  } catch {
    return previous;
  }
  if (!data || typeof data !== 'object') return previous;
  const exported = data.config || data.data;
  if (data.status === 'ok' && exported?.fw && exported.mac) {
    data = { ty: 'config', fw: exported.fw, mc: exported.mac };
  } else if (data.ty === 'info' && data.ms === 'INIT' && data.fw) {
    data = { ...data, ty: 'config' };
  }
  const mac = String(data.mc || '').replace(/[:-]/g, '').toUpperCase();
  const next = mac && previous.mac && mac !== previous.mac ? {} : { ...previous };
  if (mac) next.mac = mac;
  const entry = { data, timestamp };
  if (data.ty === 'audio' && Array.isArray(data.db)) {
    next.audio = [...(next.audio || []), entry].slice(-6);
  }
  if (data.ty === 'short') next.short = entry;
  if (data.ty === 'config') {
    next.config = { ...next.config, timestamp, data: { ...next.config?.data, ...data } };
    if (['wifi', 'audio', 'other'].includes(data.cm)) next.config[data.cm] = entry;
  }
  if (data.ty === 'health' || data.ty === 'performance') {
    const recording = Array.isArray(data.st) || ['rc', 'uc', 'pq', 'td', 'tr', 'tu', 'am', 'ax', 'aa'].some(k => k in data);
    next.health = { ...next.health, timestamp, [recording ? 'recording' : 'system']: entry };
    if (recording && (data.wi != null || data.ip != null)) next.health.system = entry;
  }
  if (['error', 'warning', 'fatal_error'].includes(data.ty)) {
    next.errorLogs = [...(next.errorLogs || []), { type: data.ty, message: data.ms, timestamp }].slice(-10);
  }
  return next;
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// A session belongs to one user-selected SerialPort. Browser labels are never OS device paths.
export class LocalRecorder {
  constructor(port, device, onDisconnect) {
    this.port = port;
    this.device = device;
    this.messages = [];
    this.telemetry = {};
    this.onDisconnect = () => onDisconnect(port);
    this.writing = Promise.resolve();
  }

  async open() {
    await this.device.open({ baudRate: 115200, bufferSize: 65536 });
    if (this.closed) return this.device.close();
    if (!this.device.readable || !this.device.writable) {
      await this.device.close();
      throw new Error('USB serial streams are unavailable.');
    }
    this.device.addEventListener('disconnect', this.onDisconnect);
    this.reader = this.device.readable.getReader();
    this.reading = this.read(this.reader);
    const probe = () => {
      if (!this.busy) {
        const command = this.telemetry.config?.data.fw ? 'HEALTH ?' : 'CONFIG ?\r\nHEALTH ?';
        this.send(command, false).catch(this.onDisconnect);
      }
    };
    this.initial = setTimeout(probe, 1500);
    this.poll = setInterval(probe, 50000);
  }

  async read(reader) {
    const decoder = new TextDecoder();
    let partial = '';
    try {
      while (this.reader === reader) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (partial + decoder.decode(value, { stream: true })).split(/[\r\n]+/);
        partial = lines.pop().slice(-65536);
        for (const line of lines) {
          if (!line.trim()) continue;
          const next = mergeTelemetry(this.telemetry, line, new Date().toISOString());
          if (next.audio === this.telemetry.audio || !next.audio) this.log(line);
          this.telemetry = next;
        }
      }
    } catch (err) {
      // Web Serial replaces the readable stream after recoverable UART errors.
      if (this.reader === reader && this.device.readable && !this.device.readable.locked) {
        this.log('[USB] ' + err.message);
        this.reader = this.device.readable.getReader();
        this.reading = this.read(this.reader);
      }
    } finally {
      reader.releaseLock();
      if (this.reader === reader) {
        this.onDisconnect();
        if (this.reader === reader) this.close();
      }
    }
  }

  log(line) {
    const now = new Date();
    const timestamp = now.toISOString();
    const message = line.replace(/(wifi\[\d+\]\.password\s+).*/i, '$1••••')
      .replace(/("(?:pw|password)"\s*:\s*)"(?:\\.|[^"\\])*"/gi, '$1"••••"');
    this.messages.push({ port: this.port, message, timestamp, local_time: now.toTimeString().slice(0, 8) });
    if (this.messages.length > 100) this.messages.shift();
    return timestamp;
  }

  send(command, echo = true) {
    const reader = this.reader;
    const task = this.writing.then(async () => {
      if (!reader || reader !== this.reader || this.closed) throw new Error('USB recorder disconnected.');
      const writer = this.device.writable.getWriter();
      try {
        await writer.write(new TextEncoder().encode(command + '\r\n'));
        if (echo) this.log('[SENT] ' + command);
      } finally {
        writer.releaseLock();
      }
    });
    this.writing = task.catch(() => {});
    return task;
  }

  async configure({ ssid, host_ip, host_port }, password) {
    if ([ssid, host_ip, host_port, password].some(value => !value || /[\r\n]/.test(value))) {
      throw new Error('Check Wi-Fi and host settings.');
    }
    const steps = ['set wifi[0].ssid ' + ssid, 'set wifi[0].password ' + password,
      'set upload.useCustomHost true', 'set upload.customHost ' + host_ip,
      'set upload.customPort ' + host_port, 'save', 'reboot'];
    this.busy = true;
    try {
      for (const [i, command] of steps.entries()) {
        if (i) await wait(2500);
        await this.send(command);
      }
    } finally {
      this.busy = false;
    }
  }

  async stop() {
    clearTimeout(this.initial);
    clearInterval(this.poll);
    const reader = this.reader;
    this.reader = null;
    if (!reader) return;
    await reader.cancel().catch(() => {});
    await this.reading;
    await this.writing;
    await this.device.close();
  }

  close() {
    this.closed = true;
    this.device.removeEventListener('disconnect', this.onDisconnect);
    return this.stop().catch(() => {});
  }

  async restart() {
    await this.stop();
    if (!this.closed) await this.open();
  }

  async flash(id, report) {
    const { ESPLoader, Transport } = await import('esptool-js');
    const files = ['bootloader.bin', 'partitions.bin', 'firmware.bin'];
    const addresses = [0x1000, 0x8000, 0x10000];
    const fileArray = await Promise.all(files.map(async (name, i) => {
      const response = await api.get('/firmware/download/' + encodeURIComponent(id) + '/' + name,
        { responseType: 'arraybuffer' });
      const data = new Uint8Array(response.data);
      if (data.length < 32 || (i === 1 ? data[0] !== 0xaa || data[1] !== 0x50 : data[0] !== 0xe9)
          || (i < 2 && addresses[i] + data.length > addresses[i + 1])) {
        throw new Error('Invalid ESP32 file: ' + name);
      }
      return { data, address: addresses[i] };
    }));
    if (this.closed || !this.reader) throw new Error('USB recorder disconnected.');
    await this.stop();
    const transport = new Transport(this.device);
    try {
      if (this.closed) throw new Error('USB recorder disconnected.');
      report(0, 'Connecting to ESP32…');
      const loader = new ESPLoader({ transport, baudrate: 460800 });
      await loader.main();
      if (this.closed) throw new Error('USB recorder disconnected.');
      if (loader.chip.CHIP_NAME !== 'ESP32') throw new Error('Expected an ESP32 recorder.');
      const sizes = fileArray.map(file => file.data.length);
      const total = sizes.reduce((a, b) => a + b, 0);
      await loader.writeFlash({
        fileArray, flashMode: 'dio', flashFreq: '40m', flashSize: 'detect', eraseAll: false, compress: true,
        reportProgress(i, sent, length) {
          const before = sizes.slice(0, i).reduce((a, b) => a + b, 0);
          report(Math.min(99, Math.floor(100 * (before + sizes[i] * sent / length) / total)), 'Writing ' + files[i]);
        }
      });
      report(99, 'Restarting ESP32…');
      await loader.after('hard_reset');
      this.telemetry = {};
    } finally {
      await transport.disconnect();
      if (!this.closed) await this.open();
    }
  }
}
