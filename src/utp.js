'use strict';
// uTP (BEP 29): BitTorrent over UDP. Many peers (libtorrent's, µTorrent's, Transmission's) take uTP, and some take
// nothing else. A connection here is a Duplex stream with the parts of net.Socket the peer code uses (write, data,
// end, destroy, setTimeout, setNoDelay, remoteAddress / remotePort), so a peer connection works the same over both.
//
//  - one UDP socket (an Endpoint) carries every connection; it is bound to the torrent port, beside the TCP listener
//  - packets: a 20-byte header (type, version 1, connection id, timestamps, window, seq_nr, ack_nr), then the data
//  - reliable and in order: every data packet is numbered and acknowledged; out-of-order packets wait for the gap;
//    a packet not acknowledged in time (RTO, from the measured round trip) or reported missing by three duplicate
//    acknowledgements is sent again
//  - LEDBAT congestion control: the window grows while the one-way delay stays under 100 ms above the lowest seen,
//    and shrinks when it rises, so uTP gives way to other traffic on the line instead of filling the modem's queue
const dgram = require('dgram');
const crypto = require('crypto');
const { Duplex } = require('stream');
const { EventEmitter } = require('events');

const ST_DATA = 0, ST_FIN = 1, ST_STATE = 2, ST_RESET = 3, ST_SYN = 4;
const VERSION = 1;
const HEADER = 20;
const MSS = 1200;                 // data per packet: stays under common path MTUs (with the UDP, IP and uTP headers)
const TARGET_US = 100000;         // LEDBAT target delay above the base delay
const MIN_CWND = 2 * MSS;
const MAX_CWND = 4 * 1024 * 1024;
const RECV_WND = 1024 * 1024;     // what we advertise
const WRITE_HIGH = 1024 * 1024;   // queued bytes before write() asks the writer to wait
const MAX_TRIES = 8;              // resends of one packet before the connection is given up
const FIN_TRIES = 3;              // sends of our FIN once the peer's FIN has arrived (it has finished: no need to linger)
const SYN_TIMEOUT_MS = 6000;

const nowUs = () => Number(process.hrtime.bigint() / 1000n) >>> 0;
const seqAfter = (a, b) => a !== b && ((a - b) & 0xffff) < 0x8000; // a comes after b (16-bit wrap)

function packet(type, connId, seq, ack, tsDiff, wnd, payload) {
  const h = Buffer.alloc(HEADER + (payload ? payload.length : 0));
  h[0] = (type << 4) | VERSION; h[1] = 0;
  h.writeUInt16BE(connId & 0xffff, 2);
  h.writeUInt32BE(nowUs(), 4); h.writeUInt32BE(tsDiff >>> 0, 8);
  h.writeUInt32BE(Math.max(0, Math.min(0xffffffff, wnd)) >>> 0, 12);
  h.writeUInt16BE(seq & 0xffff, 16); h.writeUInt16BE(ack & 0xffff, 18);
  if (payload) payload.copy(h, HEADER);
  return h;
}

function parse(buf) {
  if (buf.length < HEADER || (buf[0] & 0x0f) !== VERSION) return null;
  const p = { type: buf[0] >> 4, connId: buf.readUInt16BE(2), ts: buf.readUInt32BE(4), tsDiff: buf.readUInt32BE(8), wnd: buf.readUInt32BE(12), seq: buf.readUInt16BE(16), ack: buf.readUInt16BE(18) };
  if (p.type > ST_SYN) return null;
  let ext = buf[1], off = HEADER; // extensions (selective ack and others): skipped
  while (ext && off + 2 <= buf.length) { const next = buf[off], len = buf[off + 1]; off += 2 + len; ext = next; }
  if (off > buf.length) return null;
  p.data = buf.subarray(off);
  return p;
}

