/* PlikMost – przesyłanie plików P2P przez WebRTC, parowanie kodem QR.
 * Bez backendu, bez zewnętrznych skryptów, bez telemetrii. */
(() => {
  'use strict';

  // ---------- Stałe ----------
  const PREFIX = 'PM1';
  const CHUNK = 64 * 1024;              // rozmiar fragmentu (wiadomości DataChannel)
  const READ_BLOCK = 1024 * 1024;       // ile czytamy z dysku naraz po stronie nadawcy
  const HIGH_WATER = 8 * 1024 * 1024;   // max bufferedAmount zanim wstrzymamy wysyłanie
  const LOW_WATER = 1024 * 1024;        // próg zdarzenia bufferedamountlow
  const WINDOW = 16 * 1024 * 1024;      // max bajtów „w locie” nieprzetworzonych przez odbiorcę
  const ACK_EVERY = 1024 * 1024;        // odbiorca potwierdza co tyle bajtów
  const SINK_BATCH = 4 * 1024 * 1024;   // odbiorca zapisuje na dysk paczkami
  const CODE_TTL_MS = 10 * 60 * 1000;   // ważność kodów QR
  const CLOCK_SKEW_MS = 5 * 60 * 1000;  // tolerancja różnicy zegarów
  const MAX_NAME = 120;
  const MAX_NAME_BYTES = 200;
  const MAX_CTRL = 8192;
  const MAX_PENDING_IN = 500;
  const STUN_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

  const $ = (id) => document.getElementById(id);
  const enc = new TextEncoder();

  // ---------- Stan sesji ----------
  let S = null;

  function newSession(role) {
    return {
      role,                 // 'host' (oferta) | 'guest' (odpowiedź)
      pc: null,
      dc: null,
      localInfo: null,      // sparsowane lokalne SDP
      remoteSet: false,
      connected: false,
      closed: false,
      timers: [],
      sas: { mine: null, commit: null, peerNonce: null, code: null },
      verifiedLocal: false,
      verifiedRemote: false,
      out: [],              // wysyłane
      inc: new Map(),       // przychodzące id -> item
      activeIn: null,
      sendingItem: null,
      rx: Promise.resolve(),
      waiters: new Set(),
      wakeLock: null,
      urls: [],
    };
  }

  // ---------- Narzędzia ----------
  function hex(buf) {
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  function fromHex(h) {
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  function randomHex(bytes) {
    return hex(crypto.getRandomValues(new Uint8Array(bytes)));
  }
  async function sha256(data) {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  }
  function b64url(bytes) {
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(s) {
    const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(b, (c) => c.charCodeAt(0));
  }
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    const u = ['KB', 'MB', 'GB', 'TB'];
    let i = -1;
    do { n /= 1024; i++; } while (n >= 1024 && i < u.length - 1);
    return n.toFixed(n < 10 ? 2 : n < 100 ? 1 : 0).replace('.', ',') + ' ' + u[i];
  }
  function fmtSpeed(bps) { return fmtSize(Math.max(0, Math.round(bps))) + '/s'; }
  function concat(chunks) {
    const total = chunks.reduce((a, c) => a + c.length, 0);
    const out = new Uint8Array(total);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  // ---------- Sanityzacja nazw plików ----------
  function sanitizeName(raw) {
    let s = String(raw == null ? '' : raw);
    if (s.length > 4096) s = s.slice(0, 4096);
    s = s.normalize('NFC');
    // samotne surogaty
    s = s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
    // weź tylko ostatni człon ścieżki
    s = s.split(/[\\/]/).pop();
    // biała lista: litery, znaki diakrytyczne, cyfry, spacja i bezpieczna interpunkcja
    s = s.replace(/[^\p{L}\p{M}\p{N} ._\-()[\]+,=!@#&'~]/gu, '_');
    s = s.replace(/ {2,}/g, ' ').replace(/_{2,}/g, '_').trim();
    // bez kropek/spacji na początku (pliki ukryte, „..”) i na końcu (Windows)
    s = s.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = '_' + s;
    // limit: MAX_NAME znaków i MAX_NAME_BYTES bajtów UTF-8 (systemy plików mają limit 255 B)
    const bytes = (x) => enc.encode(x).length;
    if (Array.from(s).length > MAX_NAME || bytes(s) > MAX_NAME_BYTES) {
      const dot = s.lastIndexOf('.');
      const ext = dot > 0 && s.length - dot <= 16 ? s.slice(dot) : '';
      let base = Array.from(ext ? s.slice(0, dot) : s).slice(0, MAX_NAME - Array.from(ext).length);
      while (base.length && bytes(base.join('') + ext) > MAX_NAME_BYTES) base.pop();
      s = base.join('').replace(/[. ]+$/, '') + ext;
    }
    return s || 'plik';
  }
  function sanitizeMime(m) {
    return typeof m === 'string' && m.length <= 100 && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(m)
      ? m.toLowerCase() : 'application/octet-stream';
  }

  // ---------- UI: ekrany, komunikaty ----------
  const SCREENS = ['start', 'host', 'join', 'answer', 'verify', 'transfer'];
  function show(name) {
    for (const s of SCREENS) $('screen-' + s).hidden = s !== name;
    window.scrollTo(0, 0);
  }
  function setStatus(text, cls) {
    const el = $('status');
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }
  let msgTimer = 0;
  function message(text, info) {
    const el = $('msg');
    el.textContent = text;
    el.className = 'msg' + (info ? ' info' : '');
    el.hidden = !text;
    clearTimeout(msgTimer);
    if (text && info) msgTimer = setTimeout(() => { el.hidden = true; }, 5000);
  }

  // ---------- QR: generowanie ----------
  function drawQr(canvas, text) {
    const qr = window.qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();
    const n = qr.getModuleCount();
    const quiet = 4;
    const scale = Math.max(4, Math.ceil((340 * (window.devicePixelRatio || 1)) / (n + quiet * 2)));
    const size = (n + quiet * 2) * scale;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, size, size);
    ctx.fillStyle = '#000';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
  }

  // ---------- QR: skanowanie (BarcodeDetector lub jsQR) ----------
  const scanner = {
    stream: null, timer: 0, video: null, running: false,
    async start(video, hintEl, onText) {
      this.stop();
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Ta przeglądarka nie daje dostępu do aparatu (wymagane HTTPS). Użyj opcji „wklej tekst”.');
      }
      let detector = null;
      if ('BarcodeDetector' in window) {
        try {
          const f = await window.BarcodeDetector.getSupportedFormats();
          if (f.includes('qr_code')) detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        } catch (_) { detector = null; }
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      this.stream = stream;
      this.video = video;
      this.running = true;
      video.srcObject = stream;
      await video.play().catch(() => {});
      hintEl.textContent = 'Skieruj aparat na kod QR.';
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const tick = async () => {
        if (!this.running) return;
        let text = null;
        try {
          if (video.readyState >= 2 && video.videoWidth) {
            if (detector) {
              const codes = await detector.detect(video);
              if (codes.length) text = codes[0].rawValue;
            } else {
              const k = Math.min(1, 800 / video.videoWidth);
              canvas.width = Math.round(video.videoWidth * k);
              canvas.height = Math.round(video.videoHeight * k);
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
              const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const code = window.jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
              if (code) text = code.data;
            }
          }
        } catch (_) { /* pojedyncza klatka – ignoruj */ }
        if (!this.running) return;
        if (text) {
          if (text.startsWith(PREFIX + '|')) {
            this.stop();
            onText(text);
            return;
          }
          hintEl.textContent = 'To nie jest kod PlikMost.';
        }
        this.timer = setTimeout(tick, 150);
      };
      tick();
    },
    stop() {
      this.running = false;
      clearTimeout(this.timer);
      if (this.stream) for (const t of this.stream.getTracks()) t.stop();
      if (this.video) this.video.srcObject = null;
      this.stream = null;
      this.video = null;
    },
  };

  // ---------- Kompaktowe SDP ----------
  // Format: PM1|O/A|czas(b36)|stun(0/1)|ufrag|pwd|fingerprint(b64url)|setup|ref|kandydaci
  // kandydat: typ(h/s),adres,port ; rozdzielone ';'
  const RE = {
    ice: /^[A-Za-z0-9+/]+$/,
    ipv4: /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/,
    ipv6: /^[0-9a-fA-F:]{2,39}$/,
    mdns: /^[0-9a-zA-Z-]{1,63}\.local$/,
    fp: /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/,
  };

  function parseSdp(sdp) {
    const lines = sdp.split(/\r?\n/);
    const get = (p) => { const l = lines.find((x) => x.startsWith(p)); return l ? l.slice(p.length).trim() : null; };
    const fpLine = lines.find((l) => /^a=fingerprint:sha-256 /i.test(l));
    if (!fpLine) throw new Error('Brak odcisku DTLS SHA-256 w SDP.');
    const cands = [];
    const seen = new Set();
    for (const l of lines) {
      if (!l.startsWith('a=candidate:')) continue;
      const p = l.slice(12).split(' ');
      if (p.length < 8 || p[1] !== '1' || p[2].toLowerCase() !== 'udp') continue;
      const type = p[7];
      if (type !== 'host' && type !== 'srflx') continue;
      const addr = p[4];
      const port = Number(p[5]);
      if (!(RE.ipv4.test(addr) || RE.ipv6.test(addr) || RE.mdns.test(addr))) continue;
      const key = addr + ' ' + port;
      if (seen.has(key)) continue;
      seen.add(key);
      cands.push({ type, addr, port });
    }
    const rank = (c) => (c.type === 'host' ? (RE.ipv4.test(c.addr) ? 0 : RE.mdns.test(c.addr) ? 1 : 3) : 2);
    cands.sort((a, b) => rank(a) - rank(b));
    return {
      ufrag: get('a=ice-ufrag:'),
      pwd: get('a=ice-pwd:'),
      fp: fpLine.split(' ')[1].toUpperCase(),
      setup: get('a=setup:'),
      mid: get('a=mid:') || '0',
      cands: cands.slice(0, 6),
    };
  }

  function encodeCode(kind, info, ref, stun) {
    const setup = { actpass: 'x', active: 'a', passive: 'p' }[info.setup];
    if (!setup) throw new Error('Nieobsługiwany tryb DTLS.');
    if (!info.cands.length) throw new Error('Nie znaleziono żadnego adresu sieciowego. Sprawdź połączenie Wi‑Fi.');
    const fp = b64url(fromHex(info.fp.replace(/:/g, '')));
    const cands = info.cands.map((c) => (c.type === 'host' ? 'h' : 's') + ',' + c.addr + ',' + c.port).join(';');
    const ts = Math.floor(Date.now() / 1000).toString(36);
    return [PREFIX, kind, ts, stun ? '1' : '0', info.ufrag, info.pwd, fp, setup, ref, cands].join('|');
  }

  function decodeCode(text, expectKind) {
    const t = String(text || '').replace(/\s+/g, '');
    if (t.length > 2000) throw new Error('Kod jest za długi.');
    const p = t.split('|');
    if (p.length !== 10 || p[0] !== PREFIX) throw new Error('To nie jest prawidłowy kod PlikMost.');
    const [, kind, ts36, stun, ufrag, pwd, fp64, setupC, ref, candStr] = p;
    if (kind !== expectKind) {
      throw new Error(expectKind === 'O'
        ? 'To jest kod odpowiedzi – zeskanuj kod z ekranu „Krok 1” pierwszego urządzenia.'
        : 'To jest kod oferty – zeskanuj kod pokazany przez drugie urządzenie.');
    }
    if (!/^[0-9a-z]{1,10}$/.test(ts36)) throw new Error('Uszkodzony kod (czas).');
    const ts = parseInt(ts36, 36) * 1000;
    const age = Date.now() - ts;
    if (age > CODE_TTL_MS + CLOCK_SKEW_MS) throw new Error('Ten kod wygasł. Zacznij parowanie od nowa.');
    if (age < -CLOCK_SKEW_MS) throw new Error('Kod ma datę z przyszłości – sprawdź zegar urządzeń.');
    if (stun !== '0' && stun !== '1') throw new Error('Uszkodzony kod.');
    if (!RE.ice.test(ufrag) || ufrag.length < 4 || ufrag.length > 64) throw new Error('Uszkodzony kod (ufrag).');
    if (!RE.ice.test(pwd) || pwd.length < 22 || pwd.length > 128) throw new Error('Uszkodzony kod (hasło ICE).');
    if (!/^[A-Za-z0-9_-]{43}$/.test(fp64)) throw new Error('Uszkodzony kod (odcisk).');
    const fpBytes = fromB64url(fp64);
    if (fpBytes.length !== 32) throw new Error('Uszkodzony kod (odcisk).');
    const fp = hex(fpBytes).toUpperCase().match(/../g).join(':');
    const setup = { x: 'actpass', a: 'active', p: 'passive' }[setupC];
    if (!setup || (kind === 'O' && setup !== 'actpass') || (kind === 'A' && setup === 'actpass')) {
      throw new Error('Uszkodzony kod (setup).');
    }
    if (kind === 'O' ? ref !== '-' : !(RE.ice.test(ref) && ref.length >= 4 && ref.length <= 64)) {
      throw new Error('Uszkodzony kod (ref).');
    }
    const cands = [];
    for (const c of candStr.split(';')) {
      const f = c.split(',');
      if (f.length !== 3) throw new Error('Uszkodzony kod (adres).');
      const type = { h: 'host', s: 'srflx' }[f[0]];
      const addr = f[1];
      const port = Number(f[2]);
      if (!type || !(RE.ipv4.test(addr) || RE.ipv6.test(addr) || RE.mdns.test(addr))) throw new Error('Uszkodzony kod (adres).');
      if (!/^\d{1,5}$/.test(f[2]) || port < 1 || port > 65535) throw new Error('Uszkodzony kod (port).');
      cands.push({ type, addr, port });
    }
    if (!cands.length || cands.length > 8) throw new Error('Uszkodzony kod (adresy).');
    return { kind, ts, stun: stun === '1', ufrag, pwd, fp, setup, ref, cands };
  }

  function buildSdp(info, mid) {
    const sessId = String(Math.floor(Math.random() * 1e15) + 1);
    const L = [
      'v=0',
      'o=- ' + sessId + ' 2 IN IP4 127.0.0.1',
      's=-',
      't=0 0',
      'a=group:BUNDLE ' + mid,
      'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
      'c=IN IP4 0.0.0.0',
    ];
    info.cands.forEach((c, i) => {
      const typePref = c.type === 'host' ? 126 : 100;
      const prio = (typePref << 24) + ((65535 - i) << 8) + 255;
      let line = 'a=candidate:' + (i + 1) + ' 1 udp ' + (prio >>> 0) + ' ' + c.addr + ' ' + c.port + ' typ ' + c.type;
      if (c.type === 'srflx') line += ' raddr 0.0.0.0 rport 0';
      L.push(line);
    });
    L.push(
      'a=end-of-candidates',
      'a=ice-ufrag:' + info.ufrag,
      'a=ice-pwd:' + info.pwd,
      'a=fingerprint:sha-256 ' + info.fp,
      'a=setup:' + info.setup,
      'a=mid:' + mid,
      'a=sctp-port:5000',
      'a=max-message-size:' + CHUNK,
    );
    return L.join('\r\n') + '\r\n';
  }

  // ---------- WebRTC ----------
  async function createPc(useStun) {
    const config = { iceServers: useStun ? STUN_SERVERS : [], bundlePolicy: 'max-bundle' };
    try {
      // nowy, jednorazowy certyfikat DTLS dla każdej sesji
      config.certificates = [await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' })];
    } catch (_) { /* przeglądarka i tak wygeneruje własny */ }
    const pc = new RTCPeerConnection(config);
    const sess = S;
    pc.addEventListener('connectionstatechange', () => {
      if (S !== sess) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        sess.connected = true;
        setStatus('Połączono', 'busy');
      } else if (st === 'failed') {
        endSession(sess.connected ? 'Połączenie zostało zerwane.'
          : 'Nie udało się połączyć. Upewnij się, że oba urządzenia są w tej samej sieci Wi‑Fi (bez izolacji klientów) albo włącz STUN w opcjach.');
      } else if (st === 'disconnected') {
        const t = setTimeout(() => {
          if (S === sess && pc.connectionState === 'disconnected') endSession('Utracono połączenie z drugim urządzeniem.');
        }, 6000);
        sess.timers.push(t);
      }
    });
    return pc;
  }

  function waitIce(pc, useStun) {
    return new Promise((resolve) => {
      if (pc.iceGatheringState === 'complete') return resolve();
      const done = () => { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', onChange); resolve(); };
      const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
      const t = setTimeout(done, useStun ? 5000 : 3000);
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  function armExpiry(sess, text) {
    const t = setTimeout(() => { if (S === sess && !sess.connected) endSession(text); }, CODE_TTL_MS);
    sess.timers.push(t);
  }

  async function startHost() {
    endSession(null);
    const sess = S = newSession('host');
    show('host');
    message('');
    setStatus('Parowanie…', 'busy');
    $('offer-wait').textContent = 'Przygotowywanie kodu…';
    $('offer-text').value = '';
    $('answer-input').value = '';
    const ctx = $('qr-offer').getContext('2d');
    ctx.clearRect(0, 0, $('qr-offer').width, $('qr-offer').height);
    try {
      const useStun = $('opt-stun').checked;
      sess.pc = await createPc(useStun);
      if (S !== sess) return;
      const dc = sess.pc.createDataChannel('plikmost', { ordered: true });
      setupChannel(sess, dc);
      await sess.pc.setLocalDescription(await sess.pc.createOffer());
      await waitIce(sess.pc, useStun);
      if (S !== sess) return;
      sess.localInfo = parseSdp(sess.pc.localDescription.sdp);
      const code = encodeCode('O', sess.localInfo, '-', useStun);
      drawQr($('qr-offer'), code);
      $('offer-text').value = code;
      $('offer-wait').textContent = 'Kod jest ważny 10 minut i tylko dla tej sesji.';
      armExpiry(sess, 'Kod wygasł. Zacznij parowanie od nowa.');
    } catch (e) {
      endSession('Nie udało się przygotować połączenia: ' + e.message);
    }
  }

  async function acceptAnswer(text) {
    const sess = S;
    if (!sess || sess.role !== 'host' || !sess.localInfo) return;
    scanner.stop();
    $('scan-answer-box').hidden = true;
    try {
      if (sess.remoteSet) throw new Error('Odpowiedź została już przyjęta.');
      const a = decodeCode(text, 'A');
      if (a.ref !== sess.localInfo.ufrag) {
        throw new Error('Ta odpowiedź pochodzi z innej (starej) sesji. Na drugim urządzeniu zeskanuj aktualny kod.');
      }
      sess.remoteSet = true;
      await sess.pc.setRemoteDescription({ type: 'answer', sdp: buildSdp(a, sess.localInfo.mid) });
      $('offer-wait').textContent = 'Łączenie…';
      message('Odpowiedź przyjęta, łączenie…', true);
    } catch (e) {
      message(e.message);
    }
  }

  async function startJoin() {
    endSession(null);
    S = newSession('guest');
    show('join');
    message('');
    setStatus('Parowanie…', 'busy');
    $('offer-input').value = '';
    startScan('offer');
  }

  async function acceptOffer(text) {
    const sess = S;
    if (!sess || sess.role !== 'guest' || sess.offerTaken) return;
    scanner.stop();
    let o;
    try {
      o = decodeCode(text, 'O');
    } catch (e) {
      message(e.message);
      $('btn-restart-offer').hidden = false;
      $('scan-offer-hint').textContent = 'Spróbuj ponownie.';
      return;
    }
    sess.offerTaken = true;
    try {
      sess.pc = await createPc(o.stun);
      if (S !== sess) return;
      sess.pc.addEventListener('datachannel', (ev) => {
        if (sess.dc) { ev.channel.close(); return; }
        setupChannel(sess, ev.channel);
      });
      await sess.pc.setRemoteDescription({ type: 'offer', sdp: buildSdp(o, '0') });
      sess.remoteSet = true;
      await sess.pc.setLocalDescription(await sess.pc.createAnswer());
      await waitIce(sess.pc, o.stun);
      if (S !== sess) return;
      sess.localInfo = parseSdp(sess.pc.localDescription.sdp);
      const code = encodeCode('A', sess.localInfo, o.ufrag, o.stun);
      drawQr($('qr-answer'), code);
      $('answer-text').value = code;
      show('answer');
      message('');
      armExpiry(sess, 'Nie nawiązano połączenia w ciągu 10 minut. Zacznij od nowa.');
    } catch (e) {
      endSession('Nie udało się przetworzyć kodu: ' + e.message);
    }
  }

  async function startScan(which) {
    const isOffer = which === 'offer';
    const video = $(isOffer ? 'video-offer' : 'video-answer');
    const hint = $(isOffer ? 'scan-offer-hint' : 'scan-answer-hint');
    if (isOffer) $('btn-restart-offer').hidden = true;
    else $('scan-answer-box').hidden = false;
    hint.textContent = 'Uruchamianie aparatu…';
    try {
      await scanner.start(video, hint, isOffer ? acceptOffer : acceptAnswer);
    } catch (e) {
      const denied = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
      hint.textContent = denied
        ? 'Brak dostępu do aparatu. Zezwól na aparat w ustawieniach strony albo wklej kod jako tekst.'
        : 'Nie można uruchomić aparatu: ' + (e.message || e.name) + '. Możesz wkleić kod jako tekst.';
      if (isOffer) $('btn-restart-offer').hidden = false;
    }
  }

  // ---------- Kanał danych ----------
  function setupChannel(sess, dc) {
    sess.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = LOW_WATER;
    dc.addEventListener('bufferedamountlow', () => wake(sess));
    dc.addEventListener('open', () => onOpen(sess));
    dc.addEventListener('close', () => {
      if (S === sess) endSession('Połączenie zostało zamknięte.');
    });
    dc.addEventListener('message', (ev) => {
      const data = ev.data;
      sess.rx = sess.rx.then(() => (S === sess ? handleMessage(sess, data) : null)).catch((e) => {
        if (S === sess) endSession('Błąd: ' + e.message);
      });
    });
  }

  function send(sess, obj) {
    if (!sess.dc || sess.dc.readyState !== 'open') throw new Error('Kanał zamknięty.');
    sess.dc.send(JSON.stringify(obj));
  }

  function wake(sess) {
    const w = Array.from(sess.waiters);
    sess.waiters.clear();
    for (const r of w) r();
  }
  function waitWake(sess) {
    return new Promise((r) => {
      const done = () => { clearTimeout(t); sess.waiters.delete(done); r(); };
      const t = setTimeout(done, 1000);
      sess.waiters.add(done);
    });
  }

  function fail(text) { throw new Error(text); }

  // ---------- Weryfikacja (SAS z commit–reveal) ----------
  async function onOpen(sess) {
    if (S !== sess) return;
    sess.connected = true;
    sess.timers.forEach(clearTimeout);
    sess.timers = [];
    scanner.stop();
    show('verify');
    message('');
    $('sas').textContent = '… …';
    $('btn-sas-ok').disabled = true;
    $('btn-sas-bad').disabled = true;
    $('verify-status').textContent = 'Ustalanie kodu…';
    setStatus('Weryfikacja', 'busy');
    if (sess.role === 'host') {
      sess.sas.mine = crypto.getRandomValues(new Uint8Array(32));
      send(sess, { t: 'sas-commit', c: hex(await sha256(sess.sas.mine)) });
    }
  }

  function fingerprints(sess) {
    const local = parseSdp(sess.pc.localDescription.sdp).fp;
    const remote = parseSdp(sess.pc.remoteDescription.sdp).fp;
    return sess.role === 'host' ? [local, remote] : [remote, local];
  }

  async function computeSas(sess, nonceHost, nonceGuest) {
    const [fpHost, fpGuest] = fingerprints(sess);
    const data = concat([enc.encode('plikmost-sas-v1|' + fpHost + '|' + fpGuest + '|'), nonceHost, nonceGuest]);
    const h = await sha256(data);
    const num = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
    const code = String(num % 1000000).padStart(6, '0');
    sess.sas.code = code;
    $('sas').textContent = code.slice(0, 3) + ' ' + code.slice(3);
    $('btn-sas-ok').disabled = false;
    $('btn-sas-bad').disabled = false;
    $('verify-status').textContent = 'Jeśli kody są takie same, naciśnij „Kody są identyczne” na obu urządzeniach.';
  }

  const isHex = (v, len) => typeof v === 'string' && v.length === len && /^[0-9a-f]+$/.test(v);

  async function handleSas(sess, m) {
    if (m.t === 'sas-commit') {
      if (sess.role !== 'guest' || sess.sas.commit || !isHex(m.c, 64)) fail('nieprawidłowa weryfikacja');
      sess.sas.commit = m.c;
      sess.sas.mine = crypto.getRandomValues(new Uint8Array(32));
      send(sess, { t: 'sas-nonce', n: hex(sess.sas.mine) });
    } else if (m.t === 'sas-nonce') {
      if (sess.role !== 'host' || !sess.sas.mine || sess.sas.peerNonce || !isHex(m.n, 64)) fail('nieprawidłowa weryfikacja');
      sess.sas.peerNonce = fromHex(m.n);
      send(sess, { t: 'sas-reveal', n: hex(sess.sas.mine) });
      await computeSas(sess, sess.sas.mine, sess.sas.peerNonce);
    } else if (m.t === 'sas-reveal') {
      if (sess.role !== 'guest' || !sess.sas.commit || sess.sas.peerNonce || !isHex(m.n, 64)) fail('nieprawidłowa weryfikacja');
      const n = fromHex(m.n);
      if (hex(await sha256(n)) !== sess.sas.commit) {
        fail('weryfikacja kryptograficzna nie powiodła się – możliwa próba ataku');
      }
      sess.sas.peerNonce = n;
      await computeSas(sess, n, sess.sas.mine);
    } else if (m.t === 'verified') {
      if (sess.verifiedRemote) fail('powtórzone potwierdzenie');
      sess.verifiedRemote = true;
      maybeVerified(sess);
    }
  }

  function confirmSas(ok) {
    const sess = S;
    if (!sess || !sess.sas.code) return;
    if (!ok) {
      try { send(sess, { t: 'bye' }); } catch (_) {}
      endSession('Przerwano: kody się nie zgadzały. Ktoś mógł próbować przechwycić połączenie. Zacznij od nowa, najlepiej skanując kody QR bezpośrednio z ekranu.');
      return;
    }
    if (sess.verifiedLocal) return;
    sess.verifiedLocal = true;
    $('btn-sas-ok').disabled = true;
    $('btn-sas-bad').disabled = true;
    send(sess, { t: 'verified' });
    maybeVerified(sess);
  }

  function maybeVerified(sess) {
    if (!sess.verifiedLocal) {
      $('verify-status').textContent = 'Drugie urządzenie potwierdziło kod. Potwierdź również tutaj.';
      return;
    }
    if (!sess.verifiedRemote) {
      $('verify-status').textContent = 'Czekam na potwierdzenie na drugim urządzeniu…';
      return;
    }
    setStatus('Połączono', 'ok');
    renderLists(sess);
    show('transfer');
    requestWakeLock(sess);
  }

  // ---------- Obsługa wiadomości ----------
  async function handleMessage(sess, data) {
    const verified = sess.verifiedLocal && sess.verifiedRemote;
    if (typeof data !== 'string') {
      if (!verified) fail('dane przed weryfikacją');
      return onBinary(sess, data);
    }
    if (data.length > MAX_CTRL) fail('zbyt duża wiadomość');
    let m;
    try { m = JSON.parse(data); } catch (_) { fail('uszkodzona wiadomość'); }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') fail('uszkodzona wiadomość');
    if (m.t === 'bye') { endSession('Drugie urządzenie zakończyło sesję.'); return; }
    if (m.t.startsWith('sas-') || m.t === 'verified') return handleSas(sess, m);
    if (!verified) fail('wiadomość przed weryfikacją');
    if (m.t !== 'ack' && !isHex(m.id, 32)) fail('nieprawidłowy identyfikator');
    switch (m.t) {
      case 'offer': return onOffer(sess, m);
      case 'accept': return onAccept(sess, m);
      case 'reject': return onReject(sess, m);
      case 'start': return onStart(sess, m);
      case 'end': return onEnd(sess, m);
      case 'done': return onDone(sess, m);
      case 'cancel': return onCancel(sess, m);
      case 'ack': return onAck(sess, m);
      default: fail('nieznana wiadomość');
    }
  }

  // ---------- Lista plików (UI) ----------
  function makeItemEl(item) {
    const li = $('tpl-item').content.firstElementChild.cloneNode(true);
    li.querySelector('.item-name').textContent = item.name;
    li.querySelector('.item-size').textContent = fmtSize(item.size);
    item.el = li;
    item.bar = li.querySelector('progress');
    item.statusEl = li.querySelector('.item-status');
    item.actionsEl = li.querySelector('.item-actions');
    return li;
  }
  function renderLists(sess) {
    for (const [listId, items] of [['list-in', Array.from(sess.inc.values())], ['list-out', sess.out]]) {
      const ul = $(listId);
      ul.textContent = '';
      if (!items.length) {
        const li = document.createElement('li');
        li.className = 'empty';
        li.textContent = 'Brak plików.';
        ul.appendChild(li);
      }
      for (const it of items) ul.appendChild(it.el || makeItemEl(it));
    }
    const pending = Array.from(sess.inc.values()).filter((i) => i.state === 'pending').length;
    $('btn-accept-all').hidden = pending < 2;
  }
  function addButton(item, label, cls, fn) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn small ' + (cls || '');
    b.textContent = label;
    b.addEventListener('click', fn);
    item.actionsEl.appendChild(b);
    return b;
  }
  function setItem(item, status, cls) {
    item.statusEl.textContent = status;
    item.el.classList.toggle('done', cls === 'done');
    item.el.classList.toggle('bad', cls === 'bad');
  }
  function progress(item, bytes, force) {
    const now = performance.now();
    item.samples.push([now, bytes]);
    while (item.samples.length > 2 && now - item.samples[0][0] > 3000) item.samples.shift();
    if (!force && now - item.lastPaint < 200) return;
    item.lastPaint = now;
    const [t0, b0] = item.samples[0];
    const speed = now > t0 ? ((bytes - b0) * 1000) / (now - t0) : 0;
    item.bar.value = item.size ? bytes / item.size : 1;
    setItem(item, fmtSize(bytes) + ' z ' + fmtSize(item.size) + ' • ' + fmtSpeed(speed));
  }

  // ---------- Wysyłanie ----------
  function addFiles(fileList) {
    const sess = S;
    if (!sess || !(sess.verifiedLocal && sess.verifiedRemote)) return;
    for (const file of fileList) {
      const item = {
        id: randomHex(16), file, name: sanitizeName(file.name), size: file.size,
        mime: sanitizeMime(file.type), state: 'pending', sent: 0, acked: 0,
        cancelled: false, samples: [], lastPaint: 0,
      };
      sess.out.push(item);
      makeItemEl(item);
      setItem(item, 'Czeka na akceptację odbiorcy…');
      addButton(item, 'Anuluj', 'danger', () => cancelOut(sess, item));
      try {
        send(sess, { t: 'offer', id: item.id, name: item.name, size: item.size, mime: item.mime });
      } catch (e) {
        endSession('Błąd wysyłania: ' + e.message);
        return;
      }
    }
    renderLists(sess);
  }

  function findOut(sess, id) {
    const it = sess.out.find((i) => i.id === id);
    if (!it) fail('nieznany plik');
    return it;
  }

  function onAccept(sess, m) {
    const it = findOut(sess, m.id);
    if (it.state !== 'pending') return;
    it.state = 'accepted';
    setItem(it, 'Zaakceptowano, w kolejce…');
    pump(sess);
  }
  function onReject(sess, m) {
    const it = findOut(sess, m.id);
    if (it.state !== 'pending') return;
    it.state = 'rejected';
    it.actionsEl.textContent = '';
    setItem(it, 'Odbiorca odrzucił plik.', 'bad');
  }
  function onAck(sess, m) {
    const it = sess.sendingItem;
    if (!it || m.id !== it.id || !Number.isSafeInteger(m.n) || m.n < it.acked || m.n > it.sent) return;
    it.acked = m.n;
    wake(sess);
  }
  function onDone(sess, m) {
    const it = findOut(sess, m.id);
    if (it.state !== 'verifying') return;
    it.actionsEl.textContent = '';
    if (m.ok === true) {
      it.state = 'done';
      it.bar.value = 1;
      setItem(it, 'Wysłano i zweryfikowano (SHA‑256) ✓', 'done');
    } else {
      it.state = 'error';
      setItem(it, 'Odbiorca zgłosił błąd sumy kontrolnej.', 'bad');
    }
  }

  function cancelOut(sess, it) {
    if (['done', 'rejected', 'cancelled', 'error'].includes(it.state)) return;
    it.cancelled = true;
    it.state = 'cancelled';
    it.actionsEl.textContent = '';
    setItem(it, 'Anulowano.', 'bad');
    try { send(sess, { t: 'cancel', id: it.id }); } catch (_) {}
    wake(sess);
  }

  async function pump(sess) {
    if (sess.sendingItem || S !== sess) return;
    const it = sess.out.find((i) => i.state === 'accepted');
    if (!it) return;
    sess.sendingItem = it;
    try {
      await sendFile(sess, it);
    } catch (e) {
      if (S === sess && !it.cancelled) {
        it.state = 'error';
        setItem(it, 'Błąd: ' + e.message, 'bad');
      }
    } finally {
      sess.sendingItem = null;
    }
    if (S === sess) pump(sess);
  }

  async function sendFile(sess, it) {
    const dc = sess.dc;
    const chunkSize = Math.min(CHUNK, (sess.pc.sctp && sess.pc.sctp.maxMessageSize) || CHUNK);
    it.state = 'sending';
    it.samples = [[performance.now(), 0]];
    send(sess, { t: 'start', id: it.id });
    const hashes = [];
    let offset = 0;
    while (offset < it.size) {
      if (it.cancelled || S !== sess) return;
      const block = new Uint8Array(await it.file.slice(offset, Math.min(offset + READ_BLOCK, it.size)).arrayBuffer());
      if (!block.length) fail('nie można odczytać pliku');
      const parts = [];
      for (let o = 0; o < block.length; o += chunkSize) parts.push(block.subarray(o, Math.min(o + chunkSize, block.length)));
      const digests = await Promise.all(parts.map((p) => sha256(p)));
      for (let i = 0; i < parts.length; i++) {
        while (!it.cancelled && S === sess && (dc.bufferedAmount > HIGH_WATER || it.sent - it.acked > WINDOW)) {
          await waitWake(sess);
        }
        if (it.cancelled || S !== sess) return;
        if (dc.readyState !== 'open') fail('kanał zamknięty');
        dc.send(parts[i]);
        hashes.push(digests[i]);
        it.sent += parts[i].length;
        progress(it, it.sent);
      }
      offset += block.length;
    }
    // poczekaj, aż odbiorca przetworzy dane
    while (!it.cancelled && S === sess && it.acked < it.sent) await waitWake(sess);
    if (it.cancelled || S !== sess) return;
    const fileHash = hex(await sha256(concat(hashes)));
    it.state = 'verifying';
    progress(it, it.sent, true);
    setItem(it, 'Weryfikacja sumy kontrolnej…');
    send(sess, { t: 'end', id: it.id, h: fileHash });
  }

  // ---------- Odbieranie ----------
  function onOffer(sess, m) {
    if (sess.inc.has(m.id)) fail('powtórzony identyfikator');
    if (sess.inc.size >= MAX_PENDING_IN) fail('zbyt wiele plików');
    if (typeof m.name !== 'string' || !Number.isSafeInteger(m.size) || m.size < 0) fail('nieprawidłowy opis pliku');
    const item = {
      id: m.id, name: sanitizeName(m.name), size: m.size, mime: sanitizeMime(m.mime),
      state: 'pending', received: 0, ackedAt: 0, hashes: [], sink: null, cancelled: false,
      samples: [], lastPaint: 0, url: null,
    };
    sess.inc.set(item.id, item);
    makeItemEl(item);
    setItem(item, 'Drugie urządzenie chce wysłać ten plik.');
    addButton(item, 'Akceptuj', 'primary', () => acceptIn(sess, item));
    addButton(item, 'Odrzuć', 'danger', () => rejectIn(sess, item));
    renderLists(sess);
    if (document.hidden) message('Nowy plik czeka na akceptację: ' + item.name, true);
  }

  function acceptIn(sess, it) {
    if (it.state !== 'pending' || S !== sess) return;
    it.state = 'accepted';
    it.actionsEl.textContent = '';
    addButton(it, 'Anuluj', 'danger', () => cancelIn(sess, it));
    setItem(it, 'Zaakceptowano, czekam na dane…');
    send(sess, { t: 'accept', id: it.id });
    renderLists(sess);
  }
  function rejectIn(sess, it) {
    if (it.state !== 'pending' || S !== sess) return;
    it.state = 'rejected';
    it.actionsEl.textContent = '';
    setItem(it, 'Odrzucono.', 'bad');
    send(sess, { t: 'reject', id: it.id });
    renderLists(sess);
  }
  function cancelIn(sess, it) {
    if (!['accepted', 'receiving'].includes(it.state)) return;
    it.cancelled = true;
    it.state = 'cancelled';
    it.actionsEl.textContent = '';
    setItem(it, 'Anulowano.', 'bad');
    if (sess.activeIn === it) {
      sess.activeIn = null;
      if (it.sink) it.sink.abort();
    }
    try { send(sess, { t: 'cancel', id: it.id }); } catch (_) {}
  }

  async function onStart(sess, m) {
    const it = sess.inc.get(m.id);
    if (!it) fail('nieznany plik');
    if (it.state === 'cancelled') return;
    if (it.state !== 'accepted' || sess.activeIn) fail('nieoczekiwany początek pliku');
    it.state = 'receiving';
    it.samples = [[performance.now(), 0]];
    it.sink = await createSink(it);
    if (it.cancelled) { it.sink.abort(); return; }
    sess.activeIn = it;
  }

  async function onBinary(sess, buf) {
    const it = sess.activeIn;
    if (!it) return; // resztki anulowanego pliku
    const chunk = new Uint8Array(buf);
    if (chunk.length > CHUNK) fail('zbyt duży fragment');
    if (it.received + chunk.length > it.size) fail('plik większy niż zapowiedziano');
    it.hashes.push(await sha256(chunk));
    await it.sink.write(chunk);
    it.received += chunk.length;
    if (it.received - it.ackedAt >= ACK_EVERY || it.received === it.size) {
      it.ackedAt = it.received;
      send(sess, { t: 'ack', id: it.id, n: it.received });
    }
    progress(it, it.received);
  }

  async function onEnd(sess, m) {
    const it = sess.inc.get(m.id);
    if (!it) fail('nieznany plik');
    if (it.cancelled) return;
    if (sess.activeIn !== it || !isHex(m.h, 64)) fail('nieoczekiwany koniec pliku');
    sess.activeIn = null;
    const ok = it.received === it.size && hex(await sha256(concat(it.hashes))) === m.h;
    it.hashes = [];
    it.actionsEl.textContent = '';
    if (!ok) {
      it.state = 'error';
      it.sink.abort();
      setItem(it, 'Błąd: suma kontrolna się nie zgadza. Plik odrzucony.', 'bad');
      send(sess, { t: 'done', id: it.id, ok: false });
      return;
    }
    const blob = await it.sink.finish(it.mime);
    it.state = 'done';
    it.url = URL.createObjectURL(blob);
    sess.urls.push(it.url);
    it.bar.value = 1;
    setItem(it, 'Odebrano i zweryfikowano (SHA‑256) ✓', 'done');
    addButton(it, 'Zapisz plik', '', () => download(it.url, it.name));
    send(sess, { t: 'done', id: it.id, ok: true });
    download(it.url, it.name);
  }

  function onCancel(sess, m) {
    const out = sess.out.find((i) => i.id === m.id);
    if (out) {
      if (['done', 'rejected', 'cancelled', 'error'].includes(out.state)) return;
      out.cancelled = true;
      out.state = 'cancelled';
      out.actionsEl.textContent = '';
      setItem(out, 'Odbiorca anulował.', 'bad');
      wake(sess);
      return;
    }
    const it = sess.inc.get(m.id);
    if (!it || ['done', 'rejected', 'cancelled', 'error'].includes(it.state)) return;
    it.cancelled = true;
    it.state = 'cancelled';
    it.actionsEl.textContent = '';
    setItem(it, 'Nadawca anulował.', 'bad');
    if (sess.activeIn === it) {
      sess.activeIn = null;
      if (it.sink) it.sink.abort();
    }
    renderLists(sess);
  }

  function download(url, name) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // Zapis odbieranych danych: OPFS (dysk, prywatny dla strony) albo pamięć.
  // Każda karta ma własny katalog; przy starcie usuwamy katalogi kart, które już nie działają.
  const OPFS_DIR = 'odbior';
  const TAB_ID = randomHex(8);
  const LOCK_PREFIX = 'plikmost-karta-';
  async function tabDir() {
    const root = await navigator.storage.getDirectory();
    const base = await root.getDirectoryHandle(OPFS_DIR, { create: true });
    return base.getDirectoryHandle(TAB_ID, { create: true });
  }
  async function createSink(item) {
    try {
      if (navigator.storage && navigator.storage.getDirectory) {
        const dir = await tabDir();
        const fh = await dir.getFileHandle(item.id, { create: true });
        if (typeof fh.createWritable === 'function') {
          const w = await fh.createWritable();
          return batchedSink(
            (blob) => w.write(blob),
            async (mime) => { await w.close(); const f = await fh.getFile(); return f.slice(0, f.size, mime); },
            async () => { try { await w.abort(); } catch (_) {} try { await dir.removeEntry(item.id); } catch (_) {} },
          );
        }
      }
    } catch (_) { /* brak OPFS – pamięć */ }
    const blobs = [];
    return batchedSink(
      async (blob) => { blobs.push(blob); },
      async (mime) => new Blob(blobs, { type: mime }),
      async () => { blobs.length = 0; },
    );
  }
  function batchedSink(writeBlob, finish, abort) {
    let parts = [];
    let size = 0;
    let dead = false;
    const flush = async () => {
      if (!parts.length) return;
      const b = new Blob(parts);
      parts = [];
      size = 0;
      await writeBlob(b);
    };
    return {
      async write(chunk) {
        if (dead) return;
        parts.push(chunk);
        size += chunk.length;
        if (size >= SINK_BATCH) await flush();
      },
      async finish(mime) { await flush(); return finish(mime); },
      abort() { dead = true; parts = []; abort(); },
    };
  }
  async function cleanupOpfs() {
    try {
      if (!navigator.storage || !navigator.storage.getDirectory) return;
      let held = null;
      if (navigator.locks) {
        await new Promise((acquired) => {
          navigator.locks.request(LOCK_PREFIX + TAB_ID, () => { acquired(); return new Promise(() => {}); });
        });
        held = new Set((await navigator.locks.query()).held.map((l) => l.name));
      }
      const root = await navigator.storage.getDirectory();
      const base = await root.getDirectoryHandle(OPFS_DIR, { create: true });
      const names = [];
      for await (const name of base.keys()) names.push(name);
      for (const name of names) {
        if (name === TAB_ID || (held && held.has(LOCK_PREFIX + name))) continue;
        await base.removeEntry(name, { recursive: true }).catch(() => {});
      }
    } catch (_) { /* nic do sprzątania */ }
  }

  // ---------- Koniec sesji ----------
  function endSession(reason) {
    const sess = S;
    scanner.stop();
    if (sess && !sess.closed) {
      sess.closed = true;
      S = null;
      sess.timers.forEach(clearTimeout);
      wake(sess);
      if (sess.activeIn && sess.activeIn.sink) sess.activeIn.sink.abort();
      try { if (sess.dc) sess.dc.close(); } catch (_) {}
      try { if (sess.pc) sess.pc.close(); } catch (_) {}
      if (sess.wakeLock) sess.wakeLock.release().catch(() => {});
      const urls = sess.urls;
      setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 120000);
    }
    S = null;
    if (reason !== null) {
      show('start');
      setStatus('Brak połączenia');
      if (reason) message(reason);
    }
  }

  async function requestWakeLock(sess) {
    try {
      if (!('wakeLock' in navigator) || document.hidden) return;
      const lock = await navigator.wakeLock.request('screen');
      sess.wakeLock = lock;
      lock.addEventListener('release', () => { if (sess.wakeLock === lock) sess.wakeLock = null; });
    } catch (_) { /* opcjonalne */ }
  }

  function busy() {
    const s = S;
    if (!s || !s.connected) return false;
    return !!s.sendingItem || !!s.activeIn;
  }

  // ---------- Zdarzenia UI ----------
  function copyFrom(id) {
    const ta = $(id);
    const done = () => message('Skopiowano do schowka.', true);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(ta.value).then(done, () => { ta.select(); document.execCommand('copy'); done(); });
    } else {
      ta.select();
      document.execCommand('copy');
      done();
    }
  }

  function init() {
    if (!window.isSecureContext || !window.crypto || !crypto.subtle || !window.RTCPeerConnection) {
      message('Ta strona wymaga bezpiecznego połączenia (HTTPS) i nowoczesnej przeglądarki z WebRTC. Otwórz ją przez https:// (np. GitHub Pages).');
      $('btn-host').disabled = true;
      $('btn-join').disabled = true;
      return;
    }
    cleanupOpfs();

    $('btn-host').addEventListener('click', startHost);
    $('btn-join').addEventListener('click', startJoin);
    for (const b of document.querySelectorAll('.js-cancel')) {
      b.addEventListener('click', () => { endSession(''); message(''); });
    }
    $('btn-copy-offer').addEventListener('click', () => copyFrom('offer-text'));
    $('btn-copy-answer').addEventListener('click', () => copyFrom('answer-text'));
    $('btn-scan-answer').addEventListener('click', () => startScan('answer'));
    $('btn-stop-answer').addEventListener('click', () => { scanner.stop(); $('scan-answer-box').hidden = true; });
    $('btn-restart-offer').addEventListener('click', () => startScan('offer'));
    $('btn-paste-answer').addEventListener('click', () => acceptAnswer($('answer-input').value));
    $('btn-paste-offer').addEventListener('click', () => acceptOffer($('offer-input').value));
    $('btn-sas-ok').addEventListener('click', () => confirmSas(true));
    $('btn-sas-bad').addEventListener('click', () => confirmSas(false));
    $('btn-disconnect').addEventListener('click', () => {
      if (busy() && !confirm('Trwa przesyłanie. Na pewno rozłączyć?')) return;
      const s = S;
      try { if (s) send(s, { t: 'bye' }); } catch (_) {}
      setTimeout(() => endSession('Rozłączono.'), 50);
    });
    $('btn-accept-all').addEventListener('click', () => {
      const s = S;
      if (!s) return;
      for (const it of s.inc.values()) if (it.state === 'pending') acceptIn(s, it);
    });

    const input = $('file-input');
    input.addEventListener('change', () => {
      if (input.files && input.files.length) addFiles(Array.from(input.files));
      input.value = '';
    });

    const dz = $('dropzone');
    const isTransfer = () => !$('screen-transfer').hidden;
    document.addEventListener('dragover', (e) => {
      e.preventDefault();
      if (isTransfer()) dz.classList.add('over');
    });
    document.addEventListener('dragleave', (e) => {
      if (!e.relatedTarget) dz.classList.remove('over');
    });
    document.addEventListener('drop', (e) => {
      e.preventDefault();
      dz.classList.remove('over');
      if (!isTransfer() || !e.dataTransfer) return;
      const files = Array.from(e.dataTransfer.files || []).filter((f) => f.size > 0 || f.type);
      if (files.length) addFiles(files);
    });

    window.addEventListener('beforeunload', (e) => {
      if (busy()) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('pagehide', () => endSession(null));
    document.addEventListener('visibilitychange', () => {
      const s = S;
      if (s && !document.hidden && s.verifiedLocal && s.verifiedRemote && !s.wakeLock) requestWakeLock(s);
    });

    if ('serviceWorker' in navigator) {
      // Trusted Types: jedyna dozwolona polityka przepuszcza wyłącznie adres naszego service workera.
      let swUrl = 'sw.js';
      if (window.trustedTypes && window.trustedTypes.createPolicy) {
        const policy = window.trustedTypes.createPolicy('plikmost', {
          createScriptURL: (u) => { if (u !== 'sw.js') throw new TypeError('niedozwolony URL'); return u; },
        });
        swUrl = policy.createScriptURL('sw.js');
      }
      navigator.serviceWorker.register(swUrl).catch(() => {});
    }
  }

  init();
})();
