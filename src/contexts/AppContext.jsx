import { createContext, useContext, useReducer, useEffect, useCallback, useState } from 'react';
import { v4 as uuidv4 } from 'uuid';

/* ═══════════════════════════════════════════════════════════════════
 * WHY IndexedDB instead of localStorage?
 *
 * Chrome's "Clear browsing history" dialog has two relevant options:
 *   • "Browsing history"         → clears history, NOT storage
 *   • "Cookies and other site data" → clears localStorage AND sessionStorage
 *
 * Most users tick "Cookies and other site data" when clearing Chrome,
 * which silently wipes every localStorage key — including all transactions.
 *
 * IndexedDB lives in a DIFFERENT storage bucket. Chrome only clears it
 * when the user explicitly selects "Cached images and files" AND goes
 * to Site Settings → Clear data for the specific site. Normal "Clear
 * history" flows leave IndexedDB completely untouched.
 *
 * We store the entire app state as a single JSON record in IndexedDB,
 * with localStorage as a read-once migration path so existing users
 * don't lose their data on upgrade.
 * ═══════════════════════════════════════════════════════════════════ */

var DB_NAME    = 'expense-tracker';
var DB_VERSION = 1;
var STORE      = 'state';
var STATE_KEY  = 'app-state';
var LS_KEY     = 'et-v2';          // legacy localStorage key for migration

var DEFAULTS = {
  books: [
    { id: 'personal', name: 'Personal', color: '#0A84FF', iconId: 'user',      createdAt: new Date().toISOString() },
    { id: 'business', name: 'Business', color: '#30D158', iconId: 'briefcase', createdAt: new Date().toISOString() },
  ],
  transactions: [],
  activeBookId: 'personal',
  settings: { currency: '₹', theme: 'dark' },
};

/* ── IndexedDB helpers ──────────────────────────────────────────── */

function openDB() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = function(e) {
      var db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE);
      }
    };

    req.onsuccess = function(e) { resolve(e.target.result); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}