class UtpSocket extends Duplex {
  constructor(ep, host, port, recvId, sendId, initiator) {
    super({ allowHalfOpen: false });
    Object.assign(this, { ep, remoteAddress: host, remotePort: port, recvId, sendId, initiator });
    this.state = initiator ? 'syn_sent' : 'connected';
    this.seqNr = initiator ? 1 : crypto.randomBytes(2).readUInt16BE(0) || 1;
    this.ackNr = 0;
    this.queue = []; this.queued = 0;      // bytes waiting for the window
    this.inflight = new Map();             // seq -> { buf (whole packet), len, sent, tries }
    this.inflightBytes = 0;
    this.cwnd = MIN_CWND * 2; this.peerWnd = RECV_WND;
    this.rtt = 0; this.rttVar = 0; this.rto = 1000;
    this.replyDiff = 0;                    // our measurement of the peer's one-way delay, sent back in every packet
    this.base = [0xffffffff, 0xffffffff]; this.baseAt = Date.now();
    this.ooo = new Map();                  // seq -> data received out of order
    this.lastAck = -1; this.dupAcks = 0;
    this.recover = -1;                     // during loss recovery: the last seq_nr that was out when the loss was found (NewReno)
    this.finSeq = -1; this.finSent = false; this.pendingCb = null; this.finalCb = null; this.finCb = null;
    this.idleMs = 0; this.idleTimer = null; this.idleFn = null;
    this.timer = setInterval(() => this._check(), 100);
    // the process stays alive while this connection has packets out or data waiting (a transfer waiting to resend lost
    // packets must not have the event loop exit under it); an idle one does not hold it, and unref() opts out entirely
    this.timer.unref(); this.held = false; this.unrefd = false;
  }

  setNoDelay() { return this; }
  setKeepAlive() { return this; }
  ref() { this.unrefd = false; this._hold(); return this; }
  unref() { this.unrefd = true; this._hold(); return this; }
  _hold() {
    const want = !this.unrefd && this.state !== 'closed' && (this.inflight.size > 0 || this.queued > 0);
    if (want !== this.held) { this.held = want; if (want) this.timer.ref(); else this.timer.unref(); }
  }
  address() { return { address: this.ep.sock.address().address, port: this.ep.sock.address().port }; }
  setTimeout(ms, fn) { this.idleMs = ms; if (fn) { this.idleFn = fn; } this._idle(); return this; }
  _idle() {
    clearTimeout(this.idleTimer);
    if (this.idleMs && this.idleFn) { this.idleTimer = setTimeout(() => this.idleFn(), this.idleMs); this.idleTimer.unref(); }
  }

  _send(type, payload = null, seq = this.seqNr) {
    const free = Math.max(0, RECV_WND - this._oooBytes());
    const buf = packet(type, type === ST_SYN ? this.recvId : this.sendId, seq, this.ackNr, this.replyDiff, free, payload);
    this.ep._out(buf, this.remotePort, this.remoteAddress);
    return buf;
  }

  _oooBytes() { let n = 0; for (const d of this.ooo.values()) n += d.length; return n; }

  connectNow() {
    const buf = this._send(ST_SYN, null, this.seqNr);
    this.inflight.set(this.seqNr, { buf, len: 0, sent: Date.now(), tries: 1, syn: true });
    this.seqNr = (this.seqNr + 1) & 0xffff;
    this.synTimer = setTimeout(() => { if (this.state === 'syn_sent') this.destroy(Object.assign(new Error('uTP: no answer'), { code: 'ETIMEDOUT' })); }, SYN_TIMEOUT_MS);
    this.synTimer.unref();
    this._hold();
  }

  // ---- writing ----
  _write(chunk, enc, cb) {
    this.queue.push(chunk); this.queued += chunk.length;
    this._flush();
    if (this.queued < WRITE_HIGH) cb(); else this.pendingCb = cb;
  }

  _final(cb) { this.finalCb = cb; this._flush(); }

