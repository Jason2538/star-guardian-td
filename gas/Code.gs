/**
 * 별(Star) 수호자 3D 타워 디펜스 — Google Apps Script 백엔드 (v4)
 * - 회원가입/로그인 (이름 + 4자리 비밀번호, 가입 즉시 랭킹 이름 확정)
 * - 미로그인 구버전 '별수호자' 유령 동기화 원천 차단
 * - 계정별 클라우드 세이브 자동 백업/복원 (코드 수정/기기 변경 시에도 기록 영구 보존!)
 * - 플레이어 이름 변경(auth_rename, 100보석) & 관리자 무료 이름 변경(admin_rename)
 * - 관리자 실시간 관전(admin_spectate) & 전장 보스/이벤트 소환(admin_spawn) & 선물 지급(admin_gift)
 */

const STORE_KEY = 'STAR_GUARDIAN_RANKINGS_V1';
const ACCOUNTS_KEY = 'STAR_GUARDIAN_ACCOUNTS_V1';
const GIFTS_KEY = 'STAR_GUARDIAN_GIFTS_V1';
const LIVE_CMDS_KEY = 'STAR_GUARDIAN_LIVE_CMDS_V1';
const NOTICE_KEY = 'STAR_GUARDIAN_NOTICE_V1';
const ADMIN_PIN_KEY = 'STAR_GUARDIAN_ADMIN_PIN';
const DEFAULT_ADMIN_PIN = 'star2026';

const ACTIVE_WINDOW_MS = 90000;
const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;
const HERO_ID_RE = /^[a-z0-9_]{2,32}$/;
const PIN4_RE = /^\d{4}$/;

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

function saveJsonProp(key, obj) {
  PropertiesService.getScriptProperties().setProperty(key, JSON.stringify(obj));
}

function savePlayers(players) {
  var str = JSON.stringify(players);
  if (str.length > 400000) {
    var arr = Object.keys(players).map(function(k) { return players[k]; });
    arr.sort(function(a, b) { return (b.bestScore || 0) - (a.bestScore || 0) || (b.lastSeen || 0) - (a.lastSeen || 0); });
    var trimmed = {};
    for (var i = 0; i < Math.min(arr.length, 900); i++) trimmed[arr[i].playerId] = arr[i];
    str = JSON.stringify(trimmed);
  }
  PropertiesService.getScriptProperties().setProperty(STORE_KEY, str);
}

function findAccountByPlayerId(accs, pid) {
  var keys = Object.keys(accs);
  for (var i = 0; i < keys.length; i++) {
    if (accs[keys[i]] && accs[keys[i]].playerId === pid) {
      return { key: keys[i], acc: accs[keys[i]] };
    }
  }
  return null;
}

function saveCloudBackup(pid, cloudSave) {
  if (!cloudSave || typeof cloudSave !== 'object') return;
  try {
    var str = JSON.stringify(cloudSave);
    if (str.length <= 8500) {
      PropertiesService.getScriptProperties().setProperty('CSAVE_' + pid, str);
    }
  } catch (e) {}
}

