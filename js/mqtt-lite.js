/**
 * Minimal MQTT 3.1.1 client over WebSocket (no dependencies).
 * Supports what live sharing needs: CONNECT, PUBLISH (QoS 0/1, retain), SUBSCRIBE (QoS 0),
 * keep-alive pings, and receiving PUBLISH (with the retain flag, so a viewer can tell the
 * stored "latest state" from live updates).
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const TYPE = {
  CONNECT: 0x10,
  CONNACK: 0x20,
  PUBLISH: 0x30,
  PUBACK: 0x40,
  SUBSCRIBE: 0x82,
  SUBACK: 0x90,
  PINGREQ: 0xc0,
  PINGRESP: 0xd0,
  DISCONNECT: 0xe0
};

function encodeRemainingLength(n) {
  const out = [];
  let x = n;
  do {
    let b = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) b |= 0x80;
    out.push(b);
  } while (x > 0);
  return out;
}

function concatBytes(...parts) {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function mqttString(s) {
  const b = textEncoder.encode(s);
  return concatBytes(Uint8Array.of(b.length >> 8, b.length & 0xff), b);
}

function buildPacket(firstByte, body) {
  return concatBytes(Uint8Array.of(firstByte, ...encodeRemainingLength(body.length)), body);
}

export function randomClientId(prefix = 'fz15-') {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class MqttLiteClient {
  constructor(url, { onMessage = () => {}, onClose = () => {}, keepAliveSec = 30, WebSocketImpl = globalThis.WebSocket } = {}) {
    this.url = url;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.keepAliveSec = keepAliveSec;
    this.WebSocketImpl = WebSocketImpl;
    this.ws = null;
    this.connected = false;
    this.buffer = new Uint8Array(0);
    this.nextPacketId = 1;
    this.pendingAcks = new Map();
    this.pingTimer = null;
    this.connectPromise = null;
  }

  /**
   * will (optional): { topic, payload, retain } — the "last will": the broker publishes it
   * by itself if this client vanishes without saying goodbye (lost signal, app killed).
   */
  connect({ timeoutMs = 8000, will = null } = {}) {
    if (this.connected) return Promise.resolve();
    if (this.connectPromise) return this.connectPromise;

    this.connectPromise = new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.connectPromise = null;
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        finish(new Error('Tempo esgotado ao conectar'));
        this.close();
      }, timeoutMs);

      let ws;
      try {
        ws = new this.WebSocketImpl(this.url, ['mqtt']);
      } catch (err) {
        finish(err);
        return;
      }
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      this.buffer = new Uint8Array(0);
      this.onConnack = (rc) => {
        if (rc === 0) {
          this.connected = true;
          this.startPing();
          finish();
        } else {
          finish(new Error(`Conexão recusada (código ${rc})`));
          this.close();
        }
      };

      ws.onopen = () => {
        let flags = 0x02; // clean session
        const parts = [mqttString(randomClientId())];
        if (will?.topic) {
          flags |= 0x04 | (1 << 3) | (will.retain ? 0x20 : 0); // will flag, QoS 1, retain
          const willBytes = textEncoder.encode(will.payload || '');
          parts.push(mqttString(will.topic), Uint8Array.of(willBytes.length >> 8, willBytes.length & 0xff), willBytes);
        }
        const body = concatBytes(
          mqttString('MQTT'),
          Uint8Array.of(4, flags, this.keepAliveSec >> 8, this.keepAliveSec & 0xff),
          ...parts
        );
        ws.send(buildPacket(TYPE.CONNECT, body));
      };
      ws.onmessage = (e) => this.handleData(e.data);
      ws.onerror = () => finish(new Error('Falha na conexão'));
      ws.onclose = () => {
        const wasConnected = this.connected;
        this.cleanup();
        finish(new Error('Conexão encerrada'));
        if (wasConnected) this.onClose();
      };
    });
    return this.connectPromise;
  }

  startPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.connected) this.rawSend(Uint8Array.of(TYPE.PINGREQ, 0));
    }, Math.max(5, this.keepAliveSec * 0.8) * 1000);
  }

  cleanup() {
    this.connected = false;
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const { reject, timer } of this.pendingAcks.values()) {
      clearTimeout(timer);
      reject(new Error('Conexão encerrada'));
    }
    this.pendingAcks.clear();
  }

  rawSend(bytes) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(bytes);
  }

  handleData(data) {
    const chunk = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer || data);
    this.buffer = concatBytes(this.buffer, chunk);

    while (this.buffer.length >= 2) {
      let multiplier = 1;
      let len = 0;
      let i = 1;
      let byte;
      do {
        if (i >= this.buffer.length) return; // need more bytes
        byte = this.buffer[i];
        len += (byte & 0x7f) * multiplier;
        multiplier *= 128;
        i += 1;
      } while (byte & 0x80);
      if (this.buffer.length < i + len) return;
      const first = this.buffer[0];
      const body = this.buffer.slice(i, i + len);
      this.buffer = this.buffer.slice(i + len);
      this.handlePacket(first, body);
    }
  }

  handlePacket(first, body) {
    const type = first & 0xf0;
    if (type === TYPE.CONNACK) {
      this.onConnack?.(body[1]);
    } else if (type === TYPE.PUBACK) {
      const id = (body[0] << 8) | body[1];
      const p = this.pendingAcks.get(id);
      if (p) {
        clearTimeout(p.timer);
        this.pendingAcks.delete(id);
        p.resolve();
      }
    } else if (type === TYPE.PUBLISH) {
      const qos = (first >> 1) & 0x03;
      const retain = (first & 0x01) === 1;
      const topicLen = (body[0] << 8) | body[1];
      const topic = textDecoder.decode(body.slice(2, 2 + topicLen));
      let idx = 2 + topicLen;
      if (qos > 0) {
        const id0 = body[idx];
        const id1 = body[idx + 1];
        idx += 2;
        this.rawSend(Uint8Array.of(TYPE.PUBACK, 2, id0, id1));
      }
      const payload = textDecoder.decode(body.slice(idx));
      try {
        this.onMessage(topic, payload, { retain });
      } catch {
        // listener errors must not break the stream
      }
    }
    // SUBACK / PINGRESP need no handling.
  }

  takePacketId() {
    const id = this.nextPacketId;
    this.nextPacketId = (this.nextPacketId % 65535) + 1;
    return id;
  }

  subscribe(topic) {
    const id = this.takePacketId();
    const body = concatBytes(Uint8Array.of(id >> 8, id & 0xff), mqttString(topic), Uint8Array.of(0));
    this.rawSend(buildPacket(TYPE.SUBSCRIBE, body));
  }

  /** QoS 1 resolves once the broker confirms (PUBACK). */
  publish(topic, message, { retain = true, qos = 1, timeoutMs = 8000 } = {}) {
    if (!this.connected) return Promise.reject(new Error('Desconectado'));
    const payload = textEncoder.encode(message);
    const flags = (qos << 1) | (retain ? 1 : 0);
    if (qos === 0) {
      this.rawSend(buildPacket(TYPE.PUBLISH | flags, concatBytes(mqttString(topic), payload)));
      return Promise.resolve();
    }
    const id = this.takePacketId();
    const body = concatBytes(mqttString(topic), Uint8Array.of(id >> 8, id & 0xff), payload);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(id);
        reject(new Error('Servidor não confirmou o envio'));
      }, timeoutMs);
      this.pendingAcks.set(id, { resolve, reject, timer });
      this.rawSend(buildPacket(TYPE.PUBLISH | flags, body));
    });
  }

  close() {
    try {
      if (this.ws && this.ws.readyState === 1) this.ws.send(Uint8Array.of(TYPE.DISCONNECT, 0));
      this.ws?.close();
    } catch {
      // ignore
    }
    this.cleanup();
  }
}