function idbGet(db) {
  return new Promise(function(resolve, reject) {
    var tx  = db.transaction(STORE, 'readonly');
    var req = tx.objectStore(STORE).get(STATE_KEY);
    req.onsuccess = function(e) { resolve(e.target.result); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}

function idbSet(db, value) {
  return new Promise(function(resolve, reject) {
    var tx  = db.transaction(STORE, 'readwrite');
    var req = tx.objectStore(STORE).put(value, STATE_KEY);
    req.onsuccess = function() { resolve(); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}

function idbDelete(db) {
  return new Promise(function(resolve, reject) {
    var tx  = db.transaction(STORE, 'readwrite');
    var req = tx.objectStore(STORE).delete(STATE_KEY);
    req.onsuccess = function() { resolve(); };
    req.onerror   = function(e) { reject(e.target.error); };
  });
}

/* ── State normaliser: fill in missing fields from DEFAULTS ─────── */

function normalise(raw) {
  if (!raw) return DEFAULTS;
  var s = Object.assign({}, DEFAULTS, raw);
  if (!s.settings)            s.settings = DEFAULTS.settings;
  if (!s.settings.theme)      s.settings.theme = 'dark';
  if (!s.settings.currency)   s.settings.currency = '₹';
  return s;
}

/* ── Migration: read localStorage once, then delete it ─────────── */

function migrateFromLocalStorage() {
  try {
    var raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    var data = JSON.parse(raw);
    localStorage.removeItem(LS_KEY);   // remove after migration
    return normalise(data);
  } catch (e) {
    return null;
  }
}

/* ── Reducer (pure, unchanged) ──────────────────────────────────── */

function reducer(state, action) {
  switch (action.type) {
    case 'ADD_TX': {
      var tx = Object.assign({ id: uuidv4(), createdAt: new Date().toISOString() }, action.payload);
      return Object.assign({}, state, { transactions: [tx].concat(state.transactions) });
    }
    case 'UPD_TX':
      return Object.assign({}, state, {
        transactions: state.transactions.map(function(t) {
          return t.id === action.payload.id ? Object.assign({}, t, action.payload) : t;
        }),
      });
    case 'DEL_TX':
      return Object.assign({}, state, {
        transactions: state.transactions.filter(function(t) { return t.id !== action.payload; }),
      });
    case 'ADD_BOOK': {
      var book = Object.assign({ id: uuidv4(), createdAt: new Date().toISOString() }, action.payload);
      return Object.assign({}, state, { books: state.books.concat([book]), activeBookId: book.id });
    }
    case 'UPD_BOOK':
      return Object.assign({}, state, {
        books: state.books.map(function(b) {
          return b.id === action.payload.id ? Object.assign({}, b, action.payload) : b;
        }),
      });
    case 'DEL_BOOK': {
      var books = state.books.filter(function(b) { return b.id !== action.payload; });
      var transactions = state.transactions.filter(function(t) { return t.bookId !== action.payload; });
      var activeBookId = state.activeBookId === action.payload
        ? (books[0] ? books[0].id : null)
        : state.activeBookId;
      return Object.assign({}, state, { books: books, transactions: transactions, activeBookId: activeBookId });
    }
    case 'SET_BOOK':     return Object.assign({}, state, { activeBookId: action.payload });
    case 'SET_CURRENCY': return Object.assign({}, state, { settings: Object.assign({}, state.settings, { currency: action.payload }) });
    case 'SET_THEME':    return Object.assign({}, state, { settings: Object.assign({}, state.settings, { theme: action.payload }) });
    case '_LOAD':        return action.payload;   // internal: replace state after async IDB read
    default:             return state;
  }
}

/* ── Context ────────────────────────────────────────────────────── */

var Ctx = createContext(null);

export function AppProvider({ children }) {
  var result   = useReducer(reducer, DEFAULTS);
  var state    = result[0];
  var dispatch = result[1];

  /* dbRef holds the open IDB connection once ready */
  var dbRef        = useState(null);
  var db           = dbRef[0]; var setDb = dbRef[1];
  var readyRef     = useState(false);
  var ready        = readyRef[0]; var setReady = readyRef[1];

  /* ── 1. Open IDB, migrate localStorage if needed, load state ── */
  useEffect(function() {
    openDB().then(function(database) {
      setDb(database);
      return idbGet(database).then(function(stored) {
        if (stored) {
          /* Data already in IDB — use it */
          dispatch({ type: '_LOAD', payload: normalise(stored) });
        } else {
          /* Check if there's legacy localStorage data to migrate */
          var migrated = migrateFromLocalStorage();
          if (migrated) {
            dispatch({ type: '_LOAD', payload: migrated });
            return idbSet(database, migrated);
          }
          /* Fresh install — defaults already set by useReducer initial value */
        }
      });
    }).catch(function(err) {
      /* IDB unavailable (private browsing on some browsers) — fall back to localStorage */
      console.warn('IndexedDB unavailable, falling back to localStorage:', err);
      try {
        var raw = localStorage.getItem(LS_KEY);
        if (raw) dispatch({ type: '_LOAD', payload: normalise(JSON.parse(raw)) });
      } catch (e) {}
    }).finally(function() {
      setReady(true);
    });
  }, []);   // runs once on mount

  /* ── 2. Apply theme immediately (before ready, since DEFAULTS has 'dark') ── */
  useEffect(function() {
    document.documentElement.setAttribute('data-theme', state.settings.theme);
  }, [state.settings.theme]);

  /* ── 3. Persist every state change to IDB (debounced 300ms) ─── */
  useEffect(function() {
    if (!ready) return;   // don't overwrite IDB before initial load completes

    if (db) {
      /* Write to IndexedDB */
      var timer = setTimeout(function() {
        idbSet(db, state).catch(function(e) {
          console.warn('IDB write failed:', e);
          /* Fallback: also write to localStorage */
          try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (_) {}
        });
      }, 300);
      return function() { clearTimeout(timer); };
    } else {
      /* No IDB — use localStorage fallback */
      try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (_) {}
    }
  }, [state, db, ready]);

  /* ── Actions ─────────────────────────────────────────────────── */

  var addTx       = useCallback(function(d)  { dispatch({ type: 'ADD_TX',      payload: d }); }, []);
  var updTx       = useCallback(function(d)  { dispatch({ type: 'UPD_TX',      payload: d }); }, []);
  var delTx       = useCallback(function(id) { dispatch({ type: 'DEL_TX',      payload: id }); }, []);
  var addBook     = useCallback(function(d)  { dispatch({ type: 'ADD_BOOK',    payload: d }); }, []);
  var updBook     = useCallback(function(d)  { dispatch({ type: 'UPD_BOOK',    payload: d }); }, []);
  var delBook     = useCallback(function(id) { dispatch({ type: 'DEL_BOOK',    payload: id }); }, []);
  var setBook     = useCallback(function(id) { dispatch({ type: 'SET_BOOK',    payload: id }); }, []);
  var setCurrency = useCallback(function(c)  { dispatch({ type: 'SET_CURRENCY',payload: c }); }, []);
  var setTheme    = useCallback(function(t)  { dispatch({ type: 'SET_THEME',   payload: t }); }, []);

  /* clearAll: wipe IndexedDB record + localStorage fallback */
  var clearAll = useCallback(function() {
    if (db) { idbDelete(db).catch(function() {}); }
    try { localStorage.removeItem(LS_KEY); } catch (_) {}
  }, [db]);

  var activeBook = state.books.find(function(b) { return b.id === state.activeBookId; }) || state.books[0];
  var bookTxs    = state.transactions.filter(function(t) { return t.bookId === state.activeBookId; });

  return (
    <Ctx.Provider value={Object.assign({}, state, {
      activeBook:  activeBook,
      bookTxs:     bookTxs,
      dbReady:     ready,
      addTx:       addTx,
      updTx:       updTx,
      delTx:       delTx,
      addBook:     addBook,
      updBook:     updBook,
      delBook:     delBook,
      setBook:     setBook,
      setCurrency: setCurrency,
      setTheme:    setTheme,
      clearAll:    clearAll,
    })}>
      {children}
    </Ctx.Provider>
  );
}

export function useApp() {
  var c = useContext(Ctx);
  if (!c) throw new Error('useApp outside AppProvider');
  return c;
}
