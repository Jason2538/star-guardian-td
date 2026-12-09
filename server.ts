import express, { Request, Response, NextFunction } from 'express';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT_DIR = path.basename(__dirname) === 'dist' ? path.resolve(__dirname, '..') : __dirname;
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(ROOT_DIR, 'data');
const RANKINGS_FILE = path.join(DATA_DIR, 'rankings.json');
const INDEX_HTML = path.join(ROOT_DIR, 'index.html');
const ACTIVE_WINDOW_MS = 90_000; // 90초 이내 활동 시 접속 중 표시
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 60; // IP당 분당 최대 60회

const PLAYER_ID_RE = /^[a-zA-Z0-9_-]{6,48}$/;
const HERO_ID_RE = /^[a-z0-9_]{2,32}$/;
const ALLOWED_VOICES = new Set(['Kore', 'Puck', 'Zephyr', 'Charon', 'Aoede', 'Fenrir']);
const ALLOWED_LANGS = new Set(['auto', 'ko', 'en', 'ja', 'zh', 'es', 'fr', 'de', 'vi', 'th', 'id', 'pt', 'ru']);

interface RankingEntry {
  playerId: string;
  nickname: string;
  pin4?: string;
  title?: string;
  bestScore: number;
  bestEndless: number;
  storyCleared: number;
  ultraClears: number;
  secretCount: number;
  mysteryCount: number;
  totalPower: number;
  deck: string[];
  inBattle?: boolean;
  lastSeen: number;
  updatedAt: number;
}

interface AccountRecord {
  username: string;
  pin4: string;
  playerId: string;
  createdAt: number;
  lastLoginAt: number;
}

interface LiveCommand {
  id: string;
  kind: string;
  count: number;
  hpMult: number;
  message: string;
  sentAt: number;
}

interface AdminGift {
  id: string;
  gems: number;
  shards: number;
  cores: number;
  crystals: number;
  heroId: string;
  luckMult: number;
  luckMinutes: number;
  unlockSlot6: boolean;
  message: string;
  sentAt: number;
}

interface RankingsStore {
  version: number;
  players: Record<string, RankingEntry>;
  accounts: Record<string, AccountRecord>;
  saves: Record<string, Record<string, unknown>>;
  gifts: Record<string, AdminGift[]>;
  liveCommands: Record<string, LiveCommand[]>;
  notice: string;
}

const ADMIN_PIN = process.env.ADMIN_PIN || 'star2026';
const PIN4_RE = /^\d{4}$/;
let store: RankingsStore = { version: 4, players: {}, accounts: {}, saves: {}, gifts: {}, liveCommands: {}, notice: '' };
const liveBattleSnapshots = new Map<string, Record<string, unknown>>();
let saveInFlight: Promise<void> = Promise.resolve();

// ---------------------------------------------------------------------------
// 보안 유틸리티
// ---------------------------------------------------------------------------
function sanitizeNickname(raw: unknown): string {
  if (typeof raw !== 'string') return '별수호자';
  // HTML 태그, 꺾쇠, 제어문자 제거
  const cleaned = raw
    .replace(/<[^>]*>/g, '')
    .replace(/[<>'"`\\]/g, '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 18);
  return cleaned || '별수호자';
}

function clampInt(raw: unknown, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function sanitizeDeck(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && HERO_ID_RE.test(item)) {
      out.push(item);
      if (out.length >= 6) break;
    }
  }
  return out;
}

// IP당 분당 60회 Rate Limiter
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function rateLimitMiddleware(req: Request, res: Response, next: NextFunction): void {
  const ip = getClientIp(req);
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMIT_MAX) {
    res.status(429).json({ ok: false, error: 'Too many requests. Please slow down.' });
    return;
  }
  // 메모리 누수 방지
  if (rateBuckets.size > 5000) {
    for (const [key, val] of rateBuckets) {
      if (now >= val.resetAt) rateBuckets.delete(key);
    }
  }
  next();
}

