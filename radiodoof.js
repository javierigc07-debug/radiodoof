/* DJ Doof: la app de RadioDoof. Le habla solo a servidor.py de dj-doof (no a Jarvis), así que reiniciar Jarvis no corta la radio.

   El reproductor viene de la sección Radio de DoofApp (static/radio.js), con lo aprendido allí:
   · 17 nov 2026: Chrome en Android se queda mudo sin disparar 'error' cuando el túnel corta. Se vigila que el audio avance y se
     reintenta sin tope mientras Javier quiera escuchar.
   · 17 nov 2026: con la app oculta, la pantalla de bloqueo cambia de canción justo a tiempo (fin_estimado + siguiente) y el estado se
     recarga cada 45 s.
   · Un salto hecho en otro lado (DoofApp, Telegram) cambia la marca `salto`: se vuelve a conectar para no oír los 30 s viejos. */

(() => {
  'use strict';

  const REPO = 'javierigc07-debug/radiodoof';
  const URL_DIRECCION = `https://api.github.com/repos/${REPO}/contents/tunel.json?ref=tunel`;
  const PATRON_TUNEL = /^https:\/\/([a-z0-9-]+\.trycloudflare\.com|35-229-76-8\.sslip\.io)$/;  // el servidor de Google Cloud desde el 21 nov 2026
  const SERVIDOR = 'https://35-229-76-8.sslip.io';
  const ES_REMOTO =location.hostname.endsWith('.github.io');
  const REFRESCO_VISIBLE_MS = 10000;
  const REFRESCO_OCULTO_MS = 45000;
  const ESPERA_MAX_REINTENTO_MS = 10000;
  const SILENCIO_MAX_MS = 10000;
  const CONECTANDO_MAX_MS = 20000;
  const ICONO = new URL('iconos/icono-512.png', location.href).href;

  const S = {
    token: guardado('doof_token'),          // el mismo que DoofApp: misma página de GitHub, mismo almacenamiento
    base: ES_REMOTO ? guardado('radiodoof_base') : '',
    datos: null,
    quiereSonar: false,
    cargando: false,
    intento: 0,
    reintentos: 0,
    reconexion: 0,
    conectandoDesde: 0,
    ultimoTiempo: -1,
    ultimoAvance: 0,
    saltoVisto: null,
    ahorro: guardado('doof_radio_ahorro') === '1',
    relojCambio: 0,
    relojEstado: 0,
    relojOffline: 0,
    conectadoPC: false,
    modoOffline: false,
    offlineLocal: null,
    offlineLocales: [],
    offlineRemoto: null,
    offlineRemotos: [],
    offlineBlobUrl: '',
    offlineCapIdx: -1,
    offlineDescargando: false,
    offlineProgreso: '',
    offlineUltimoGuardado: 0,
    offlineTerminado: false,
  };
  const audio = new Audio();
  audio.preload = 'none';
  const DB = window.DoofOfflineDB || null;
  const OFFLINE_REVISAR_MS = 10 * 60 * 1000;
  const OFFLINE_FIN_RATIO = 0.95;

  const $ = (id) => document.getElementById(id);
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const minSeg = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const I = {
    play: '<svg viewBox="0 0 24 24"><path d="M7 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L8.5 4.64A1 1 0 0 0 7 5.5z"/></svg>',
    pausa: '<svg viewBox="0 0 24 24"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>',
  };

  function guardado(clave) { try { return localStorage.getItem(clave) || ''; } catch (e) { return ''; } }
  function guardar(clave, valor) { try { if (valor) localStorage.setItem(clave, valor); else localStorage.removeItem(clave); } catch (e) { /* dura la sesión */ } }

  // ---------------------------------------------------------------- encontrar la PC
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  // AES-GCM con una clave del token: si abre, la dirección la publicó quien tiene el token (tunel.py), aunque el repo sea público.
  async function abrirSobre(sobre) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(S.token), 'PBKDF2', false, ['deriveKey']);
    const clave = await crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(sobre.sal), iterations: sobre.iteraciones },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const claro = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(sobre.iv) }, clave, b64(sobre.cifrado));
    const datos = JSON.parse(new TextDecoder().decode(claro));
    if (!PATRON_TUNEL.test(datos.url)) throw new Error('dirección inválida');
    return datos.url;
  }

  async function leerDireccion() {
    const r = await fetch(`${URL_DIRECCION}&_=${Date.now()}`, { headers: { Accept: 'application/vnd.github.raw' }, cache: 'no-store', referrerPolicy: 'no-referrer' });
    if (!r.ok) throw new Error('GitHub respondió ' + r.status);
    return abrirSobre(await r.json());
  }

  function sobreDelEnlace() {
    const m = location.hash.match(/^#s=(.+)$/);
    if (!m) return null;
    history.replaceState(null, '', location.pathname);
    try { return JSON.parse(atob(decodeURIComponent(m[1]).replace(/-/g, '+').replace(/_/g, '/'))); } catch (e) { return null; }
  }

  async function salud(base) {
    try {
      const r = await fetch(base + '/api/salud', { headers: { 'X-Doof-Token': S.token }, cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      return d.app === 'radiodoof' ? d : null;
    } catch (e) { return null; }
  }

  async function encontrarPC() {
    if (!ES_REMOTO) return true;
    const sobre = sobreDelEnlace();
    if (sobre) { try { S.base = await abrirSobre(sobre); guardar('radiodoof_base', S.base); } catch (e) { /* sigue con lo publicado */ } }
    if (S.base && await salud(S.base)) return true;
    // La radio vive en el servidor de Google Cloud con dirección fija: se prueba directo, sin gastar lecturas de GitHub (60/hora).
    if (S.base !== SERVIDOR && await salud(SERVIDOR)) { S.base = SERVIDOR; guardar('radiodoof_base', SERVIDOR); return true; }
    try {
      const url = await leerDireccion();
      if (await salud(url)) { S.base = url; guardar('radiodoof_base', url); return true; }
    } catch (e) {
      if (e.name === 'OperationError') { entrar('Ese token no abre la dirección de RadioDoof.'); return false; }
    }
    return false;
  }

  async function api(ruta, opciones = {}, ms = 20000) {
    const r = await fetch(S.base + '/api' + ruta, {
      ...opciones, cache: 'no-store', signal: AbortSignal.timeout(ms),
      headers: { 'X-Doof-Token': S.token, ...(opciones.body ? { 'Content-Type': 'application/json' } : {}), ...(opciones.headers || {}) },
    });
    const d = await r.json().catch(() => ({}));
    if (r.status === 401) { entrar('Ese token ya no sirve.'); throw new Error('no autorizado'); }
    if (!r.ok) throw new Error(d.error || 'error ' + r.status);
    return d;
  }

  // ---------------------------------------------------------------- estado
  async function cargar() {
    clearTimeout(S.relojEstado);
    if (S.modoOffline) return;
    try {
      const d = await api('/estado');
      S.conectadoPC = true;
      const antes = S.datos;
      S.datos = d;
      avisoRed('');
      // Un salto hecho en otro lado: lo que este <audio> bajó es de la canción vieja.
      if (antes && d.salto && d.salto !== antes.salto && d.salto !== S.saltoVisto) {
        S.saltoVisto = d.salto;
        if (S.quiereSonar && !S.cargando) { S.reintentos = 0; conectar(); }
      }
      pintar();
      sesionMedia();
    } catch (e) {
      if (e.message !== 'no autorizado') {
        avisoRed('Sin conexión con la PC: sigo intentando…');
        if (ES_REMOTO && !(await salud(S.base))) await encontrarPC();
      }
    }
    if (!S.modoOffline) {
      S.relojEstado = setTimeout(cargar, document.hidden ? REFRESCO_OCULTO_MS : REFRESCO_VISIBLE_MS);
    }
  }

  function avisoRed(texto) {
    $('estado-red').textContent = texto;      // la línea tiene su alto reservado: vacía o no, no mueve nada
  }

  // ---------------------------------------------------------------- escuchar
  async function conectar() {
    const intento = ++S.intento;
    const vigente = () => intento === S.intento && S.quiereSonar;
    S.cargando = true;
    S.conectandoDesde = Date.now();
    pintarPlay();
    try {
      const pase = await api('/pase', { method: 'POST', body: JSON.stringify({ baja: S.ahorro }) });
      if (!vigente()) return;
      audio.src = S.base + pase.ruta;
      await audio.play();
    } catch (e) {
      if (!vigente()) return;
      if (e && e.name === 'NotAllowedError') { S.quiereSonar = false; }      // Android bloquea el play() sin un toque: que lo dé Javier
      else { S.cargando = false; reconectar(); }
    } finally {
      if (vigente()) S.cargando = false;
      pintarPlay();
      sesionMedia();
    }
  }

  function cancelarReconexion() { clearTimeout(S.reconexion); S.reconexion = 0; }

  function reconectar(inmediato) {
    if (!S.quiereSonar) return;
    if (S.reconexion) { if (!inmediato) return; cancelarReconexion(); }
    S.reintentos += 1;
    if (S.reintentos > 3) avisoRed('Se cortó el audio: sigo intentando…');
    const espera = inmediato ? 0 : Math.min(1500 * S.reintentos, ESPERA_MAX_REINTENTO_MS);
    S.reconexion = setTimeout(() => { S.reconexion = 0; if (S.quiereSonar) conectar(); }, espera);
  }

  function play() {
    if (S.modoOffline) {
      S.quiereSonar = true;
      audio.play().catch((e) => {
        if (e && e.name === 'NotAllowedError') S.quiereSonar = false;
        pintarPlay();
      });
      pintarPlay();
      return;
    }
    S.quiereSonar = true; S.reintentos = 0; cancelarReconexion(); conectar();
  }

  // Una emisión pausada un rato ya no tiene conexión del otro lado: reanudar es volver a conectar, al vivo.
  // En modo offline se pausa el Blob local sin soltarlo para reanudar en el segundo exacto.
  function pausa() {
    S.quiereSonar = false;
    S.intento += 1;
    cancelarReconexion();
    audio.pause();
    if (S.modoOffline) {
      guardarPosicionOffline(true);
    } else {
      audio.removeAttribute('src');
      audio.load();
    }
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    pintarPlay();
  }

  async function saltar() {
    if (S.modoOffline) { saltarCapituloOffline(1); return; }
    const b = $('b-saltar');
    b.disabled = true;
    try {
      const d = await api('/saltar', { method: 'POST', body: '{}' });
      if (d && d.salto) S.saltoVisto = d.salto;
      if (S.quiereSonar) { S.reintentos = 0; conectar(); }
      cargar();
    } catch (e) { cabinaRespuesta('No pude saltar: ' + e.message, true); }
    finally { b.disabled = false; }
  }

  audio.addEventListener('error', () => { if (!S.modoOffline && S.quiereSonar && !S.cargando) reconectar(); });
  audio.addEventListener('ended', () => {
    if (S.modoOffline) { completarYBorrarOffline(); return; }
    if (S.quiereSonar) reconectar();
  });
  audio.addEventListener('playing', () => {
    S.reintentos = 0; S.ultimoAvance = Date.now();
    avisoRed('');
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
    pintarPlay();
  });
  audio.addEventListener('timeupdate', () => { if (S.modoOffline) actualizarOfflineEnTiempo(); });

  // El vigilante: sonando sin avanzar, o conectando demasiado, es un stream muerto que no avisó.
  setInterval(() => {
    const ahora = Date.now();
    if (S.modoOffline || !S.quiereSonar || S.reconexion) { S.ultimoAvance = ahora; return; }
    if (S.cargando) {
      if (ahora - S.conectandoDesde > CONECTANDO_MAX_MS) { S.intento += 1; S.cargando = false; reconectar(true); }
      return;
    }
    if (audio.paused) { S.ultimoAvance = ahora; return; }       // lo pausó el sistema (una llamada)
    if (audio.currentTime !== S.ultimoTiempo) { S.ultimoTiempo = audio.currentTime; S.ultimoAvance = ahora; return; }
    if (ahora - S.ultimoAvance > SILENCIO_MAX_MS) { S.ultimoAvance = ahora; reconectar(true); }
  }, 3000);
  window.addEventListener('online', () => {
    if (S.modoOffline) return;
    if (S.quiereSonar) reconectar(true);
    revisarOffline();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || S.modoOffline) return;
    cargar();
    if (S.quiereSonar && !S.cargando && !audio.paused && audio.readyState < 3) reconectar(true);
  });

  // ---------------------------------------------------------------- pantalla de bloqueo
  function sesionMedia(forzada) {
    if (!('mediaSession' in navigator) || !S.datos) return;
    const d = S.datos;
    const c = forzada || { titulo: d.titulo, artista: d.artista, portada: d.portada };
    const arte = c.portada ? S.base + c.portada : ICONO;
    const clave = [c.titulo, c.artista, arte, d.programa].join('|');
    if (clave !== S.claveMedia) {        // reescribirla cada 10 s con lo mismo hacía parpadear la pantalla de bloqueo
      S.claveMedia = clave;
      try {
        navigator.mediaSession.metadata = new MediaMetadata({
          title: c.titulo || 'RadioDoof',
          artist: c.artista ? `${c.artista} · RadioDoof` : 'RadioDoof',
          album: d.programa ? '🎙 ' + d.programa : 'DJ Doof',
          artwork: [{ src: arte, sizes: '512x512', type: arte === ICONO ? 'image/png' : 'image/jpeg' }],
        });
      } catch (e) { /* navegador sin MediaMetadata */ }
    }
    programarCambio();
  }

  // Con la app oculta, a la hora en que termina la canción la pantalla de bloqueo ya muestra la siguiente; después se confirma.
  function programarCambio() {
    clearTimeout(S.relojCambio);
    const d = S.datos;
    if (!d || !d.fin_estimado) return;
    const ms = d.fin_estimado * 1000 - Date.now() + 1200;
    if (ms <= 0 || ms > 20 * 60 * 1000) return;
    S.relojCambio = setTimeout(() => {
      if (!S.quiereSonar) return;
      const sig = S.datos && S.datos.siguiente;
      if (sig) sesionMedia({ titulo: sig.titulo, artista: sig.artista, portada: sig.portada });
      cargar();
    }, ms);
  }

  if ('mediaSession' in navigator) {
    const accion = (n, fn) => { try { navigator.mediaSession.setActionHandler(n, fn); } catch (e) { /* no soportada */ } };
    accion('play', play);
    accion('pause', pausa);
    accion('stop', pausa);
    accion('nexttrack', saltar);
    accion('previoustrack', () => { if (S.modoOffline) saltarCapituloOffline(-1); });
  }

  // ---------------------------------------------------------------- pintar
  function pintarPlay() {
    const b = $('b-play');
    const sonando = S.quiereSonar && !audio.paused && !S.cargando;
    b.innerHTML = S.quiereSonar ? I.pausa : I.play;
    b.setAttribute('aria-label', S.quiereSonar ? 'Pausar' : 'Escuchar');
    b.classList.toggle('cargando', S.quiereSonar && S.cargando);
    $('radio').classList.toggle('sonando', sonando);
    const alAire = $('al-aire');
    alAire.classList.toggle('offline', S.modoOffline);
    alAire.innerHTML = S.modoOffline ? '<b></b> OFFLINE' : '<b></b> AL AIRE';
    alAire.hidden = S.modoOffline ? false : !sonando;
  }

  function pintar() {
    const d = S.datos;
    if (!d) return;
    $('voz').classList.toggle('oculto', !d.bumper);
    $('titulo').textContent = d.titulo || 'RadioDoof';
    const extra = d.programa ? `🎙 ${esc(d.programa)}` : d.pedido ? `a pedido: ${esc(d.pedido)}` : d.familia ? esc(d.familia) : '';
    $('artista').innerHTML = esc(d.artista || '') + (extra ? ` · <em>${extra}</em>` : '');
    $('sigue').innerHTML = d.siguiente ? `Sigue: <b>${esc(d.siguiente.titulo)}</b> · ${esc(d.siguiente.artista)}` : 'Tu música, mezclada por Doof';
    const m = d.voz_saldo;
    const saldo = $('saldo');
    saldo.textContent = m ? `🎙 Voz: ${m.saldo.toFixed(2)} · ~${m.especiales} especiales` : '';
    saldo.classList.toggle('bajo', !!m && m.saldo < 0.15);
    ponerPortada(d.portada);
    if (d.siguiente && d.siguiente.portada) new Image().src = S.base + d.siguiente.portada;     // que la próxima ya esté bajada
    moverBarra();
  }

  // La portada del disco que suena (viene dentro del MP3, achicada en la PC). Se baja aparte y entra con un fundido: sin saltos.
  function ponerPortada(ruta) {
    const url = ruta ? S.base + ruta : ICONO;
    if (S.portada === url) return;
    S.portada = url;
    const img = $('portada');
    const nueva = new Image();
    nueva.onload = () => {
      if (S.portada !== url) return;
      img.classList.add('cambiando');
      setTimeout(() => { img.src = url; img.classList.remove('cambiando'); }, 350);
    };
    nueva.onerror = () => { if (S.portada === url) img.src = ICONO; };
    nueva.src = url;
  }

  function moverBarra() {
    if (S.modoOffline) { moverBarraOffline(); return; }
    const d = S.datos;
    const caja = $('progreso');
    const sin = !d || !d.fin_estimado || !d.duracion || d.bumper;
    caja.classList.toggle('oculto', sin);
    if (sin) return;
    const queda = d.fin_estimado - Date.now() / 1000;
    $('progreso-barra').style.transform = `scaleX(${Math.min(1, Math.max(0, 1 - queda / d.duracion))})`;
    $('progreso-texto').textContent = queda > 0 ? `${minSeg(d.duracion - queda)} / ${minSeg(d.duracion)}` : 'terminando…';
  }
  setInterval(() => { if (!document.hidden) moverBarra(); }, 1000);

  // ---------------------------------------------------------------- offline (De regreso sin datos ni batería)
  function esWifi() {
    const c = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (!c) return true;
    if (c.saveData) return false;
    if (c.type) return c.type === 'wifi' || c.type === 'ethernet';
    return true;
  }

  function blobADataUrl(blob) {
    return new Promise((resolve) => {
      const fr = new FileReader();
      fr.onloadend = () => resolve(typeof fr.result === 'string' ? fr.result : '');
      fr.onerror = () => resolve('');
      fr.readAsDataURL(blob);
    });
  }

  async function descargarPortadas(capitulos) {
    const portadas = {};
    const vistos = new Set();
    for (const cap of capitulos || []) {
      if (!cap.cancion_id || !cap.portada || vistos.has(cap.cancion_id)) continue;
      vistos.add(cap.cancion_id);
      try {
        const r = await fetch(S.base + cap.portada, { cache: 'force-cache', signal: AbortSignal.timeout(15000) });
        if (r.ok) {
          const dataUrl = await blobADataUrl(await r.blob());
          if (dataUrl) portadas[cap.cancion_id] = dataUrl;
        }
      } catch (e) { /* portada opcional */ }
    }
    return portadas;
  }

  function etiquetaCortaOffline(p) {
    const n = (p && p.nombre) || 'De regreso';
    return n.replace(/^De regreso:\s*/i, '') || n;
  }

  const CLAVE_ESCUCHADOS_PEND = 'djdoof_offline_escuchados';

  function leerEscuchadosPendientes() {
    try {
      const arr = JSON.parse(localStorage.getItem(CLAVE_ESCUCHADOS_PEND) || '[]');
      return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : [];
    } catch (e) { return []; }
  }

  function guardarEscuchadosPendientes(ids) {
    try {
      const unicos = Array.from(new Set(ids)).slice(-20);
      if (unicos.length) localStorage.setItem(CLAVE_ESCUCHADOS_PEND, JSON.stringify(unicos));
      else localStorage.removeItem(CLAVE_ESCUCHADOS_PEND);
    } catch (e) { /* storage opcional */ }
  }

  function encolarEscuchadoOffline(id) {
    if (!id) return;
    const pend = leerEscuchadosPendientes();
    if (!pend.includes(id)) guardarEscuchadosPendientes([...pend, id]);
  }

  async function sincronizarEscuchadosOffline() {
    if (!S.conectadoPC || !navigator.onLine) return;
    const pend = leerEscuchadosPendientes();
    if (!pend.length) return;
    const restantes = [];
    for (const id of pend) {
      try {
        const r = await fetch(S.base + `/api/offline/regreso/${encodeURIComponent(id)}/escuchado`, {
          method: 'POST',
          headers: { 'X-Doof-Token': S.token, 'Content-Type': 'application/json' },
          body: '{}',
          signal: AbortSignal.timeout(10000),
        });
        if (!r.ok && r.status !== 404) restantes.push(id);
      } catch (e) {
        restantes.push(id);
      }
    }
    guardarEscuchadosPendientes(restantes);
  }

  function pendientesRemotos() {
    const localesIds = new Set((S.offlineLocales || []).map((p) => p.id));
    const escuchadosIds = new Set(leerEscuchadosPendientes());
    return (S.offlineRemotos || []).filter((r) => r && r.id && !localesIds.has(r.id) && !escuchadosIds.has(r.id));
  }

  async function descargarOffline(meta) {
    if (!DB || S.offlineDescargando || !meta || !meta.audio) return;
    S.offlineDescargando = true;
    const corto = etiquetaCortaOffline(meta);
    S.offlineProgreso = `Descargando ${corto}…`;
    pintarBarraOffline();
    try {
      const r = await fetch(S.base + meta.audio, {
        headers: { 'X-Doof-Token': S.token },
        cache: 'no-store',
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const total = Number(r.headers.get('Content-Length')) || Number(meta.bytes) || 0;
      let blob;
      if (r.body && r.body.getReader) {
        const reader = r.body.getReader();
        const trozos = [];
        let bajado = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          trozos.push(value);
          bajado += value.byteLength;
          if (total > 0) {
            const pct = Math.min(99, Math.round((bajado / total) * 100));
            S.offlineProgreso = `Descargando ${corto}… ${pct}%`;
            pintarBarraOffline();
          }
        }
        blob = new Blob(trozos, { type: 'audio/ogg' });
      } else {
        blob = await r.blob();
      }
      S.offlineProgreso = 'Guardando portadas…';
      pintarBarraOffline();
      const portadas = await descargarPortadas(meta.capitulos);
      const guardadoProg = await DB.guardarPrograma(meta, blob, portadas);
      S.offlineLocales = await DB.obtenerProgramas();
      if (!S.modoOffline) S.offlineLocal = guardadoProg;
      S.offlineRemoto = pendientesRemotos()[0] || null;
      S.offlineProgreso = '';
    } catch (e) {
      S.offlineProgreso = '';
      avisoRed('No pude descargar De regreso: ' + e.message);
    } finally {
      S.offlineDescargando = false;
      pintarBarraOffline();
      const sig = pendientesRemotos()[0];
      if (sig && esWifi() && !S.modoOffline && S.conectadoPC) {
        descargarOffline(sig);
      }
    }
  }

  async function revisarOffline() {
    clearTimeout(S.relojOffline);
    if (!DB || S.modoOffline || !S.conectadoPC) return;
    try {
      await sincronizarEscuchadosOffline();
      const d = await api('/offline/regreso', {}, 12000);
      if (d && Array.isArray(d.paquetes)) S.offlineRemotos = d.paquetes;
      else if (d && d.disponible) S.offlineRemotos = [d];
      else S.offlineRemotos = [];
      const faltantes = pendientesRemotos();
      S.offlineRemoto = faltantes[0] || null;
      if (S.offlineRemoto && esWifi() && !S.offlineDescargando) {
        descargarOffline(S.offlineRemoto);
      }
    } catch (e) { /* sin red o servidor ocupado */ }
    pintarBarraOffline();
    if (!S.modoOffline) S.relojOffline = setTimeout(revisarOffline, OFFLINE_REVISAR_MS);
  }

  function pintarListaOffline() {
    const lista = $('offline-lista');
    if (!lista) return;
    const locales = S.offlineLocales || [];
    const faltantes = S.modoOffline ? [] : pendientesRemotos();
    const total = locales.length + faltantes.length;
    if (total < 2) {
      lista.hidden = true;
      lista.innerHTML = '';
      return;
    }
    const selId = S.offlineLocal ? S.offlineLocal.id : '';
    const chips = [];
    for (const p of locales) {
      const sel = p.id === selId ? ' seleccionado' : '';
      chips.push(`<button type="button" class="offline-chip${sel}" data-offline-local="${esc(p.id)}">✓ ${esc(etiquetaCortaOffline(p))}</button>`);
    }
    for (const r of faltantes) {
      chips.push(`<button type="button" class="offline-chip remoto" data-offline-remoto="${esc(r.id)}">📥 ${esc(etiquetaCortaOffline(r))}</button>`);
    }
    lista.innerHTML = chips.join('');
    lista.hidden = false;
  }

  function pintarBarraOffline() {
    pintarListaOffline();
    const barra = $('offline-barra');
    const texto = $('offline-texto');
    const btn = $('offline-accion');
    if (!barra) return;
    barra.classList.toggle('activo', S.modoOffline);
    if (S.modoOffline && S.offlineLocal) {
      barra.hidden = false;
      texto.textContent = `📥 ${S.offlineLocal.nombre || 'De regreso'} · sin datos`;
      btn.textContent = 'Volver al vivo';
      btn.disabled = false;
      return;
    }
    if (S.offlineDescargando) {
      barra.hidden = false;
      texto.textContent = S.offlineProgreso || 'Descargando De regreso…';
      btn.textContent = '…';
      btn.disabled = true;
      return;
    }
    if (S.offlineLocal) {
      barra.hidden = false;
      const mins = Math.max(1, Math.round((S.offlineLocal.duracion || 0) / 60));
      texto.textContent = `✓ ${S.offlineLocal.nombre || 'De regreso'} (${mins} min)`;
      btn.textContent = 'Escuchar offline';
      btn.disabled = false;
      return;
    }
    if (S.offlineRemoto) {
      barra.hidden = false;
      const mb = ((S.offlineRemoto.bytes || 0) / (1024 * 1024)).toFixed(1);
      texto.textContent = `📥 ${S.offlineRemoto.nombre || 'De regreso'} (${mb} MB)`;
      btn.textContent = 'Descargar';
      btn.disabled = false;
      return;
    }
    barra.hidden = true;
  }

  function capituloEn(prog, t) {
    const caps = (prog && prog.capitulos) || [];
    if (!caps.length) return -1;
    for (let i = 0; i < caps.length; i++) {
      if (t >= caps[i].inicio && t < caps[i].fin) return i;
    }
    return t < caps[0].inicio ? 0 : caps.length - 1;
  }

  function ponerPortadaDirecta(url) {
    const finalUrl = url || ICONO;
    if (S.portada === finalUrl) return;
    S.portada = finalUrl;
    $('portada').src = finalUrl;
  }

  function moverBarraOffline() {
    const prog = S.offlineLocal;
    const caja = $('progreso');
    if (!prog || !prog.capitulos || !prog.capitulos.length) { caja.classList.add('oculto'); return; }
    const idx = S.offlineCapIdx >= 0 ? S.offlineCapIdx : capituloEn(prog, audio.currentTime || 0);
    const cap = prog.capitulos[idx];
    if (!cap) { caja.classList.add('oculto'); return; }
    const dur = Math.max(1, cap.fin - cap.inicio);
    const t = Math.max(0, Math.min(dur, (audio.currentTime || 0) - cap.inicio));
    caja.classList.remove('oculto');
    $('progreso-barra').style.transform = `scaleX(${Math.min(1, Math.max(0, t / dur))})`;
    $('progreso-texto').textContent = `${minSeg(t)} / ${minSeg(dur)}`;
  }

  function pintarOffline(forzarMedia) {
    const prog = S.offlineLocal;
    if (!prog) return;
    const t = audio.currentTime || prog.posicion || 0;
    const idx = capituloEn(prog, t);
    const cap = prog.capitulos[idx];
    if (!cap) return;
    const cambio = idx !== S.offlineCapIdx || forzarMedia;
    S.offlineCapIdx = idx;
    $('voz').classList.toggle('oculto', !(cap.voz_fin && t < cap.voz_fin));
    if (cambio) {
      $('titulo').textContent = cap.titulo || prog.nombre || 'De regreso';
      $('artista').innerHTML = esc(cap.artista || prog.artista || '') + ` · <em>🎙 ${esc(prog.nombre || 'De regreso')}</em>`;
      const sig = prog.capitulos[idx + 1];
      $('sigue').innerHTML = sig
        ? `Sigue: <b>${esc(sig.titulo)}</b> · ${esc(sig.artista)}`
        : 'Última pista del programa (se borra al terminar)';
      const arte = (prog.portadas && prog.portadas[cap.cancion_id]) || ICONO;
      ponerPortadaDirecta(arte);
      if ('mediaSession' in navigator) {
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: cap.titulo || prog.nombre || 'De regreso',
            artist: cap.artista ? `${cap.artista} · RadioDoof` : 'RadioDoof',
            album: '🎙 ' + (prog.nombre || 'De regreso') + ' (Offline)',
            artwork: [{ src: arte, sizes: '512x512', type: arte === ICONO ? 'image/png' : 'image/jpeg' }],
          });
        } catch (e) { /* sin MediaMetadata */ }
      }
    }
    moverBarraOffline();
  }

  function guardarPosicionOffline(forzar) {
    if (!DB || !S.offlineLocal) return;
    const ahora = Date.now();
    if (!forzar && ahora - S.offlineUltimoGuardado < 5000) return;
    S.offlineUltimoGuardado = ahora;
    const pos = Number(audio.currentTime) || 0;
    S.offlineLocal.posicion = pos;
    DB.actualizarPosicion(S.offlineLocal.id, pos, S.offlineTerminado).catch(() => {});
  }

  function actualizarOfflineEnTiempo() {
    const prog = S.offlineLocal;
    if (!prog) return;
    const dur = Number(audio.duration) || Number(prog.duracion) || 0;
    if (dur > 0 && audio.currentTime / dur >= OFFLINE_FIN_RATIO) {
      S.offlineTerminado = true;
    }
    pintarOffline(false);
    guardarPosicionOffline(false);
  }

  function saltarCapituloOffline(delta) {
    const prog = S.offlineLocal;
    if (!prog || !prog.capitulos || !prog.capitulos.length) return;
    const idx = capituloEn(prog, audio.currentTime || 0);
    if (delta < 0) {
      const cap = prog.capitulos[idx];
      if (cap && audio.currentTime - cap.inicio > 4) {
        audio.currentTime = cap.inicio;
      } else {
        audio.currentTime = prog.capitulos[Math.max(0, idx - 1)].inicio;
      }
    } else {
      const sig = prog.capitulos[idx + 1];
      if (!sig) { completarYBorrarOffline(); return; }
      audio.currentTime = sig.inicio;
    }
    pintarOffline(true);
    guardarPosicionOffline(true);
  }

  async function completarYBorrarOffline() {
    const prog = S.offlineLocal;
    S.quiereSonar = false;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (S.offlineBlobUrl) { URL.revokeObjectURL(S.offlineBlobUrl); S.offlineBlobUrl = ''; }
    S.modoOffline = false;
    S.offlineLocal = null;
    S.offlineTerminado = false;
    S.offlineCapIdx = -1;
    if (prog && DB) {
      await DB.borrarPrograma(prog.id).catch(() => {});
      encolarEscuchadoOffline(prog.id);
      S.offlineLocales = await DB.obtenerProgramas().catch(() => []);
      S.offlineLocal = S.offlineLocales[0] || null;
      sincronizarEscuchadosOffline().catch(() => {});
    }
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    $('b-vivo').setAttribute('aria-label', 'Volver a conectar al vivo');
    $('b-vivo').setAttribute('title', 'Volver al vivo');
    $('cabina').hidden = false;
    pintarPlay();
    pintarBarraOffline();
    avisoRed('✓ De regreso terminado y borrado del caché');
    if (S.conectadoPC && navigator.onLine) { cargar(); revisarOffline(); }
  }

  function entrarOffline(prog, autoPlay = false) {
    if (!prog || !prog.audio) return;
    clearTimeout(S.relojEstado);
    clearTimeout(S.relojCambio);
    clearTimeout(S.relojOffline);
    cancelarReconexion();
    S.intento += 1;
    S.cargando = false;
    S.quiereSonar = false;
    audio.pause();
    if (S.offlineBlobUrl) URL.revokeObjectURL(S.offlineBlobUrl);
    S.offlineBlobUrl = URL.createObjectURL(prog.audio);
    S.modoOffline = true;
    S.offlineLocal = prog;
    S.offlineCapIdx = -1;
    S.offlineTerminado = false;
    audio.src = S.offlineBlobUrl;
    const posInicial = Number(prog.posicion) || 0;
    const aplicarPos = () => {
      if (posInicial > 1 && posInicial < (audio.duration || prog.duracion || posInicial + 10) - 2) {
        audio.currentTime = posInicial;
      }
      pintarOffline(true);
    };
    if (audio.readyState >= 1) aplicarPos();
    else audio.addEventListener('loadedmetadata', aplicarPos, { once: true });
    $('b-vivo').setAttribute('aria-label', 'Canción anterior');
    $('b-vivo').setAttribute('title', 'Anterior');
    $('cabina').hidden = !navigator.onLine;
    avisoRed('');
    pintarOffline(true);
    pintarBarraOffline();
    pintarPlay();
    if (autoPlay) play();
  }

  async function salirOffline() {
    if (!S.modoOffline) return;
    if (S.offlineTerminado) { await completarYBorrarOffline(); return; }
    guardarPosicionOffline(true);
    S.quiereSonar = false;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    if (S.offlineBlobUrl) { URL.revokeObjectURL(S.offlineBlobUrl); S.offlineBlobUrl = ''; }
    S.modoOffline = false;
    S.offlineCapIdx = -1;
    $('b-vivo').setAttribute('aria-label', 'Volver a conectar al vivo');
    $('b-vivo').setAttribute('title', 'Volver al vivo');
    $('cabina').hidden = false;
    pintarPlay();
    pintarBarraOffline();
    if (S.conectadoPC) {
      cargar();
      revisarOffline();
    } else {
      conectarServidor();
    }
  }

  // ---------------------------------------------------------------- la cabina
  // Flota encima de la cabina (no la empuja). Una respuesta buena se va sola; un error se queda hasta cerrarlo.
  function cabinaRespuesta(texto, mal, esperando) {
    const el = $('cabina-respuesta');
    clearTimeout(S.relojRespuesta);
    el.hidden = !texto;
    $('cabina-texto-respuesta').textContent = texto;
    el.classList.toggle('mal', !!mal);
    if (texto && !mal && !esperando) S.relojRespuesta = setTimeout(() => { el.hidden = true; }, 12000);
  }
  $('cerrar-respuesta').addEventListener('click', () => cabinaRespuesta(''));

  $('cabina-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const campo = $('cabina-texto');
    const texto = campo.value.trim();
    if (!texto) { campo.focus(); return; }
    campo.disabled = true;
    cabinaRespuesta('Doof está en eso…', false, true);
    try {
      const d = await api('/cabina', { method: 'POST', body: JSON.stringify({ texto }) }, 50000);
      cabinaRespuesta(d.texto || '', !d.ok);
      if (d.ok) campo.value = '';
      cargar();
    } catch (err) {
      cabinaRespuesta('No le llegó a Doof: ' + err.message, true);
    }
    campo.disabled = false;
  });
  document.querySelector('.atajos').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cabina]');
    if (!b) return;
    const campo = $('cabina-texto');
    campo.value = b.dataset.cabina;
    campo.focus();
    campo.setSelectionRange(campo.value.length, campo.value.length);
  });

  $('b-play').addEventListener('click', () => (S.quiereSonar ? pausa() : play()));
  $('b-vivo').addEventListener('click', () => (S.modoOffline ? saltarCapituloOffline(-1) : play()));
  $('b-saltar').addEventListener('click', saltar);
  $('offline-accion').addEventListener('click', () => {
    if (S.modoOffline) salirOffline();
    else if (S.offlineLocal) entrarOffline(S.offlineLocal, true);
    else if (S.offlineRemoto) descargarOffline(S.offlineRemoto);
  });
  $('offline-lista').addEventListener('click', (e) => {
    const bLocal = e.target.closest('[data-offline-local]');
    if (bLocal) {
      const prog = (S.offlineLocales || []).find((p) => p.id === bLocal.dataset.offlineLocal);
      if (!prog) return;
      if (S.modoOffline) {
        if (S.offlineLocal && S.offlineLocal.id === prog.id) return;
        guardarPosicionOffline(true);
        entrarOffline(prog, S.quiereSonar);
      } else {
        S.offlineLocal = prog;
        pintarBarraOffline();
      }
      return;
    }
    const bRem = e.target.closest('[data-offline-remoto]');
    if (bRem && !S.offlineDescargando) {
      const meta = (S.offlineRemotos || []).find((r) => r.id === bRem.dataset.offlineRemoto);
      if (meta) descargarOffline(meta);
    }
  });
  $('ahorro').checked = S.ahorro;
  $('ahorro').addEventListener('change', (e) => {
    S.ahorro = e.target.checked;
    guardar('doof_radio_ahorro', S.ahorro ? '1' : '0');
    if (S.quiereSonar && !S.modoOffline) { S.reintentos = 0; conectar(); }
  });

  // ---------------------------------------------------------------- arranque
  function entrar(error) {
    $('entrar').hidden = false;
    $('radio').hidden = true;
    $('cabina').hidden = true;
    $('entrar-error').hidden = !error;
    $('entrar-error').textContent = error || '';
  }

  $('entrar-form').addEventListener('submit', (e) => {
    e.preventDefault();
    S.token = $('entrar-token').value.trim();
    guardar('doof_token', S.token);
    iniciar();
  });

  async function conectarServidor() {
    avisoRed('Buscando la PC…');
    let espera = 5;
    while (!(await encontrarPC())) {
      if (!$('entrar').hidden || S.modoOffline) return;
      avisoRed('La PC no responde (¿apagada?). Reintento en ' + espera + ' s…');
      await new Promise((r) => setTimeout(r, espera * 1000));
      espera = Math.min(espera * 2, 120);         // GitHub da 60 lecturas por hora sin autenticar
    }
    if (S.modoOffline) return;
    S.conectadoPC = true;
    cargar();
    revisarOffline();
  }

  async function iniciar() {
    if (DB) {
      try {
        S.offlineLocales = await DB.obtenerProgramas();
        S.offlineLocal = S.offlineLocales[0] || null;
      } catch (e) { S.offlineLocales = []; S.offlineLocal = null; }
    }
    if (!S.token && !S.offlineLocal) { entrar(); return; }
    $('entrar').hidden = true;
    $('radio').hidden = false;
    $('cabina').hidden = false;
    pintarPlay();
    pintarBarraOffline();

    // Si hay un De regreso guardado en el teléfono y no hay conexión (o el servidor no responde), entra directo offline.
    if (S.offlineLocal && (!navigator.onLine || !(await encontrarPC()))) {
      entrarOffline(S.offlineLocal, false);
      return;
    }
    if (S.offlineLocal) {
      S.conectadoPC = true;
      cargar();
      revisarOffline();
      return;
    }
    conectarServidor();
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  iniciar();
})();
