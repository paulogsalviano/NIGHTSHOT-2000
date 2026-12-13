// ==========================================
// PERSISTÊNCIA INDEXEDDB PARA MÍDIAS CAPTURADAS
// ==========================================
const MEDIA_DB_NAME = 'nightshot_2000_media_db';
const MEDIA_DB_VERSION = 1;
const MEDIA_STORE_NAME = 'captures';

function openMediaDatabase() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB indisponível'));
      return;
    }

    const req = indexedDB.open(MEDIA_DB_NAME, MEDIA_DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(MEDIA_STORE_NAME)) {
        const store = db.createObjectStore(MEDIA_STORE_NAME, { keyPath: 'id' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Falha ao abrir IndexedDB'));
    req.onblocked = () => reject(new Error('IndexedDB bloqueado por outra aba'));
  });
}

async function idbSaveMediaRecord(record) {
  const db = await openMediaDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE_NAME, 'readwrite');
    const store = tx.objectStore(MEDIA_STORE_NAME);
    const putReq = store.put(record);
    putReq.onsuccess = () => resolve(true);
    putReq.onerror = () => reject(putReq.error || new Error('Erro ao salvar no IndexedDB'));
    tx.onabort = () => reject(tx.error || new Error('Transação abortada'));
  });
}

async function idbGetAllMediaRecords() {
  const db = await openMediaDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE_NAME, 'readonly');
    const store = tx.objectStore(MEDIA_STORE_NAME);
    const getAllReq = store.getAll();
    getAllReq.onsuccess = () => {
      const list = Array.isArray(getAllReq.result) ? getAllReq.result : [];
      list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      resolve(list);
    };
    getAllReq.onerror = () => reject(getAllReq.error || new Error('Erro ao ler IndexedDB'));
  });
}

async function idbDeleteMediaRecord(id) {
  const db = await openMediaDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE_NAME, 'readwrite');
    const store = tx.objectStore(MEDIA_STORE_NAME);
    const delReq = store.delete(id);
    delReq.onsuccess = () => resolve(true);
    delReq.onerror = () => reject(delReq.error || new Error('Erro ao apagar item do IndexedDB'));
  });
}

async function idbClearAllMediaRecords() {
  const db = await openMediaDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MEDIA_STORE_NAME, 'readwrite');
    const store = tx.objectStore(MEDIA_STORE_NAME);
    const clrReq = store.clear();
    clrReq.onsuccess = () => resolve(true);
    clrReq.onerror = () => reject(clrReq.error || new Error('Erro ao limpar IndexedDB'));
  });
}

async function getStorageEstimateStats(fallbackUsedBytes = 0) {
  let quotaBytes = null;
  let browserUsageBytes = null;

  if (navigator.storage && typeof navigator.storage.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && isFinite(est.quota) && est.quota > 0) {
        quotaBytes = est.quota;
      }
      if (typeof est.usage === 'number' && isFinite(est.usage) && est.usage >= 0) {
        browserUsageBytes = est.usage;
      }
    } catch (e) {}
  }

  return {
    galleryBytes: Math.max(0, fallbackUsedBytes),
    browserUsageBytes,
    quotaBytes
  };
}
