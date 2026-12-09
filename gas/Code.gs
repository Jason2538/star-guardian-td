/**
 * 별(Star) 수호자 3D 타워 디펜스 — Google Apps Script 실시간 랭킹 백엔드
 * - GitHub Pages 등 외부 정적 호스팅에서도 모든 접속자의 실시간 랭킹/PvP 연동 지원
 * - ScriptProperties + LockService 기반 동시성 안전 저장 (별도 시트 설정 불필요)
 */

const STORE_KEY = 'STAR_GUARDIAN_RANKINGS_V1';
const ACTIVE_WINDOW_MS = 90000;
const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;
const HERO_ID_RE = /^[a-z0-9_]{2,32}$/;

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function sanitizeNickname(raw) {
  if (typeof raw !== 'string') return '별수호자';
  var cleaned = raw
    .replace(/<[^>]*>/g, '')
    .replace(/[<>'"`\\]/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
  return cleaned || '별수호자';
}

function clampInt(raw, min, max) {
  var n = Number(raw);
  if (!isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeDeck(raw) {
  if (!Array.isArray(raw)) return [];
  var out = [];
  for (var i = 0; i < raw.length; i++) {
    if (typeof raw[i] === 'string' && HERO_ID_RE.test(raw[i])) {
      out.push(raw[i]);
      if (out.length >= 6) break;
    }
  }
  return out;
}

function loadPlayers() {
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty(STORE_KEY);
  if (!raw) return {};
  try {
    var parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : {};
  } catch (e) {
    return {};
  }
}

function savePlayers(players) {
  var props = PropertiesService.getScriptProperties();
  var str = JSON.stringify(players);
  // ScriptProperties 용량 보호 (최대 1,500명 유지)
  if (str.length > 420000) {
    var arr = Object.keys(players).map(function(k) { return players[k]; });
    arr.sort(function(a, b) { return (b.bestScore || 0) - (a.bestScore || 0) || (b.lastSeen || 0) - (a.lastSeen || 0); });
    var trimmed = {};
    for (var i = 0; i < Math.min(arr.length, 1200); i++) {
      trimmed[arr[i].playerId] = arr[i];
    }
    str = JSON.stringify(trimmed);
  }
  props.setProperty(STORE_KEY, str);
}

function sortEntries(entries, sort) {
  return entries.slice().sort(function(a, b) {
    if (sort === 'endless') {
      return b.bestEndless - a.bestEndless || b.bestScore - a.bestScore || b.updatedAt - a.updatedAt;
    }
    if (sort === 'story') {
      return b.storyCleared - a.storyCleared || b.ultraClears - a.ultraClears || b.bestScore - a.bestScore;
    }
    if (sort === 'ultra') {
      return b.ultraClears - a.ultraClears || b.bestEndless - a.bestEndless || b.bestScore - a.bestScore;
    }
    return b.bestScore - a.bestScore || b.bestEndless - a.bestEndless || b.storyCleared - a.storyCleared;
  });
}

function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  var action = String(params.action || 'rankings');
  var now = Date.now();
  var players = loadPlayers();
  var entries = Object.keys(players).map(function(k) { return players[k]; });
  var activeCount = entries.filter(function(p) { return (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS; }).length;

  if (action === 'health') {
    return jsonOut({
      ok: true,
      service: 'star-guardian-td-gas',
      serverTime: now,
      totalPlayers: entries.length,
      activePlayers: activeCount,
    });
  }

  var sort = String(params.sort || 'score');
  var limit = clampInt(params.limit || 100, 1, 200);
  var sorted = sortEntries(entries, sort);

  var rankings = sorted.slice(0, limit).map(function(p, idx) {
    return {
      rank: idx + 1,
      playerId: p.playerId,
      nickname: p.nickname,
      bestScore: p.bestScore,
      bestEndless: p.bestEndless,
      storyCleared: p.storyCleared,
      ultraClears: p.ultraClears,
      secretCount: p.secretCount,
      mysteryCount: p.mysteryCount,
      totalPower: p.totalPower,
      deck: p.deck || [],
      online: (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS,
      lastSeen: p.lastSeen,
    };
  });

  return jsonOut({
    ok: true,
    serverTime: now,
    activeCount: activeCount,
    totalCount: entries.length,
    sort: sort,
    rankings: rankings,
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var body = JSON.parse(rawBody);
    var playerId = typeof body.playerId === 'string' ? body.playerId.trim() : '';

    if (!PLAYER_ID_RE.test(playerId)) {
      return jsonOut({ ok: false, error: 'Invalid playerId format' });
    }

    var now = Date.now();
    var players = loadPlayers();
    var prev = players[playerId] || {};
    var deck = sanitizeDeck(body.deck);

    var nextEntry = {
      playerId: playerId,
      nickname: sanitizeNickname(body.nickname),
      bestScore: Math.max(prev.bestScore || 0, clampInt(body.bestScore, 0, 999999999)),
      bestEndless: Math.max(prev.bestEndless || 0, clampInt(body.bestEndless, 0, 9999)),
      storyCleared: Math.max(prev.storyCleared || 0, clampInt(body.storyCleared, 0, 14)),
      ultraClears: Math.max(prev.ultraClears || 0, clampInt(body.ultraClears, 0, 9999)),
      secretCount: Math.max(prev.secretCount || 0, clampInt(body.secretCount, 0, 50)),
      mysteryCount: Math.max(prev.mysteryCount || 0, clampInt(body.mysteryCount, 0, 20)),
      totalPower: Math.max(prev.totalPower || 0, clampInt(body.totalPower, 0, 999999999)),
      deck: deck.length > 0 ? deck : (prev.deck || []),
      lastSeen: now,
      updatedAt: now,
    };

    players[playerId] = nextEntry;
    savePlayers(players);

    var entries = Object.keys(players).map(function(k) { return players[k]; });
    var activeCount = entries.filter(function(p) { return (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS; }).length;
    var sorted = sortEntries(entries, 'score');
    var myRank = 1;
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i].playerId === playerId) { myRank = i + 1; break; }
    }

    return jsonOut({
      ok: true,
      serverTime: now,
      myRank: myRank,
      activeCount: activeCount,
      totalCount: entries.length,
      player: nextEntry,
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}