  _flush() {
    if (this.state !== 'connected') return this._hold(); // data waiting for the connection holds the process too
    const wnd = Math.min(this.cwnd, Math.max(this.peerWnd, MSS));
    while (this.queued > 0 && this.inflightBytes + Math.min(MSS, this.queued) <= wnd) {
      let take = Math.min(MSS, this.queued);
      const parts = [];
      while (take > 0) {
        const c = this.queue[0];
        if (c.length <= take) { parts.push(c); this.queue.shift(); take -= c.length; this.queued -= c.length; }
        else { parts.push(c.subarray(0, take)); this.queue[0] = c.subarray(take); this.queued -= take; take = 0; }
      }
      const data = parts.length === 1 ? parts[0] : Buffer.concat(parts);
      const seq = this.seqNr;
      const buf = this._send(ST_DATA, data, seq);
      this.inflight.set(seq, { buf, len: data.length, sent: Date.now(), tries: 1 });
      this.inflightBytes += data.length;
      this.seqNr = (seq + 1) & 0xffff;
    }
    if (this.pendingCb && this.queued < WRITE_HIGH) { const cb = this.pendingCb; this.pendingCb = null; cb(); }
    if (this.finalCb && !this.queued && !this.inflight.size && !this.finSent) { // everything delivered: say goodbye
      this.finSent = true;
      const seq = this.seqNr;
      const buf = this._send(ST_FIN, null, seq);
      this.inflight.set(seq, { buf, len: 0, sent: Date.now(), tries: 1, fin: true });
      this.seqNr = (seq + 1) & 0xffff;
      // finished only once the peer acknowledged our FIN (see _acked): the stream destroys itself when both sides are
      // finished, and a FIN lost after that would never be sent again, leaving the peer waiting forever
      this.finCb = this.finalCb; this.finalCb = null;
    }
    this._hold();
  }

  _read() {}

  // ---- receiving ----
  _receive(p) {
    this._idle();
    this.replyDiff = (nowUs() - p.ts) >>> 0;
    this.peerWnd = p.wnd;
    if (p.type === ST_RESET) {
      // both FINs exchanged and only ours unconfirmed: the peer closed after acknowledging it and that ack was lost
      if (this.gotFin && this.finSent && [...this.inflight.values()].every(f => f.fin)) { if (this.finCb) { const cb = this.finCb; this.finCb = null; cb(); } return this._close(); }
      return this.destroy(Object.assign(new Error('uTP: connection reset by the peer'), { code: 'ECONNRESET' }));
    }
    if (p.type === ST_SYN) { // a resent SYN: our answer was lost
      if (!this.initiator) this._send(ST_STATE, null, this.synSeq); // with the seq_nr of our first data packet, as the first answer had:
      // by now we may have sent data, and our current seq_nr would make the peer skip it
      return;
    }
    if (this.state === 'syn_sent') {
      if (p.type !== ST_STATE) return;
      this.ackNr = (p.seq - 1) & 0xffff; // the answer to a SYN: its seq_nr is the one the peer's first data packet takes
      this.state = 'connected';
      clearTimeout(this.synTimer);
      this._acked(p);
      this.emit('connect');
      this._flush();
      return;
    }
    this._acked(p);
    if (p.type === ST_DATA || p.type === ST_FIN) {
      if (p.type === ST_FIN) this.finSeq = p.seq;
      const expect = (this.ackNr + 1) & 0xffff;
      if (p.seq === expect) {
        this._deliver(p);
        for (let next = (this.ackNr + 1) & 0xffff; this.ooo.has(next); next = (this.ackNr + 1) & 0xffff) { const d = this.ooo.get(next); this.ooo.delete(next); this._deliver({ seq: next, data: d, type: next === this.finSeq ? ST_FIN : ST_DATA }); }
      } else if (seqAfter(p.seq, expect) && ((p.seq - expect) & 0xffff) < 2048) this.ooo.set(p.seq, Buffer.from(p.data));
      this._send(ST_STATE); // acknowledge (also tells the peer about a gap: the ack stays where it was)
    }
    this._flush();
  }

  _deliver(p) {
    this.ackNr = p.seq;
    if (p.data && p.data.length) this.push(Buffer.from(p.data));
    if (p.type === ST_FIN || p.seq === this.finSeq) { this.gotFin = true; this.push(null); this._maybeClose(); }
  }

  /** Closed once both sides are done: the peer's FIN arrived, and ours was sent and acknowledged. */
  _maybeClose() { if (this.gotFin && this.finSent && !this.inflight.size) this._close(); }

