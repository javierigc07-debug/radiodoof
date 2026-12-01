/* Almacenamiento local (IndexedDB) para el programa «De regreso» offline de DJ Doof.
   Guarda el audio .ogg (Blob), los capítulos, las portadas como Data URL base64 (para que Android Auto
   y la pantalla de bloqueo muestren la carátula sin red) y el segundo en el que quedó Javier. */

(() => {
  'use strict';

  const DB_NOMBRE = 'djdoof_offline';
  const DB_VERSION = 1;
  const STORE = 'programas';
  const MAX_EDAD_MS = 48 * 3600 * 1000;
  const MAX_PROGRAMAS = 5;

  let dbPromesa = null;

  function abrir() {
    if (dbPromesa) return dbPromesa;
    dbPromesa = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) { reject(new Error('Sin IndexedDB')); return; }
      const req = indexedDB.open(DB_NOMBRE, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromesa = null; reject(req.error); };
    });
    return dbPromesa;
  }

  async function pedirPersistencia() {
    try {
      if (navigator.storage && navigator.storage.persist) {
        await navigator.storage.persist();
      }
    } catch (e) { /* opcional */ }
  }

  async function listar() {
    const db = await abrir();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async function guardarPrograma(meta, audioBlob, portadas) {
    await pedirPersistencia();
    const db = await abrir();
    const registro = {
      id: meta.id,
      fecha: meta.fecha || '',
      nombre: meta.nombre || 'De regreso',
      album: meta.album || '',
      artista: meta.artista || '',
      duracion: Number(meta.duracion || 0),
      bytes: Number(meta.bytes || audioBlob.size || 0),
      calidad: meta.calidad || '64k',
      capitulos: Array.isArray(meta.capitulos) ? meta.capitulos : [],
      audio: audioBlob,
      portadas: portadas || {},
      posicion: 0,
      escuchado: false,
      guardadoEn: Date.now(),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(registro);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    await limpiarViejos();
    return registro;
  }

  async function obtenerProgramas() {
    const todos = await listar();
    const ahora = Date.now();
    const vigentes = [];
    for (const p of todos) {
      if (p.escuchado || (p.guardadoEn && ahora - p.guardadoEn > MAX_EDAD_MS)) {
        borrarPrograma(p.id).catch(() => {});
      } else {
        vigentes.push(p);
      }
    }
    vigentes.sort((a, b) => (b.guardadoEn || 0) - (a.guardadoEn || 0));
    return vigentes;
  }

  async function obtenerUltimoRegreso() {
    const vigentes = await obtenerProgramas();
    return vigentes[0] || null;
  }

  async function actualizarPosicion(id, posicion, escuchado) {
    const db = await abrir();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const reg = getReq.result;
        if (!reg) return;
        reg.posicion = Math.max(0, Number(posicion) || 0);
        if (escuchado) reg.escuchado = true;
        store.put(reg);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function borrarPrograma(id) {
    const db = await abrir();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function limpiarViejos() {
    const todos = await listar();
    const ahora = Date.now();
    const vigentes = [];
    for (const p of todos) {
      if (p.escuchado || (p.guardadoEn && ahora - p.guardadoEn > MAX_EDAD_MS)) {
        await borrarPrograma(p.id);
      } else {
        vigentes.push(p);
      }
    }
    vigentes.sort((a, b) => (b.guardadoEn || 0) - (a.guardadoEn || 0));
    for (const sobra of vigentes.slice(MAX_PROGRAMAS)) {
      await borrarPrograma(sobra.id);
    }
  }

  window.DoofOfflineDB = {
    guardarPrograma,
    obtenerProgramas,
    obtenerUltimoRegreso,
    actualizarPosicion,
    borrarPrograma,
    limpiarViejos,
  };
})();