// ---------------------------------------------------------------------------
// 디스크 영구 저장 (Atomic Rename)
// ---------------------------------------------------------------------------
async function loadRankings(): Promise<void> {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const raw = await fs.readFile(RANKINGS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<RankingsStore>;
    if (parsed && typeof parsed.players === 'object' && parsed.players !== null) {
      store = {
        version: 4,
        players: parsed.players,
        accounts: (parsed.accounts && typeof parsed.accounts === 'object') ? parsed.accounts : {},
        saves: (parsed.saves && typeof parsed.saves === 'object') ? parsed.saves : {},
        gifts: (parsed.gifts && typeof parsed.gifts === 'object') ? parsed.gifts : {},
        liveCommands: (parsed.liveCommands && typeof parsed.liveCommands === 'object') ? parsed.liveCommands : {},
        notice: typeof parsed.notice === 'string' ? parsed.notice : '',
      };
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      console.warn('[Rankings] Failed to load rankings.json, starting fresh:', err);
    }
    store = { version: 4, players: {}, accounts: {}, saves: {}, gifts: {}, liveCommands: {}, notice: '' };
  }
}

function persistRankings(): Promise<void> {
  saveInFlight = saveInFlight.then(async () => {
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const tmpPath = `${RANKINGS_FILE}.${process.pid}.${Date.now()}.tmp`;
      const payload = JSON.stringify(store, null, 2);
      await fs.writeFile(tmpPath, payload, 'utf8');
      await fs.rename(tmpPath, RANKINGS_FILE);
    } catch (err) {
      console.error('[Rankings] Atomic save error:', err);
    }
  });
  return saveInFlight;
}

// ---------------------------------------------------------------------------
// Express App
// ---------------------------------------------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));

// CORS 허용 (개발/로컬 연동 편의)
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

