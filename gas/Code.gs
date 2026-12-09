/**
 * 별(Star) 수호자 3D 타워 디펜스 — Google Apps Script 실시간 랭킹 & 관리자 백엔드 (v2)
 * - 실제 접속자만 저장/표시 (가짜/AI 데이터 0개)
 * - 관리자 설정: 전체 접속자/과거 접속자 조회, 보석/재료/영웅/행운부스트/6번슬롯 선물 지급,
 *   특정 유저 랭킹 삭제, 공지 배너 설정
 */

const STORE_KEY = 'STAR_GUARDIAN_RANKINGS_V1';
const GIFTS_KEY = 'STAR_GUARDIAN_GIFTS_V1';
const NOTICE_KEY = 'STAR_GUARDIAN_NOTICE_V1';
const ADMIN_PIN_KEY = 'STAR_GUARDIAN_ADMIN_PIN';
const DEFAULT_ADMIN_PIN = 'star2026';

const ACTIVE_WINDOW_MS = 90000;
const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;
const HERO_ID_RE = /^[a-z0-9_]{2,32}$/;

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getAdminPin() {
  var p = PropertiesService.getScriptProperties().getProperty(ADMIN_PIN_KEY);
  return p ? String(p) : DEFAULT_ADMIN_PIN;
}

function checkAdminPin(pin) {
  return typeof pin === 'string' && pin.length > 0 && pin === getAdminPin();
}