  /** The peer acknowledged everything up to p.ack: drop it from the window, measure the round trip, adjust the window. */
  _acked(p) {
    const now = Date.now();
    let bytes = 0, sample = 0, finAcked = false;
    for (const [seq, f] of this.inflight) {
      if (seq === p.ack || seqAfter(p.ack, seq)) {
        this.inflight.delete(seq); this.inflightBytes -= f.len; bytes += f.len; if (f.fin) finAcked = true;
        if (f.tries === 1) sample = now - f.sent; // only packets sent once (Karn)
      }
    }
    if (finAcked && this.finCb) { const cb = this.finCb; this.finCb = null; cb(); } // the peer has everything we sent
    if (bytes === 0 && this.finSent) this._maybeClose(); // our FIN acknowledged
    if (sample) {
      if (!this.rtt) { this.rtt = sample; this.rttVar = sample / 2; } else { this.rttVar += (Math.abs(this.rtt - sample) - this.rttVar) / 4; this.rtt += (sample - this.rtt) / 8; }
      this.rto = Math.max(200, 2 * this.rtt, Math.min(60000, this.rtt + 4 * this.rttVar)); // at least 200 ms and two round trips
    }
    if (bytes) {
      this.dupAcks = 0;
      if (this.recover !== -1) { // recovering from a loss (NewReno, RFC 6582)
        if (seqAfter(this.recover, p.ack)) { // a partial ack: the packet after it was lost too, so resend it now instead of after another time-out
          const next = this.inflight.get((p.ack + 1) & 0xffff);
          if (next) this._resend((p.ack + 1) & 0xffff, next);
        } else this.recover = -1; // everything that was out is acknowledged: recovered
      }
      // LEDBAT: the delay the peer measured for our packets, against the lowest seen lately
      const d = p.tsDiff;
      if (d && d !== 0xffffffff) {
        if (now - this.baseAt > 60000) { this.base = [this.base[1], 0xffffffff]; this.baseAt = now; }
        if (d < this.base[1]) this.base[1] = d;
        const base = Math.min(this.base[0], this.base[1]);
        const queuing = Math.max(0, d - base);
        const off = (TARGET_US - queuing) / TARGET_US;
        this.cwnd = Math.max(MIN_CWND, Math.min(MAX_CWND, this.cwnd + (off * bytes * MSS) / this.cwnd));
      } else this.cwnd = Math.min(MAX_CWND, this.cwnd + bytes); // no delay sample yet: slow start
    } else if (p.type === ST_STATE && p.ack === this.lastAck && this.inflight.size) {
      // three duplicate acks (or, with only a few packets out, the first one): the packet after the ack was lost
      if (++this.dupAcks === 3 || (this.dupAcks === 1 && this.inflight.size <= 3)) {
        const lost = this.inflight.get((p.ack + 1) & 0xffff);
        if (lost) { this._resend((p.ack + 1) & 0xffff, lost); this.cwnd = Math.max(MIN_CWND, this.cwnd / 2); this.recover = (this.seqNr - 1) & 0xffff; }
      }
    }
    this.lastAck = p.ack;
    this._hold();
  }

  _resend(seq, f) {
    f.tries++; f.sent = Date.now();
    f.buf.writeUInt32BE(nowUs(), 4); f.buf.writeUInt32BE(this.replyDiff >>> 0, 8); f.buf.writeUInt16BE(this.ackNr, 18);
    this.ep._out(f.buf, this.remotePort, this.remoteAddress);
  }

  /** Every 100 ms: resend what has waited longer than the RTO (oldest first), give up after MAX_TRIES. */
  _check() {
    if (!this.inflight.size) return;
    const now = Date.now();
    const [seq, f] = this.inflight.entries().next().value;
    if (now - f.sent < this.rto) return;
    // only our FIN unconfirmed and the peer's FIN already here: the peer has finished; after a few tries close quietly
    // instead of lingering for minutes (librqbit-utp also gives up on a segment after 5 resends)
    if (f.fin && this.gotFin && this.inflight.size === 1 && f.tries >= FIN_TRIES) { if (this.finCb) { const cb = this.finCb; this.finCb = null; cb(); } return this._close(); }
    if (f.tries >= MAX_TRIES) return this.destroy(Object.assign(new Error('uTP: the peer stopped answering'), { code: 'ETIMEDOUT' }));
    this.rto = Math.min(60000, this.rto * 2);
    this.cwnd = MIN_CWND; // a timeout: start again small
    this.recover = (this.seqNr - 1) & 0xffff;
    this._resend(seq, f);
  }

