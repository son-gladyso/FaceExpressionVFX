/* ═══════════════════════════════════════════════════════════════
 *  face-history.js  –  Persistent History & Profile Manager
 *  Uses IndexedDB for per-person storage with trend analysis.
 *  Usage:
 *    var hist = FaceHistory.create();
 *    hist.init().then(function(){ ... });
 *    hist.startSession(profileId);
 *    hist.addSnapshot(result);   // call periodically
 *    hist.endSession();
 *    hist.getSessions(profileId).then(...)
 *    hist.clearProfile(profileId).then(...)
 * ═══════════════════════════════════════════════════════════════ */
(function (global) {
  'use strict';

  var DB_NAME = 'FaceExpressionHistory';
  var DB_VERSION = 1;
  var STORE_PROFILES = 'profiles';
  var STORE_SESSIONS = 'sessions';

  /* ═══ IndexedDB Helpers ═══ */
  function openDB() {
    return new Promise(function (resolve, reject) {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB not available'));
        return;
      }
      var request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_PROFILES)) {
          db.createObjectStore(STORE_PROFILES, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
          var store = db.createObjectStore(STORE_SESSIONS, { keyPath: 'id', autoIncrement: true });
          store.createIndex('profileId', 'profileId', { unique: false });
          store.createIndex('startTime', 'startTime', { unique: false });
        }
      };
      request.onsuccess = function (e) { resolve(e.target.result); };
      request.onerror = function (e) { reject(e.target.error); };
    });
  }

  function getAllFromStore(db, storeName) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readonly');
      var store = tx.objectStore(storeName);
      var req = store.getAll();
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function (e) { reject(e.target.error); };
    });
  }

  function getByIndex(db, storeName, indexName, value) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readonly');
      var store = tx.objectStore(storeName);
      var idx = store.index(indexName);
      var req = idx.getAll(value);
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function (e) { reject(e.target.error); };
    });
  }

  function putItem(db, storeName, item) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readwrite');
      var store = tx.objectStore(storeName);
      var req = store.put(item);
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function (e) { reject(e.target.error); };
    });
  }

  function deleteItem(db, storeName, key) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readwrite');
      var store = tx.objectStore(storeName);
      var req = store.delete(key);
      req.onsuccess = function () { resolve(); };
      req.onerror = function (e) { reject(e.target.error); };
    });
  }

  function clearStore(db, storeName) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(storeName, 'readwrite');
      var store = tx.objectStore(storeName);
      var req = store.clear();
      req.onsuccess = function () { resolve(); };
      req.onerror = function (e) { reject(e.target.error); };
    });
  }

  /* ═══ Snapshot Sampler ═══
   *  Captures a lightweight snapshot every N frames to limit storage.
   */
  var SNAPSHOT_INTERVAL_MS = 2000; // sample every 2 seconds

  function isObservableValue(value) {
    return Number.isFinite(value) && value >= 0 && value <= 1;
  }

  function buildLightSnapshot(result, now) {
    var snap = {
      t: now,
      q: result.quality ? +(result.quality.score || 0).toFixed(3) : 0,
      qa: result.quality ? result.quality.action : 'unknown',
      ts: result.temporal ? result.temporal.label : 'neutral',
      tu: result.temporal ? +(result.temporal.entropy || 0).toFixed(3) : 1,
      obs: {},
    };
    // Observable movement summaries (rounded)
    if (result.observables && result.observables.values) {
      var CFG = global.FaceConfig;
      if (CFG) {
        var keys = CFG.OBSERVABLE_KEYS;
        for (var i = 0; i < keys.length; i++) {
          var value = result.observables.values[keys[i]];
          if (isObservableValue(value)) snap.obs[keys[i]] = +value.toFixed(3);
        }
      }
    }
    // Blink
    if (result.blinkAnalysis) {
      snap.blinkRate = +(result.blinkAnalysis.rate || 0).toFixed(1);
    }
    // Head pose
    if (result.headPose) {
      snap.hp = {
        y: +result.headPose.yaw.toFixed(1),
        p: +result.headPose.pitch.toFixed(1),
        r: +result.headPose.roll.toFixed(1),
      };
    }
    return snap;
  }

  /* ═══ Trend Analysis ═══ */
  function computeTrend(sessions) {
    if (!sessions || sessions.length === 0) return null;
    var CFG = global.FaceConfig;
    var observableKeys = CFG ? CFG.OBSERVABLE_KEYS : [];

    var trend = {
      sessionCount: sessions.length,
      totalFrames: 0,
      totalDurationMs: 0,
      avgObservables: {},
      trendDirection: {},  // per-dimension: 'up' | 'down' | 'stable'
      quality: { total: 0, paused: 0, downweighted: 0 },
    };

    // Only observed values contribute. Each session has equal weight per observable.
    var sessionMeans = {};
    observableKeys.forEach(function (key) { sessionMeans[key] = []; });
    for (var si = 0; si < sessions.length; si++) {
      var sess = sessions[si];
      var snaps = sess.snapshots || [];
      trend.totalFrames += snaps.length;
      if (Number.isFinite(sess.startTime) && Number.isFinite(sess.endTime)) {
        trend.totalDurationMs += Math.max(0, sess.endTime - sess.startTime);
      }

      var sums = {}, counts = {};
      for (var sn = 0; sn < snaps.length; sn++) {
        var snap = snaps[sn];
        if (!snap) continue;
        if (Number.isFinite(snap.q)) trend.quality.total += snap.q;
        if (snap.qa === 'pause') {
          trend.quality.paused++;
          continue;
        }
        if (snap.qa === 'downweight') trend.quality.downweighted++;
        if (!snap.obs) continue;
        for (var pk = 0; pk < observableKeys.length; pk++) {
          var name = observableKeys[pk];
          var value = snap.obs[name];
          if (!isObservableValue(value)) continue;
          sums[name] = (sums[name] || 0) + value;
          counts[name] = (counts[name] || 0) + 1;
        }
      }
      Object.keys(counts).forEach(function (key) {
        sessionMeans[key].push(sums[key] / counts[key]);
      });
    }

    function mean(values) {
      return values.reduce(function (sum, value) { return sum + value; }, 0) / values.length;
    }

    observableKeys.forEach(function (key) {
      var values = sessionMeans[key];
      if (!values.length) return;
      trend.avgObservables[key] = mean(values);
      if (values.length < 2) return;
      var mid = Math.floor(values.length / 2);
      var diff = mean(values.slice(mid)) - mean(values.slice(0, mid));
      if (diff > 0.05) trend.trendDirection[key] = 'up';
      else if (diff < -0.05) trend.trendDirection[key] = 'down';
      else trend.trendDirection[key] = 'stable';
    });

    return trend;
  }

  /* ═══ History Instance Factory ═══ */
  function create() {
    var _db = null;
    var _currentSession = null;
    var _lastSnapshotTime = null;

    return {
      /** Initialize DB connection */
      init: function () {
        return openDB().then(function (db) {
          _db = db;
        });
      },

      /** Get all profiles */
      getProfiles: function () {
        if (!_db) return Promise.resolve([]);
        return getAllFromStore(_db, STORE_PROFILES);
      },

      /** Create or update a profile */
      saveProfile: function (profile) {
        if (!_db) return Promise.resolve();
        return putItem(_db, STORE_PROFILES, profile);
      },

      /** Delete a profile and all its sessions */
      deleteProfile: function (profileId) {
        if (!_db) return Promise.resolve();
        var db = _db;
        // Delete sessions first
        return getByIndex(db, STORE_SESSIONS, 'profileId', profileId)
          .then(function (sessions) {
            var promises = [];
            for (var i = 0; i < sessions.length; i++) {
              promises.push(deleteItem(db, STORE_SESSIONS, sessions[i].id));
            }
            return Promise.all(promises);
          })
          .then(function () {
            return deleteItem(db, STORE_PROFILES, profileId);
          });
      },

      /** Start a new recording session */
      startSession: function (profileId) {
        _currentSession = {
          profileId: profileId,
          startTime: Date.now(),
          endTime: null,
          snapshots: [],
        };
        _lastSnapshotTime = null;
      },

      /** Add a snapshot from current pipeline result (throttled) */
      addSnapshot: function (result) {
        if (!_currentSession || !result) return;
        var now = Date.now();
        if (_lastSnapshotTime !== null && now - _lastSnapshotTime < SNAPSHOT_INTERVAL_MS) return;
        _currentSession.snapshots.push(buildLightSnapshot(result, now));
        _lastSnapshotTime = now;
      },

      /** End current session and save to DB */
      endSession: function () {
        if (!_currentSession || !_db) return Promise.resolve();
        _currentSession.endTime = Date.now();
        var sess = _currentSession;
        _currentSession = null;
        if (sess.snapshots.length === 0) return Promise.resolve();
        return putItem(_db, STORE_SESSIONS, sess);
      },

      /** Check if currently recording */
      isRecording: function () {
        return _currentSession !== null;
      },

      /** Get sessions for a profile */
      getSessions: function (profileId) {
        if (!_db) return Promise.resolve([]);
        return getByIndex(_db, STORE_SESSIONS, 'profileId', profileId);
      },

      /** Get all sessions */
      getAllSessions: function () {
        if (!_db) return Promise.resolve([]);
        return getAllFromStore(_db, STORE_SESSIONS);
      },

      /** Clear sessions for a profile */
      clearProfile: function (profileId) {
        if (!_db) return Promise.resolve();
        return getByIndex(_db, STORE_SESSIONS, 'profileId', profileId)
          .then(function (sessions) {
            var promises = [];
            for (var i = 0; i < sessions.length; i++) {
              promises.push(deleteItem(_db, STORE_SESSIONS, sessions[i].id));
            }
            return Promise.all(promises);
          });
      },

      /** Clear all sessions and profiles */
      clearAll: function () {
        if (!_db) return Promise.resolve();
        return Promise.all([
          clearStore(_db, STORE_SESSIONS),
          clearStore(_db, STORE_PROFILES),
        ]);
      },

      /** Compute trend for a profile */
      computeTrend: function (profileId) {
        if (!_db) return Promise.resolve(null);
        return getByIndex(_db, STORE_SESSIONS, 'profileId', profileId)
          .then(function (sessions) {
            return computeTrend(sessions);
          });
      },

      /** Delete a specific session */
      deleteSession: function (sessionId) {
        if (!_db) return Promise.resolve();
        return deleteItem(_db, STORE_SESSIONS, sessionId);
      },
    };
  }

  global.FaceHistory = Object.freeze({
    create:       create,
    computeTrend: computeTrend,
  });
})(typeof window !== 'undefined' ? window : globalThis);