function sanitizeText(raw, maxLen, fallback) {
  if (typeof raw !== 'string') return fallback;
  var cleaned = raw
    .replace(/<[^>]*>/g, '')
    .replace(/[<>'"`\\]/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
  return cleaned || fallback;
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

function loadJsonProp(key, fallback) {
  var raw = PropertiesService.getScriptProperties().getProperty(key);
  if (!raw) return fallback;
  try {
    var parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : fallback;
  } catch (e) {
    return fallback;
  }
}

function savePlayers(players) {
  var props = PropertiesService.getScriptProperties();
  var str = JSON.stringify(players);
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
    if (sort === 'recent') {
      return (b.lastSeen || 0) - (a.lastSeen || 0);
    }
    return b.bestScore - a.bestScore || b.bestEndless - a.bestEndless || b.storyCleared - a.storyCleared;
  });
}

function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  var action = String(params.action || 'rankings');
  var now = Date.now();
  var players = loadJsonProp(STORE_KEY, {});
  var entries = Object.keys(players).map(function(k) { return players[k]; });
  var activeCount = entries.filter(function(p) { return (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS; }).length;
  var notice = PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '';

  if (action === 'health') {
    return jsonOut({
      ok: true,
      service: 'star-guardian-td-gas-v2',
      serverTime: now,
      totalPlayers: entries.length,
      activePlayers: activeCount,
      notice: notice,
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
    notice: notice,
    rankings: rankings,
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var rawBody = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var body = JSON.parse(rawBody);
    var action = String(body.action || 'sync');
    var now = Date.now();

    // ------------------ 관리자 전용 액션 ------------------
    if (action.indexOf('admin_') === 0) {
      if (!checkAdminPin(body.adminPin)) {
        return jsonOut({ ok: false, error: '관리자 비밀번호가 올바르지 않습니다.' });
      }

      if (action === 'admin_verify') {
        return jsonOut({ ok: true, notice: PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '' });
      }

      if (action === 'admin_list') {
        var allP = loadJsonProp(STORE_KEY, {});
        var giftsMap = loadJsonProp(GIFTS_KEY, {});
        var list = Object.keys(allP).map(function(k) {
          var p = allP[k];
          return {
            playerId: p.playerId,
            nickname: p.nickname,
            bestScore: p.bestScore || 0,
            bestEndless: p.bestEndless || 0,
            storyCleared: p.storyCleared || 0,
            ultraClears: p.ultraClears || 0,
            secretCount: p.secretCount || 0,
            mysteryCount: p.mysteryCount || 0,
            deck: p.deck || [],
            online: (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS,
            lastSeen: p.lastSeen || 0,
            pendingGiftCount: Array.isArray(giftsMap[p.playerId]) ? giftsMap[p.playerId].length : 0,
          };
        });
        list.sort(function(a, b) { return (b.online ? 1 : 0) - (a.online ? 1 : 0) || b.lastSeen - a.lastSeen; });
        return jsonOut({
          ok: true,
          serverTime: now,
          players: list,
          notice: PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '',
        });
      }

      if (action === 'admin_gift') {
        var targetId = String(body.targetPlayerId || '').trim();
        var gift = {
          id: 'g_' + now + '_' + Math.floor(Math.random() * 9999),
          gems: clampInt(body.gems, 0, 10000000),
          shards: clampInt(body.shards, 0, 100000),
          cores: clampInt(body.cores, 0, 100000),
          crystals: clampInt(body.crystals, 0, 100000),
          heroId: (typeof body.heroId === 'string' && HERO_ID_RE.test(body.heroId)) ? body.heroId : '',
          luckMult: clampInt(body.luckMult, 0, 10),
          luckMinutes: clampInt(body.luckMinutes, 0, 1440),
          unlockSlot6: Boolean(body.unlockSlot6),
          message: sanitizeText(body.message, 80, '관리자 특별 선물'),
          sentAt: now,
        };
        var gMap = loadJsonProp(GIFTS_KEY, {});
        var countSent = 0;
        if (targetId === 'ALL') {
          var pAll = loadJsonProp(STORE_KEY, {});
          var ids = Object.keys(pAll);
          for (var i = 0; i < ids.length; i++) {
            var id = ids[i];
            if (!Array.isArray(gMap[id])) gMap[id] = [];
            gMap[id].push(gift);
            countSent++;
          }
        } else {
          if (!PLAYER_ID_RE.test(targetId)) return jsonOut({ ok: false, error: '잘못된 대상 playerId입니다.' });
          if (!Array.isArray(gMap[targetId])) gMap[targetId] = [];
          gMap[targetId].push(gift);
          countSent = 1;
        }
        PropertiesService.getScriptProperties().setProperty(GIFTS_KEY, JSON.stringify(gMap));
        return jsonOut({ ok: true, deliveredCount: countSent, gift: gift });
      }

      if (action === 'admin_delete') {
        var delId = String(body.targetPlayerId || '').trim();
        var pStore = loadJsonProp(STORE_KEY, {});
        if (delId === 'ALL_OFFLINE') {
          var removed = 0;
          Object.keys(pStore).forEach(function(k) {
            if ((now - (pStore[k].lastSeen || 0)) > ACTIVE_WINDOW_MS) {
              delete pStore[k];
              removed++;
            }
          });
          savePlayers(pStore);
          return jsonOut({ ok: true, removed: removed });
        }
        if (pStore[delId]) {
          delete pStore[delId];
          savePlayers(pStore);
          return jsonOut({ ok: true, removed: 1 });
        }
        return jsonOut({ ok: false, error: '해당 플레이어를 찾을 수 없습니다.' });
      }

      if (action === 'admin_notice') {
        var msg = sanitizeText(body.notice, 120, '');
        PropertiesService.getScriptProperties().setProperty(NOTICE_KEY, msg);
        return jsonOut({ ok: true, notice: msg });
      }

      return jsonOut({ ok: false, error: 'Unknown admin action' });
    }

    // ------------------ 일반 플레이어 실시간 랭킹 동기화 + 선물 수령 ------------------
    var playerId = typeof body.playerId === 'string' ? body.playerId.trim() : '';
    if (!PLAYER_ID_RE.test(playerId)) {
      return jsonOut({ ok: false, error: 'Invalid playerId format' });
    }

    var players = loadJsonProp(STORE_KEY, {});
    var prev = players[playerId] || {};
    var deck = sanitizeDeck(body.deck);

    var nextEntry = {
      playerId: playerId,
      nickname: sanitizeText(body.nickname, 18, '별수호자'),
      bestScore: Math.max(prev.bestScore || 0, clampInt(body.bestScore, 0, 999999999)),
      bestEndless: Math.max(prev.bestEndless || 0, clampInt(body.bestEndless, 0, 9999)),
      storyCleared: Math.max(prev.storyCleared || 0, clampInt(body.storyCleared, 0, 24)),
      ultraClears: Math.max(prev.ultraClears || 0, clampInt(body.ultraClears, 0, 9999)),
      secretCount: Math.max(prev.secretCount || 0, clampInt(body.secretCount, 0, 60)),
      mysteryCount: Math.max(prev.mysteryCount || 0, clampInt(body.mysteryCount, 0, 20)),
      totalPower: Math.max(prev.totalPower || 0, clampInt(body.totalPower, 0, 999999999)),
      deck: deck.length > 0 ? deck : (prev.deck || []),
      lastSeen: now,
      updatedAt: now,
    };

    players[playerId] = nextEntry;
    savePlayers(players);

    // 대기 중인 관리자 선물 자동 전달 후 비우기
    var pendingGifts = [];
    var allGifts = loadJsonProp(GIFTS_KEY, {});
    if (Array.isArray(allGifts[playerId]) && allGifts[playerId].length > 0) {
      pendingGifts = allGifts[playerId];
      delete allGifts[playerId];
      PropertiesService.getScriptProperties().setProperty(GIFTS_KEY, JSON.stringify(allGifts));
    }

    var entries = Object.keys(players).map(function(k) { return players[k]; });
    var activeCount = entries.filter(function(p) { return (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS; }).length;
    var sorted = sortEntries(entries, 'score');
    var myRank = 1;
    for (var j = 0; j < sorted.length; j++) {
      if (sorted[j].playerId === playerId) { myRank = j + 1; break; }
    }

    return jsonOut({
      ok: true,
      serverTime: now,
      myRank: myRank,
      activeCount: activeCount,
      totalCount: entries.length,
      notice: PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '',
      pendingGifts: pendingGifts,
      player: nextEntry,
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}
