// 기기 안(IndexedDB)에만 저장한다. 서버로 보내는 것은 없다.
// docs: {id, title, created, updated, order:[pageId]}
// shots: {id, docId, blob, corners, layout:'single'|'spread', spine:number|null, dewarp:boolean,
//         done?:boolean(처리 끝), reviewing?:boolean(모서리 확인 화면에서 아직 확정 전), skipSides?:string[](지운 반쪽)}
// pages: {id, docId, shotId, side:'full'|'left'|'right', filter, autoKind?, rotate, base:Blob, out:Blob, thumb:Blob, w, h,
//         ocr?:{text, conf, lang}(읽은 글자, 그림을 다시 그리면 지운다)}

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

// 여러 저장소를 한 트랜잭션으로 다룬다. fn(stores)의 반환값을 트랜잭션이 끝까지 기록된 뒤 돌려준다.
// fn 안에서는 await 없이 요청만 걸어야 한다(트랜잭션이 저절로 닫히지 않게). 읽은 값이 필요하면 get 요청의
// onsuccess 안에서 이어서 쓴다.
export async function tx(names, mode, fn) {
  const t = (await db()).transaction(names, mode);
  const stores = Object.fromEntries(names.map(n => [n, t.objectStore(n)]));
  let result;
  const done = new Promise((resolve, reject) => {
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('저장이 취소되었습니다'));
  });
  result = fn(stores, t);
  return done.then(() => (result && typeof result === 'object' && 'value' in result ? result.value : result));
}

export const put = (store, obj) => tx([store], 'readwrite', s => { s[store].put(obj); });
export const del = (store, id) => tx([store], 'readwrite', s => { s[store].delete(id); });
export const get = async (store, id) => wrap((await db()).transaction(store).objectStore(store).get(id));
export const all = async store => wrap((await db()).transaction(store).objectStore(store).getAll());
export const byDoc = async (store, docId) => wrap((await db()).transaction(store).objectStore(store).index('docId').getAll(docId));

// 문서를 읽고-고치고-쓰기를 한 트랜잭션에서 한다(처리 대기열과 이름 바꾸기·순서 바꾸기가 서로 덮어쓰지 않게).
// fn(doc)이 false를 돌려주면 쓰지 않는다. 고친 문서(없으면 null)를 돌려준다.
export function updateDoc(id, fn) {
  return tx(['docs'], 'readwrite', s => {
    const box = { value: null };
    s.docs.get(id).onsuccess = e => {
      const d = e.target.result;
      if (!d) return;
      if (fn(d) === false) { box.value = d; return; }
      d.updated = Date.now();
      s.docs.put(d);
      box.value = d;
    };
    return box;
  });
}

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// 문서와 그 사진·쪽을 한 트랜잭션으로 지운다.
export function deleteDoc(docId) {
  return tx(['docs', 'shots', 'pages'], 'readwrite', s => {
    for (const name of ['pages', 'shots']) {
      s[name].index('docId').getAllKeys(docId).onsuccess = e => { for (const k of e.target.result) s[name].delete(k); };
    }
    s.docs.delete(docId);
  });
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
