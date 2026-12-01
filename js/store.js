// 기기 안(IndexedDB)에만 저장한다. 서버로 보내는 것은 없다.
// docs: {id, title, created, updated, order:[pageId]}
// shots: {id, docId, blob, corners, layout:'single'|'spread', spine:number|null, dewarp:boolean}
// pages: {id, docId, shotId, side:'full'|'left'|'right', filter, rotate, base:Blob, out:Blob, thumb:Blob, w, h}

const DB_NAME = 'bookscan';
let dbp = null;

function db() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('docs', { keyPath: 'id' });
      d.createObjectStore('shots', { keyPath: 'id' }).createIndex('docId', 'docId');
      d.createObjectStore('pages', { keyPath: 'id' }).createIndex('docId', 'docId');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function os(name, mode = 'readonly') {
  return (await db()).transaction(name, mode).objectStore(name);
}

export const put = async (store, obj) => wrap((await os(store, 'readwrite')).put(obj));
export const get = async (store, id) => wrap((await os(store)).get(id));
export const del = async (store, id) => wrap((await os(store, 'readwrite')).delete(id));
export const all = async store => wrap((await os(store)).getAll());
export const byDoc = async (store, docId) => wrap((await os(store)).index('docId').getAll(docId));

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export async function deleteDoc(docId) {
  for (const p of await byDoc('pages', docId)) await del('pages', p.id);
  for (const s of await byDoc('shots', docId)) await del('shots', s.id);
  await del('docs', docId);
}

export const settings = {
  get(key, def) {
    try {
      const v = localStorage.getItem('bs.' + key);
      return v === null ? def : JSON.parse(v);
    } catch {
      return def;
    }
  },
  set(key, v) {
    localStorage.setItem('bs.' + key, JSON.stringify(v));
  },
};