  end(...a) { this._ended = true; return super.end(...a); }

  _close() { if (this.state === 'closed') return; this.state = 'closed'; this.destroy(); }

  _destroy(err, cb) {
    clearInterval(this.timer); clearTimeout(this.idleTimer); clearTimeout(this.synTimer); this.held = false;
    if (this.state === 'connected' && !this.finSent && err !== null && err !== undefined) { try { this._send(ST_RESET); } catch { /* socket gone */ } }
    else if (this.state === 'connected' && !this.finSent) { try { this._send(ST_RESET); } catch { /* gone */ } }
    this.state = 'closed';
    this.ep._forget(this);
    if (this.pendingCb) { const c = this.pendingCb; this.pendingCb = null; c(err || null); }
    cb(err);
  }
}

/** One UDP socket for all uTP connections; 'connection' for incoming ones. `loss` (tests): the share of packets dropped. */
class Endpoint extends EventEmitter {
  constructor(sock, { loss = 0 } = {}) {
    super();
    this.sock = sock; this.loss = loss;
    this.conns = new Map(); // "host:port:recvId" -> UtpSocket
    sock.on('message', (m, r) => this._in(m, r));
    sock.on('error', () => {});
  }

  static bind(port = 0, host) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      sock.once('error', reject);
      sock.bind(port, host, () => { sock.removeListener('error', reject); sock.unref(); resolve(new Endpoint(sock)); });
    });
  }

  get port() { return this.sock.address().port; }

  _out(buf, port, host) {
    if (this.loss && Math.random() < this.loss) return;
    try { this.sock.send(buf, port, host); } catch { /* closed */ }
  }

  _in(msg, rinfo) {
    const p = parse(msg);
    if (!p) return;
    const key = `${rinfo.address}:${rinfo.port}:`;
    let c = this.conns.get(key + p.connId);
    if (p.type === ST_SYN) { // a SYN always opens an incoming connection (even one from this same socket: it never matches our own outgoing one)
      const known = this.conns.get(key + ((p.connId + 1) & 0xffff));
      if (known) return known._receive(p); // a resent SYN: our answer was lost
      c = new UtpSocket(this, rinfo.address, rinfo.port, (p.connId + 1) & 0xffff, p.connId, false);
      this.conns.set(key + c.recvId, c);
      c.ackNr = p.seq;
      c.replyDiff = (nowUs() - p.ts) >>> 0;
      c.synSeq = c.seqNr;
      c._send(ST_STATE); // our answer: its seq_nr is the one our first data packet takes
      this.emit('connection', c);
      return;
    }
    if (!c) { if (p.type !== ST_RESET) this._out(packet(ST_RESET, p.connId, 0, p.seq, 0, 0), rinfo.port, rinfo.address); return; }
    if (this.loss && Math.random() < this.loss) return;
    c._receive(p);
  }

  /** An outgoing connection; emits 'connect' once the peer answered. */
  connect(port, host) {
    let recvId;
    do recvId = crypto.randomBytes(2).readUInt16BE(0); while (this.conns.has(`${host}:${port}:${recvId}`));
    const c = new UtpSocket(this, host, port, recvId, (recvId + 1) & 0xffff, true);
    this.conns.set(`${host}:${port}:${recvId}`, c);
    c.connectNow();
    return c;
  }

  _forget(c) { const k = `${c.remoteAddress}:${c.remotePort}:${c.recvId}`; if (this.conns.get(k) === c) this.conns.delete(k); }

  close() { for (const c of [...this.conns.values()]) c.destroy(); try { this.sock.close(); } catch { /* closed */ } }
}

module.exports = { Endpoint, UtpSocket, parse, packet, MSS };