function loadCloudBackup(pid) {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty('CSAVE_' + pid);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function sortEntries(entries, sort) {
  return entries.slice().sort(function(a, b) {
    if (sort === 'endless') return b.bestEndless - a.bestEndless || b.bestScore - a.bestScore || b.updatedAt - a.updatedAt;
    if (sort === 'story') return b.storyCleared - a.storyCleared || b.ultraClears - a.ultraClears || b.bestScore - a.bestScore;
    if (sort === 'ultra') return b.ultraClears - a.ultraClears || b.bestEndless - a.bestEndless || b.bestScore - a.bestScore;
    return b.bestScore - a.bestScore || b.bestEndless - a.bestEndless || b.storyCleared - a.storyCleared;
  });
}

function sanitizeLiveBattle(raw, now) {
  if (!raw || typeof raw !== 'object' || !raw.inBattle) return null;
  var towers = Array.isArray(raw.towers) ? raw.towers.slice(0, 40).map(function(t) {
    return {
      heroId: (typeof t.heroId === 'string' && HERO_ID_RE.test(t.heroId)) ? t.heroId : 'c_knight',
      gx: clampInt(t.gx, 0, 20),
      gz: clampInt(t.gz, 0, 20),
      stars: clampInt(t.stars, 0, 5),
    };
  }) : [];
  var enemies = Array.isArray(raw.enemies) ? raw.enemies.slice(0, 50).map(function(en) {
    return {
      typeId: sanitizeText(en.typeId, 12, 'slime'),
      wx: Number(en.wx) || 0,
      wz: Number(en.wz) || 0,
      hp: clampInt(en.hp, 0, 99999999),
      maxHp: clampInt(en.maxHp, 1, 99999999),
      boss: Boolean(en.boss),
    };
  }) : [];
  return {
    inBattle: true,
    mode: sanitizeText(raw.mode, 16, 'story'),
    map: sanitizeText(raw.map, 16, 'meadow'),
    gridW: clampInt(raw.gridW, 7, 14),
    gridH: clampInt(raw.gridH, 7, 14),
    wave: clampInt(raw.wave, 0, 9999),
    totalWaves: Number(raw.totalWaves) > 999 ? 9999 : clampInt(raw.totalWaves, 1, 999),
    baseHp: clampInt(raw.baseHp, 0, 9999),
    maxBaseHp: clampInt(raw.maxBaseHp, 1, 9999),
    gold: clampInt(raw.gold, 0, 99999999),
    score: clampInt(raw.score, 0, 999999999),
    commander: raw.commander ? {
      wx: Number(raw.commander.wx) || 0,
      wz: Number(raw.commander.wz) || 0,
      level: clampInt(raw.commander.level, 1, 999),
    } : null,
    towers: towers,
    enemies: enemies,
    updatedAt: now,
  };
}

function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  var action = String(params.action || 'rankings');
  var now = Date.now();
  var players = loadJsonProp(STORE_KEY, {});
  var accs = loadJsonProp(ACCOUNTS_KEY, {});
  var entries = Object.keys(players)
    .map(function(k) { return players[k]; })
    // 구버전 미로그인 '별수호자'(PIN 미등록) 유령 기록 표시 제외
    .filter(function(p) {
      if (p.nickname === '별수호자' && (!p.pin4 || p.pin4 === '----')) return false;
      return true;
    })
    .map(function(p) {
      var found = findAccountByPlayerId(accs, p.playerId);
      if (found && found.acc.username) p.nickname = found.acc.username;
      return p;
    });

  var activeCount = entries.filter(function(p) { return (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS; }).length;
  var notice = PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '';

  if (action === 'health') {
    return jsonOut({
      ok: true,
      service: 'star-guardian-td-gas-v4',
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
      title: p.title || '',
      bestScore: p.bestScore,
      bestEndless: p.bestEndless,
      storyCleared: p.storyCleared,
      ultraClears: p.ultraClears,
      secretCount: p.secretCount,
      mysteryCount: p.mysteryCount,
      totalPower: p.totalPower,
      deck: p.deck || [],
      online: (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS,
      inBattle: Boolean(p.inBattle && (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS),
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

    // ------------------ 회원가입 / 로그인 / 이름 변경 ------------------
    if (action === 'auth_register') {
      var uname = sanitizeText(body.username, 18, '');
      var pin4 = String(body.pin4 || '').trim();
      if (uname.length < 2) return jsonOut({ ok: false, error: '이름은 2~18자로 입력해 주세요.' });
      if (uname === '별수호자') return jsonOut({ ok: false, error: '"별수호자"는 기본 이름입니다. 나만의 고유 이름을 입력해 주세요.' });
      if (!PIN4_RE.test(pin4)) return jsonOut({ ok: false, error: '비밀번호는 숫자 4자리(0000~9999)여야 합니다.' });

      var accs = loadJsonProp(ACCOUNTS_KEY, {});
      var key = uname.toLowerCase();
      if (accs[key]) return jsonOut({ ok: false, error: '이미 사용 중인 이름입니다. 로그인을 이용해 주세요.' });

      var newPid = (typeof body.playerId === 'string' && PLAYER_ID_RE.test(body.playerId))
        ? body.playerId
        : ('sg_' + Math.random().toString(36).slice(2, 10) + now.toString(36).slice(-5));

      accs[key] = { username: uname, pin4: pin4, playerId: newPid, createdAt: now, lastLoginAt: now };
      saveJsonProp(ACCOUNTS_KEY, accs);

      // 가입 즉시 랭킹 테이블에도 정확한 이름으로 등록
      var pReg = loadJsonProp(STORE_KEY, {});
      var prevR = pReg[newPid] || {};
      pReg[newPid] = {
        playerId: newPid, nickname: uname, pin4: pin4, title: prevR.title || '',
        bestScore: prevR.bestScore || 0, bestEndless: prevR.bestEndless || 0,
        storyCleared: prevR.storyCleared || 0, ultraClears: prevR.ultraClears || 0,
        secretCount: prevR.secretCount || 0, mysteryCount: prevR.mysteryCount || 0,
        totalPower: prevR.totalPower || 0, deck: prevR.deck || [],
        inBattle: false, lastSeen: now, updatedAt: now,
      };
      savePlayers(pReg);

      return jsonOut({ ok: true, username: uname, pin4: pin4, playerId: newPid, cloudSave: null });
    }

    if (action === 'auth_login') {
      var lname = sanitizeText(body.username, 18, '');
      var lpin = String(body.pin4 || '').trim();
      if (!lname || !PIN4_RE.test(lpin)) {
        return jsonOut({ ok: false, error: '이름과 4자리 숫자 비밀번호를 정확히 입력해 주세요.' });
      }
      var accs2 = loadJsonProp(ACCOUNTS_KEY, {});
      var rec = accs2[lname.toLowerCase()];
      if (!rec) return jsonOut({ ok: false, error: '존재하지 않는 이름입니다. 아래 [회원가입]을 이용해 주세요.' });
      if (rec.pin4 !== lpin) return jsonOut({ ok: false, error: '4자리 비밀번호가 일치하지 않습니다.' });

      rec.lastLoginAt = now;
      saveJsonProp(ACCOUNTS_KEY, accs2);

      // 로그인 즉시 랭킹 닉네임도 계정 이름으로 확정 동기화
      var pLog = loadJsonProp(STORE_KEY, {});
      if (pLog[rec.playerId]) {
        pLog[rec.playerId].nickname = rec.username;
        pLog[rec.playerId].pin4 = rec.pin4;
        pLog[rec.playerId].lastSeen = now;
        savePlayers(pLog);
      }

      return jsonOut({
        ok: true,
        username: rec.username,
        pin4: rec.pin4,
        playerId: rec.playerId,
        cloudSave: loadCloudBackup(rec.playerId),
      });
    }

    if (action === 'auth_rename') {
      var rPid = String(body.playerId || '').trim();
      var rPin = String(body.pin4 || '').trim();
      var newName = sanitizeText(body.newName, 18, '');
      if (!PLAYER_ID_RE.test(rPid) || !PIN4_RE.test(rPin)) return jsonOut({ ok: false, error: '인증 정보가 올바르지 않습니다.' });
      if (newName.length < 2 || newName === '별수호자') return jsonOut({ ok: false, error: '새 이름은 2~18자의 고유 이름이어야 합니다.' });

      var accsR = loadJsonProp(ACCOUNTS_KEY, {});
      var foundR = findAccountByPlayerId(accsR, rPid);
      if (!foundR || foundR.acc.pin4 !== rPin) return jsonOut({ ok: false, error: '계정 인증에 실패했습니다.' });
      var newKey = newName.toLowerCase();
      if (newKey !== foundR.key && accsR[newKey]) return jsonOut({ ok: false, error: '이미 다른 플레이어가 사용 중인 이름입니다.' });

      delete accsR[foundR.key];
      foundR.acc.username = newName;
      accsR[newKey] = foundR.acc;
      saveJsonProp(ACCOUNTS_KEY, accsR);

      var pRen = loadJsonProp(STORE_KEY, {});
      if (pRen[rPid]) {
        pRen[rPid].nickname = newName;
        pRen[rPid].updatedAt = now;
        savePlayers(pRen);
      }
      return jsonOut({ ok: true, username: newName });
    }

    // ------------------ 관리자 전용 액션 ------------------
    if (action.indexOf('admin_') === 0) {
      if (!checkAdminPin(body.adminPin)) {
        return jsonOut({ ok: false, error: '관리자 비밀번호가 올바르지 않습니다.' });
      }

      if (action === 'admin_verify') {
        return jsonOut({ ok: true, notice: PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '' });
      }

      if (action === 'admin_rename') {
        var arPid = String(body.targetPlayerId || '').trim();
        var arName = sanitizeText(body.newName, 18, '');
        if (!PLAYER_ID_RE.test(arPid) || arName.length < 2) return jsonOut({ ok: false, error: '올바른 대상과 새 이름(2~18자)을 입력하세요.' });
        var accsA = loadJsonProp(ACCOUNTS_KEY, {});
        var fA = findAccountByPlayerId(accsA, arPid);
        if (fA) {
          var nk = arName.toLowerCase();
          if (nk !== fA.key && accsA[nk]) return jsonOut({ ok: false, error: '이미 사용 중인 이름입니다.' });
          delete accsA[fA.key];
          fA.acc.username = arName;
          accsA[nk] = fA.acc;
          saveJsonProp(ACCOUNTS_KEY, accsA);
        }
        var pAr = loadJsonProp(STORE_KEY, {});
        if (pAr[arPid]) {
          pAr[arPid].nickname = arName;
          pAr[arPid].updatedAt = now;
          savePlayers(pAr);
        }
        return jsonOut({ ok: true, targetPlayerId: arPid, newName: arName });
      }

      if (action === 'admin_list') {
        var allP = loadJsonProp(STORE_KEY, {});
        var allA = loadJsonProp(ACCOUNTS_KEY, {});
        var giftsMap = loadJsonProp(GIFTS_KEY, {});
        var pinByPid = {};
        Object.keys(allA).forEach(function(k) {
          pinByPid[allA[k].playerId] = { username: allA[k].username, pin4: allA[k].pin4 };
        });

        var list = Object.keys(allP)
          .map(function(k) {
            var p = allP[k];
            var accInfo = pinByPid[p.playerId] || null;
            var isOn = (now - (p.lastSeen || 0)) <= ACTIVE_WINDOW_MS;
            return {
              playerId: p.playerId,
              nickname: accInfo ? accInfo.username : p.nickname,
              pin4: accInfo ? accInfo.pin4 : (p.pin4 || '----'),
              bestScore: p.bestScore || 0,
              bestEndless: p.bestEndless || 0,
              storyCleared: p.storyCleared || 0,
              ultraClears: p.ultraClears || 0,
              secretCount: p.secretCount || 0,
              mysteryCount: p.mysteryCount || 0,
              deck: p.deck || [],
              online: isOn,
              inBattle: Boolean(isOn && p.inBattle),
              lastSeen: p.lastSeen || 0,
              pendingGiftCount: Array.isArray(giftsMap[p.playerId]) ? giftsMap[p.playerId].length : 0,
            };
          })
          .filter(function(p) { return !(p.nickname === '별수호자' && p.pin4 === '----'); });

        list.sort(function(a, b) {
          return (b.inBattle ? 1 : 0) - (a.inBattle ? 1 : 0) || (b.online ? 1 : 0) - (a.online ? 1 : 0) || b.lastSeen - a.lastSeen;
        });
        return jsonOut({
          ok: true,
          serverTime: now,
          players: list,
          notice: PropertiesService.getScriptProperties().getProperty(NOTICE_KEY) || '',
        });
      }

      if (action === 'admin_spectate') {
        var spId = String(body.targetPlayerId || '').trim();
        var cache = CacheService.getScriptCache();
        var snapRaw = cache.get('LIVE_B_' + spId);
        var snap = snapRaw ? JSON.parse(snapRaw) : null;
        var pAll2 = loadJsonProp(STORE_KEY, {});
        var pInfo = pAll2[spId] || null;
        return jsonOut({
          ok: true,
          serverTime: now,
          player: pInfo ? { playerId: pInfo.playerId, nickname: pInfo.nickname, online: (now - (pInfo.lastSeen || 0)) <= ACTIVE_WINDOW_MS } : null,
          battle: snap,
        });
      }

      if (action === 'admin_spawn') {
        var spTarget = String(body.targetPlayerId || '').trim();
        if (!PLAYER_ID_RE.test(spTarget)) return jsonOut({ ok: false, error: '잘못된 대상 playerId입니다.' });
        var cmd = {
          id: 'cmd_' + now + '_' + Math.floor(Math.random() * 9999),
          kind: sanitizeText(body.kind, 24, 'boss'),
          count: clampInt(body.count, 1, 30),
          hpMult: Math.max(0.5, Math.min(20, Number(body.hpMult) || 1)),
          message: sanitizeText(body.message, 80, '관리자가 전장에 이벤트를 발동했습니다!'),
          sentAt: now,
        };
        var cMap = loadJsonProp(LIVE_CMDS_KEY, {});
        if (!Array.isArray(cMap[spTarget])) cMap[spTarget] = [];
        cMap[spTarget].push(cmd);
        saveJsonProp(LIVE_CMDS_KEY, cMap);
        return jsonOut({ ok: true, command: cmd });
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
          Object.keys(pAll).forEach(function(id) {
            if (!Array.isArray(gMap[id])) gMap[id] = [];
            gMap[id].push(gift);
            countSent++;
          });
        } else {
          if (!PLAYER_ID_RE.test(targetId)) return jsonOut({ ok: false, error: '잘못된 대상 playerId입니다.' });
          if (!Array.isArray(gMap[targetId])) gMap[targetId] = [];
          gMap[targetId].push(gift);
          countSent = 1;
        }
        saveJsonProp(GIFTS_KEY, gMap);
        return jsonOut({ ok: true, deliveredCount: countSent, gift: gift });
      }

      if (action === 'admin_delete') {
        var delId = String(body.targetPlayerId || '').trim();
        var pStore = loadJsonProp(STORE_KEY, {});
        if (delId === 'ALL_OFFLINE') {
          var removed = 0;
          Object.keys(pStore).forEach(function(k) {
            if ((now - (pStore[k].lastSeen || 0)) > ACTIVE_WINDOW_MS) { delete pStore[k]; removed++; }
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

    // ------------------ 일반 플레이어 실시간 랭킹/전투/클라우드 세이브 동기화 ------------------
    var playerId = typeof body.playerId === 'string' ? body.playerId.trim() : '';
    if (!PLAYER_ID_RE.test(playerId)) return jsonOut({ ok: false, error: 'Invalid playerId format' });

    var accsS = loadJsonProp(ACCOUNTS_KEY, {});
    var foundAcc = findAccountByPlayerId(accsS, playerId);
    var incomingPin = PIN4_RE.test(String(body.pin4 || '')) ? String(body.pin4) : '';
    var incomingNick = sanitizeText(body.nickname, 18, '');

    // 미로그인 구버전 유령 '별수호자' 동기화는 저장하지 않고 무시!
    if (!foundAcc && !incomingPin && (!incomingNick || incomingNick === '별수호자')) {
      return jsonOut({ ok: true, ignoredGuest: true });
    }

    var resolvedNick = foundAcc ? foundAcc.acc.username : (incomingNick || '별수호자');
    var resolvedPin = foundAcc ? foundAcc.acc.pin4 : (incomingPin || '----');

    var players = loadJsonProp(STORE_KEY, {});
    var prev = players[playerId] || {};
    var deck = sanitizeDeck(body.deck);
    var liveSnap = sanitizeLiveBattle(body.liveBattle, now);

    var cache2 = CacheService.getScriptCache();
    if (liveSnap) cache2.put('LIVE_B_' + playerId, JSON.stringify(liveSnap), 120);
    else if (body.liveBattle === null) cache2.remove('LIVE_B_' + playerId);

    if (body.cloudSave && typeof body.cloudSave === 'object') {
      saveCloudBackup(playerId, body.cloudSave);
    }

    var nextEntry = {
      playerId: playerId,
      nickname: resolvedNick,
      pin4: resolvedPin,
      title: sanitizeText(body.title, 20, prev.title || ''),
      bestScore: Math.max(prev.bestScore || 0, clampInt(body.bestScore, 0, 999999999)),
      bestEndless: Math.max(prev.bestEndless || 0, clampInt(body.bestEndless, 0, 9999)),
      storyCleared: Math.max(prev.storyCleared || 0, clampInt(body.storyCleared, 0, 100)),
      ultraClears: Math.max(prev.ultraClears || 0, clampInt(body.ultraClears, 0, 9999)),
      secretCount: Math.max(prev.secretCount || 0, clampInt(body.secretCount, 0, 100)),
      mysteryCount: Math.max(prev.mysteryCount || 0, clampInt(body.mysteryCount, 0, 30)),
      totalPower: Math.max(prev.totalPower || 0, clampInt(body.totalPower, 0, 999999999)),
      deck: deck.length > 0 ? deck : (prev.deck || []),
      inBattle: Boolean(liveSnap),
      lastSeen: now,
      updatedAt: now,
    };

    players[playerId] = nextEntry;
    savePlayers(players);

    var pendingGifts = [];
    var allGifts = loadJsonProp(GIFTS_KEY, {});
    if (Array.isArray(allGifts[playerId]) && allGifts[playerId].length > 0) {
      pendingGifts = allGifts[playerId];
      delete allGifts[playerId];
      saveJsonProp(GIFTS_KEY, allGifts);
    }

    var liveCommands = [];
    var allCmds = loadJsonProp(LIVE_CMDS_KEY, {});
    if (Array.isArray(allCmds[playerId]) && allCmds[playerId].length > 0) {
      liveCommands = allCmds[playerId];
      delete allCmds[playerId];
      saveJsonProp(LIVE_CMDS_KEY, allCmds);
    }

    var entries = Object.keys(players)
      .map(function(k) { return players[k]; })
      .filter(function(p) { return !(p.nickname === '별수호자' && (!p.pin4 || p.pin4 === '----')); });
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
      liveCommands: liveCommands,
      player: nextEntry,
    });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}