// 헬스체크
app.get('/api/health', (_req: Request, res: Response) => {
  const now = Date.now();
  const entries = Object.values(store.players);
  const activeCount = entries.filter((p) => now - p.lastSeen <= ACTIVE_WINDOW_MS).length;
  res.json({
    ok: true,
    service: 'star-guardian-td',
    serverTime: now,
    totalPlayers: entries.length,
    activePlayers: activeCount,
    liveTranslateConfigured: Boolean(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
  });
});

// 실시간 전체 랭킹 조회
app.get('/api/rankings', rateLimitMiddleware, (req: Request, res: Response) => {
  const now = Date.now();
  const sort = String(req.query.sort || 'score');
  const limit = clampInt(req.query.limit ?? 100, 1, 200);
  const entries = Object.values(store.players);
  const activeCount = entries.filter((p) => now - p.lastSeen <= ACTIVE_WINDOW_MS).length;

  const sorted = [...entries].sort((a, b) => {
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

  const rankings = sorted.slice(0, limit).map((p, idx) => ({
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
    deck: p.deck,
    online: now - p.lastSeen <= ACTIVE_WINDOW_MS,
    lastSeen: p.lastSeen,
  }));

  res.json({
    ok: true,
    serverTime: now,
    activeCount,
    totalCount: entries.length,
    sort,
    rankings,
  });
});

// 실시간 랭킹 동기화
app.post('/api/rankings/sync', rateLimitMiddleware, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const playerId = typeof body.playerId === 'string' ? body.playerId.trim() : '';
  if (!PLAYER_ID_RE.test(playerId)) {
    res.status(400).json({ ok: false, error: 'Invalid playerId format' });
    return;
  }

  const now = Date.now();
  const prev = store.players[playerId];
  const nickname = sanitizeNickname(body.nickname);
  const incomingScore = clampInt(body.bestScore, 0, 999_999_999);
  const incomingEndless = clampInt(body.bestEndless, 0, 9999);
  const incomingStory = clampInt(body.storyCleared, 0, 100);
  const incomingUltra = clampInt(body.ultraClears, 0, 9999);
  const incomingSecret = clampInt(body.secretCount, 0, 100);
  const incomingMystery = clampInt(body.mysteryCount, 0, 20);
  const incomingPower = clampInt(body.totalPower, 0, 999_999_999);
  const deck = sanitizeDeck(body.deck);

  const liveBattle = (body.liveBattle && typeof body.liveBattle === 'object' && (body.liveBattle as Record<string, unknown>).inBattle)
    ? { ...(body.liveBattle as Record<string, unknown>), updatedAt: now }
    : null;
  if (liveBattle) liveBattleSnapshots.set(playerId, liveBattle);
  else if (body.liveBattle === null) liveBattleSnapshots.delete(playerId);

  const nextEntry: RankingEntry = {
    playerId,
    nickname,
    pin4: PIN4_RE.test(String(body.pin4 || '')) ? String(body.pin4) : (prev?.pin4 || '----'),
    title: typeof body.title === 'string' ? sanitizeNickname(body.title) : (prev?.title || ''),
    // 단조 증가(Math.max)로 최고 기록 보호
    bestScore: Math.max(prev?.bestScore ?? 0, incomingScore),
    bestEndless: Math.max(prev?.bestEndless ?? 0, incomingEndless),
    storyCleared: Math.max(prev?.storyCleared ?? 0, incomingStory),
    ultraClears: Math.max(prev?.ultraClears ?? 0, incomingUltra),
    secretCount: Math.max(prev?.secretCount ?? 0, incomingSecret),
    mysteryCount: Math.max(prev?.mysteryCount ?? 0, incomingMystery),
    totalPower: Math.max(prev?.totalPower ?? 0, incomingPower),
    deck: deck.length > 0 ? deck : prev?.deck ?? [],
    inBattle: Boolean(liveBattle),
    lastSeen: now,
    updatedAt: now,
  };

  if (body.cloudSave && typeof body.cloudSave === 'object') {
    store.saves[playerId] = body.cloudSave as Record<string, unknown>;
  }
  store.players[playerId] = nextEntry;

  const pendingGifts = Array.isArray(store.gifts[playerId]) ? store.gifts[playerId] : [];
  if (pendingGifts.length > 0) delete store.gifts[playerId];
  const liveCommands = Array.isArray(store.liveCommands[playerId]) ? store.liveCommands[playerId] : [];
  if (liveCommands.length > 0) delete store.liveCommands[playerId];

  await persistRankings();

  const entries = Object.values(store.players);
  const activeCount = entries.filter((p) => now - p.lastSeen <= ACTIVE_WINDOW_MS).length;
  const sortedByScore = [...entries].sort(
    (a, b) => b.bestScore - a.bestScore || b.bestEndless - a.bestEndless || b.storyCleared - a.storyCleared
  );
  const myRank = sortedByScore.findIndex((p) => p.playerId === playerId) + 1;

  res.json({
    ok: true,
    serverTime: now,
    myRank,
    activeCount,
    totalCount: entries.length,
    notice: store.notice || '',
    pendingGifts,
    liveCommands,
    player: nextEntry,
  });
});

// 회원가입 / 로그인 (이름 + 4자리 비밀번호)
app.post('/api/auth', rateLimitMiddleware, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const action = String(body.action || '');
  const now = Date.now();
  const uname = sanitizeNickname(body.username);
  const pin4 = String(body.pin4 || '').trim();
  const key = uname.toLowerCase();

  if (action === 'auth_register') {
    if (uname.length < 2) { res.json({ ok: false, error: '이름은 2~18자로 입력해 주세요.' }); return; }
    if (!PIN4_RE.test(pin4)) { res.json({ ok: false, error: '비밀번호는 숫자 4자리(0000~9999)여야 합니다.' }); return; }
    if (store.accounts[key]) { res.json({ ok: false, error: '이미 사용 중인 이름입니다. 로그인을 이용해 주세요.' }); return; }
    const newPid = (typeof body.playerId === 'string' && PLAYER_ID_RE.test(body.playerId))
      ? body.playerId
      : `sg_${Math.random().toString(36).slice(2, 10)}${now.toString(36).slice(-5)}`;
    store.accounts[key] = { username: uname, pin4, playerId: newPid, createdAt: now, lastLoginAt: now };
    await persistRankings();
    res.json({ ok: true, username: uname, pin4, playerId: newPid });
    return;
  }

  if (action === 'auth_login') {
    const rec = store.accounts[key];
    if (!rec) { res.json({ ok: false, error: '존재하지 않는 이름입니다. 아래 [회원가입]을 이용해 주세요.' }); return; }
    if (rec.pin4 !== pin4) { res.json({ ok: false, error: '4자리 비밀번호가 일치하지 않습니다.' }); return; }
    rec.lastLoginAt = now;
    await persistRankings();
    res.json({ ok: true, username: rec.username, pin4: rec.pin4, playerId: rec.playerId, cloudSave: store.saves[rec.playerId] || null });
    return;
  }

  if (action === 'auth_rename') {
    const rPid = String(body.playerId || '').trim();
    const newName = sanitizeNickname(body.newName);
    if (!PLAYER_ID_RE.test(rPid) || !PIN4_RE.test(pin4) || newName.length < 2 || newName === '별수호자') {
      res.json({ ok: false, error: '올바른 이름(2~18자)을 입력해 주세요.' });
      return;
    }
    const foundKey = Object.keys(store.accounts).find((k) => store.accounts[k].playerId === rPid);
    if (!foundKey || store.accounts[foundKey].pin4 !== pin4) {
      res.json({ ok: false, error: '계정 인증에 실패했습니다.' });
      return;
    }
    const newKey = newName.toLowerCase();
    if (newKey !== foundKey && store.accounts[newKey]) {
      res.json({ ok: false, error: '이미 사용 중인 이름입니다.' });
      return;
    }
    const acc = store.accounts[foundKey];
    delete store.accounts[foundKey];
    acc.username = newName;
    store.accounts[newKey] = acc;
    if (store.players[rPid]) store.players[rPid].nickname = newName;
    await persistRankings();
    res.json({ ok: true, username: newName });
    return;
  }

  res.status(400).json({ ok: false, error: 'Invalid auth action' });
});

// 관리자 API (접속자/과거 접속자 관리 · 보상 지급 · 삭제 · 공지)
app.post('/api/admin', rateLimitMiddleware, async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (typeof body.adminPin !== 'string' || body.adminPin !== ADMIN_PIN) {
    res.status(403).json({ ok: false, error: '관리자 비밀번호가 올바르지 않습니다.' });
    return;
  }
  const action = String(body.action || '');
  const now = Date.now();

  if (action === 'admin_verify') {
    res.json({ ok: true, notice: store.notice || '' });
    return;
  }

  if (action === 'admin_rename') {
    const arPid = String(body.targetPlayerId || '').trim();
    const arName = sanitizeNickname(body.newName);
    if (!PLAYER_ID_RE.test(arPid) || arName.length < 2) {
      res.json({ ok: false, error: '올바른 대상과 새 이름을 입력하세요.' });
      return;
    }
    const fk = Object.keys(store.accounts).find((k) => store.accounts[k].playerId === arPid);
    if (fk) {
      const nk = arName.toLowerCase();
      if (nk !== fk && store.accounts[nk]) { res.json({ ok: false, error: '이미 사용 중인 이름입니다.' }); return; }
      const acc = store.accounts[fk];
      delete store.accounts[fk];
      acc.username = arName;
      store.accounts[nk] = acc;
    }
    if (store.players[arPid]) store.players[arPid].nickname = arName;
    await persistRankings();
    res.json({ ok: true, targetPlayerId: arPid, newName: arName });
    return;
  }

  if (action === 'admin_list') {
    const pinByPid = new Map<string, string>();
    for (const acc of Object.values(store.accounts)) pinByPid.set(acc.playerId, acc.pin4);
    const players = Object.values(store.players)
      .map((p) => {
        const isOn = now - p.lastSeen <= ACTIVE_WINDOW_MS;
        return {
          ...p,
          pin4: pinByPid.get(p.playerId) || p.pin4 || '----',
          online: isOn,
          inBattle: Boolean(isOn && p.inBattle),
          pendingGiftCount: Array.isArray(store.gifts[p.playerId]) ? store.gifts[p.playerId].length : 0,
        };
      })
      .sort((a, b) => (b.inBattle ? 1 : 0) - (a.inBattle ? 1 : 0) || (b.online ? 1 : 0) - (a.online ? 1 : 0) || b.lastSeen - a.lastSeen);
    res.json({ ok: true, serverTime: now, players, notice: store.notice || '' });
    return;
  }

  if (action === 'admin_spectate') {
    const spId = String(body.targetPlayerId || '').trim();
    const pInfo = store.players[spId] || null;
    res.json({
      ok: true,
      serverTime: now,
      player: pInfo ? { playerId: pInfo.playerId, nickname: pInfo.nickname, online: now - pInfo.lastSeen <= ACTIVE_WINDOW_MS } : null,
      battle: liveBattleSnapshots.get(spId) || null,
    });
    return;
  }

  if (action === 'admin_spawn') {
    const spTarget = String(body.targetPlayerId || '').trim();
    if (!PLAYER_ID_RE.test(spTarget)) { res.status(400).json({ ok: false, error: '잘못된 대상 playerId입니다.' }); return; }
    const cmd: LiveCommand = {
      id: `cmd_${now}_${Math.floor(Math.random() * 9999)}`,
      kind: sanitizeNickname(body.kind || 'boss'),
      count: clampInt(body.count, 1, 30),
      hpMult: Math.max(0.5, Math.min(20, Number(body.hpMult) || 1)),
      message: sanitizeNickname(body.message || '관리자가 전장에 이벤트를 발동했습니다!'),
      sentAt: now,
    };
    if (!Array.isArray(store.liveCommands[spTarget])) store.liveCommands[spTarget] = [];
    store.liveCommands[spTarget].push(cmd);
    await persistRankings();
    res.json({ ok: true, command: cmd });
    return;
  }

  if (action === 'admin_gift') {
    const targetId = String(body.targetPlayerId || '').trim();
    const gift: AdminGift = {
      id: `g_${now}_${Math.floor(Math.random() * 9999)}`,
      gems: clampInt(body.gems, 0, 10_000_000),
      shards: clampInt(body.shards, 0, 100_000),
      cores: clampInt(body.cores, 0, 100_000),
      crystals: clampInt(body.crystals, 0, 100_000),
      heroId: typeof body.heroId === 'string' && HERO_ID_RE.test(body.heroId) ? body.heroId : '',
      luckMult: clampInt(body.luckMult, 0, 10),
      luckMinutes: clampInt(body.luckMinutes, 0, 1440),
      unlockSlot6: Boolean(body.unlockSlot6),
      message: sanitizeNickname(body.message || '관리자 특별 선물'),
      sentAt: now,
    };
    let count = 0;
    if (targetId === 'ALL') {
      for (const id of Object.keys(store.players)) {
        if (!Array.isArray(store.gifts[id])) store.gifts[id] = [];
        store.gifts[id].push(gift);
        count++;
      }
    } else if (PLAYER_ID_RE.test(targetId)) {
      if (!Array.isArray(store.gifts[targetId])) store.gifts[targetId] = [];
      store.gifts[targetId].push(gift);
      count = 1;
    } else {
      res.status(400).json({ ok: false, error: '잘못된 대상 playerId입니다.' });
      return;
    }
    await persistRankings();
    res.json({ ok: true, deliveredCount: count, gift });
    return;
  }

  if (action === 'admin_delete') {
    const delId = String(body.targetPlayerId || '').trim();
    if (delId === 'ALL_OFFLINE') {
      let removed = 0;
      for (const [k, p] of Object.entries(store.players)) {
        if (now - p.lastSeen > ACTIVE_WINDOW_MS) {
          delete store.players[k];
          removed++;
        }
      }
      await persistRankings();
      res.json({ ok: true, removed });
      return;
    }
    if (store.players[delId]) {
      delete store.players[delId];
      await persistRankings();
      res.json({ ok: true, removed: 1 });
      return;
    }
    res.status(404).json({ ok: false, error: '해당 플레이어를 찾을 수 없습니다.' });
    return;
  }

  if (action === 'admin_notice') {
    store.notice = typeof body.notice === 'string' ? body.notice.replace(/<[^>]*>/g, '').trim().slice(0, 120) : '';
    await persistRankings();
    res.json({ ok: true, notice: store.notice });
    return;
  }

  res.status(400).json({ ok: false, error: 'Unknown admin action' });
});

// 정적 index.html 서빙 (민감한 파일 차단)
app.get('/', (_req: Request, res: Response) => {
  res.sendFile(INDEX_HTML, { dotfiles: 'allow' });
});

app.get('/index.html', (_req: Request, res: Response) => {
  res.sendFile(INDEX_HTML, { dotfiles: 'allow' });
});

// ---------------------------------------------------------------------------
// HTTP + WebSocket Server (/ws/live-translate)
// ---------------------------------------------------------------------------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws/live-translate' });

interface ClientStartMsg {
  type: 'start';
  sourceLang?: string;
  targetLang?: string;
  voiceMode?: 'mirror' | 'preset';
  voiceName?: string;
}

interface ClientAudioMsg {
  type: 'audio';
  data?: string;
}

interface ClientStopMsg {
  type: 'stop';
}

type ClientLiveMsg = ClientStartMsg | ClientAudioMsg | ClientStopMsg;

function safeSend(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

wss.on('connection', (clientWs: WebSocket) => {
  let upstreamWs: WebSocket | null = null;
  let setupComplete = false;
  let pendingAudio: string[] = [];

  const closeUpstream = () => {
    setupComplete = false;
    pendingAudio = [];
    if (upstreamWs) {
      try {
        upstreamWs.close();
      } catch {
        // ignore
      }
      upstreamWs = null;
    }
  };

  const connectUpstream = (cfg: ClientStartMsg, modelName: string, allowFallback: boolean) => {
    const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
    if (!apiKey) {
      safeSend(clientWs, {
        type: 'status',
        status: 'no_api_key',
        message: '서버에 GEMINI_API_KEY가 설정되어 있지 않아 실시간 음성 번역 API에 연결할 수 없습니다.',
      });
      return;
    }

    closeUpstream();
    const targetLang = ALLOWED_LANGS.has(String(cfg.targetLang)) ? String(cfg.targetLang) : 'en';
    const sourceLang = ALLOWED_LANGS.has(String(cfg.sourceLang)) ? String(cfg.sourceLang) : 'auto';
    const voiceMode = cfg.voiceMode === 'preset' ? 'preset' : 'mirror';
    const voiceName = ALLOWED_VOICES.has(String(cfg.voiceName)) ? String(cfg.voiceName) : 'Kore';

    const endpoint =
      `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent` +
      `?key=${encodeURIComponent(apiKey)}`;

    const ws = new WebSocket(endpoint);
    upstreamWs = ws;

    ws.on('open', () => {
      const generationConfig: Record<string, unknown> = {
        responseModalities: ['AUDIO'],
        translationConfig: {
          targetLanguageCode: targetLang === 'auto' ? 'en' : targetLang,
          echoTargetLanguage: true,
        },
      };
      if (voiceMode === 'preset') {
        generationConfig.speechConfig = {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName },
          },
        };
      }

      const setupPayload: Record<string, unknown> = {
        setup: {
          model: modelName.startsWith('models/') ? modelName : `models/${modelName}`,
          generationConfig,
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
      };

      if (sourceLang !== 'auto') {
        (setupPayload.setup as Record<string, unknown>).systemInstruction = {
          parts: [
            {
              text: `Translate spoken ${sourceLang} audio accurately into ${targetLang}. Speak only the natural translation.`,
            },
          ],
        };
      }

      ws.send(JSON.stringify(setupPayload));
      safeSend(clientWs, {
        type: 'status',
        status: 'connecting',
        model: modelName,
        targetLang,
        voiceMode,
      });
    });

    ws.on('message', (raw: Buffer | string) => {
      try {
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        const msg = JSON.parse(text) as Record<string, unknown>;

        if (msg.setupComplete) {
          setupComplete = true;
          safeSend(clientWs, { type: 'status', status: 'ready', model: modelName });
          while (pendingAudio.length > 0 && ws.readyState === WebSocket.OPEN) {
            const chunk = pendingAudio.shift()!;
            ws.send(
              JSON.stringify({
                realtimeInput: {
                  audio: { data: chunk, mimeType: 'audio/pcm;rate=16000' },
                },
              })
            );
          }
          return;
        }

        const sc = msg.serverContent as Record<string, unknown> | undefined;
        if (!sc) return;

        if (sc.interrupted) {
          safeSend(clientWs, { type: 'interrupted' });
        }

        const inTr = sc.inputTranscription as { text?: string } | undefined;
        if (inTr?.text) {
          safeSend(clientWs, { type: 'transcript', role: 'source', text: inTr.text });
        }

        const outTr = sc.outputTranscription as { text?: string } | undefined;
        if (outTr?.text) {
          safeSend(clientWs, { type: 'transcript', role: 'target', text: outTr.text });
        }

        const modelTurn = sc.modelTurn as { parts?: Array<Record<string, unknown>> } | undefined;
        if (Array.isArray(modelTurn?.parts)) {
          for (const part of modelTurn.parts) {
            const inlineData = part.inlineData as { data?: string; mimeType?: string } | undefined;
            if (inlineData?.data) {
              safeSend(clientWs, {
                type: 'audio',
                data: inlineData.data,
                mimeType: inlineData.mimeType || 'audio/pcm;rate=24000',
              });
            }
          }
        }
      } catch (err) {
        console.error('[LiveTranslate] Upstream parse error:', err);
      }
    });

    ws.on('close', (code: number, reasonBuf: Buffer) => {
      const reason = reasonBuf.toString('utf8');
      if (allowFallback && !setupComplete && modelName === 'gemini-4-live-translate') {
        connectUpstream(cfg, 'gemini-3.5-live-translate-preview', false);
        return;
      }
      setupComplete = false;
      if (upstreamWs === ws) upstreamWs = null;
      safeSend(clientWs, {
        type: 'status',
        status: 'closed',
        code,
        message: reason || '실시간 번역 연결이 종료되었습니다.',
      });
    });

    ws.on('error', (err: Error) => {
      safeSend(clientWs, {
        type: 'error',
        message: `Live API 연결 오류: ${err.message}`,
      });
    });
  };

  clientWs.on('message', (raw: Buffer | string) => {
    try {
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      const msg = JSON.parse(text) as ClientLiveMsg;
      if (msg.type === 'start') {
        const primaryModel = process.env.GEMINI_LIVE_TRANSLATE_MODEL || 'gemini-4-live-translate';
        connectUpstream(msg, primaryModel, true);
      } else if (msg.type === 'audio' && typeof msg.data === 'string' && msg.data.length > 0) {
        if (upstreamWs && upstreamWs.readyState === WebSocket.OPEN && setupComplete) {
          upstreamWs.send(
            JSON.stringify({
              realtimeInput: {
                audio: { data: msg.data, mimeType: 'audio/pcm;rate=16000' },
              },
            })
          );
        } else if (pendingAudio.length < 30) {
          pendingAudio.push(msg.data);
        }
      } else if (msg.type === 'stop') {
        closeUpstream();
        safeSend(clientWs, { type: 'status', status: 'stopped' });
      }
    } catch {
      safeSend(clientWs, { type: 'error', message: '잘못된 WebSocket 메시지 형식입니다.' });
    }
  });

  clientWs.on('close', () => {
    closeUpstream();
  });
});

// ---------------------------------------------------------------------------
// Start Server
// ---------------------------------------------------------------------------
await loadRankings();
server.listen(PORT, () => {
  console.log(`[Star Guardian TD] Server listening on http://localhost:${PORT}`);
});
