import express from 'express';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require('ws');

import { db } from './db.js';
import {
  createGuest,
  createRoom,
  getRoom,
  getRoomsByCategory,
  addParticipant,
  getParticipant,
  getParticipantBySocket,
  getParticipantsInRoom,
  removeParticipant,
  setMute,
  setSocketId,
  clearSocketId,
  getOnePersonRooms,
  getTwoThreePersonRooms,
  getParticipantCount,
  deleteEmptyRooms,
  createReport,
  createBlock,
  getSetting,
  setSetting,
  getAllSettings,
  seedDefaultSettings,
} from './db.js';

const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const PORT = process.env.PORT || 3000;
const app = express();
app.use(cors({ origin: CORS_ORIGIN }));
app.use((req, res, next) => {
  const ip = req.ip || req.connection.remoteAddress || 'unknown';
  if (!rateLimit(ip)) {
    return res.status(429).json({ error: 'Too many requests' });
  }
  next();
});
app.use(express.json());

// 管理画面API: 統計
app.get('/api/admin/stats', (_req, res) => {
  try {
    const totalGuests = db.prepare('SELECT COUNT(*) AS c FROM guests').get().c;
    const totalRooms = db.prepare('SELECT COUNT(*) AS c FROM rooms').get().c;
    const activeRooms = db.prepare(`
      SELECT COUNT(DISTINCT room_id) AS c FROM participants
    `).get().c;
    const totalReports = db.prepare('SELECT COUNT(*) AS c FROM reports').get().c;
    const totalBlocks = db.prepare('SELECT COUNT(*) AS c FROM blocks').get().c;
    const totalParticipants = db.prepare('SELECT COUNT(*) AS c FROM participants').get().c;

    const roomsByCategory = db.prepare(`
      SELECT category, COUNT(*) AS c FROM rooms GROUP BY category ORDER BY c DESC
    `).all();

    const roomsByMode = db.prepare(`
      SELECT mode, COUNT(*) AS c FROM rooms GROUP BY mode
    `).all();

    // 過去24時間のゲスト増加
    const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const newGuests24h = db.prepare(
      'SELECT COUNT(*) AS c FROM guests WHERE created_at >= ?'
    ).get(dayAgo).c;

    res.json({
      totalGuests,
      totalRooms,
      activeRooms,
      totalParticipants,
      totalReports,
      totalBlocks,
      newGuests24h,
      roomsByCategory,
      roomsByMode,
    });
  } catch (err) {
    console.error('[admin stats] error:', err);
    res.status(500).json({ error: 'Failed to load stats' });
  }
});

// 管理画面API: 設定取得
app.get('/api/admin/settings', (_req, res) => {
  try {
    const settings = getAllSettings();
    const map = {};
    for (const s of settings) {
      map[s.key] = s.value;
    }
    res.json(map);
  } catch (err) {
    console.error('[admin settings] error:', err);
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// 管理画面API: 設定更新
app.post('/api/admin/settings', (req, res) => {
  try {
    const { key, value } = req.body;
    if (!key || value === undefined) {
      return res.status(400).json({ error: 'key and value required' });
    }
    setSetting(key, String(value));
    res.json({ success: true, key, value });
  } catch (err) {
    console.error('[admin settings update] error:', err);
    res.status(500).json({ error: 'Failed to update setting' });
  }
});

// 管理画面API: 空ルーム削除メンテナンス
app.post('/api/admin/maintenance/clear-empty-rooms', (_req, res) => {
  try {
    const result = deleteEmptyRooms();
    res.json({ success: true, deleted: result.changes });
  } catch (err) {
    console.error('[admin maintenance] error:', err);
    res.status(500).json({ error: 'Maintenance failed' });
  }
});

// 管理画面API: 環境変数取得 (.env ファイル)
app.get('/api/admin/env', (_req, res) => {
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    let text = '';
    if (fs.existsSync(envPath)) {
      text = fs.readFileSync(envPath, 'utf8');
    }
    const map = {};
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
      }
    }
    res.json(map);
  } catch (err) {
    console.error('[admin env get] error:', err);
    res.status(500).json({ error: 'Failed to read .env' });
  }
});

// 管理画面API: 環境変数保存 (.env ファイル書き換え)
app.post('/api/admin/env', (req, res) => {
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
    const lines = [];
    const seen = new Set();
    for (const line of existing.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        lines.push(line);
        continue;
      }
      const eq = trimmed.indexOf('=');
      if (eq > 0) {
        const key = trimmed.slice(0, eq).trim();
        if (req.body[key] !== undefined) {
          lines.push(`${key}=${req.body[key]}`);
          seen.add(key);
        } else {
          lines.push(line);
        }
      }
    }
    for (const [key, value] of Object.entries(req.body)) {
      if (!seen.has(key)) {
        lines.push(`${key}=${value}`);
      }
    }
    fs.writeFileSync(envPath, lines.join('\n') + '\n', 'utf8');
    res.json({ success: true });
  } catch (err) {
    console.error('[admin env set] error:', err);
    res.status(500).json({ error: 'Failed to write .env' });
  }
});

app.use(express.static(path.resolve(process.cwd(), 'public')));

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST'],
  },
});

// 簡易IPベースレート制限（1IP/1秒あたり最大20リクエスト）
const rateLimitMap = new Map();
let lastCleanup = Date.now();
function rateLimit(ip) {
  const now = Date.now();
  // 10秒ごとに古いエントリをクリーンアップ（メモリリーク防止）
  if (now - lastCleanup > 10000) {
    for (const [key, records] of rateLimitMap.entries()) {
      const recent = records.filter((t) => now - t < 1000);
      if (recent.length === 0) rateLimitMap.delete(key);
      else rateLimitMap.set(key, recent);
    }
    lastCleanup = now;
  }
  const records = rateLimitMap.get(ip) || [];
  const recent = records.filter((t) => now - t < 1000);
  if (recent.length >= 20) return false;
  recent.push(now);
  rateLimitMap.set(ip, recent);
  return true;
}

// グローバル例外ハンドラ
process.on('uncaughtException', (err) => {
  console.error('[FATAL] uncaughtException:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[FATAL] unhandledRejection:', err);
});

/**
 * ルーム参加者一覧を整形して返す
 */
function formatParticipants(roomId) {
  const participants = getParticipantsInRoom(roomId);
  return participants.map((p) => ({
    id: p.id,
    guestId: p.guest_id,
    nickname: p.nickname || '',
    gender: p.gender || '',
    age: p.age || '',
    isMuted: p.is_muted === 1,
    socketId: p.socket_id,
    joinedAt: p.joined_at,
  }));
}

/**
 * マッチング: 指定カテゴリ・モードで参加可能なルームを見つける
 * 優先順位:
 *  1. 同じカテゴリ・同じモードの1人ルーム
 *  2. 同じカテゴリ・同じモードの2〜3人ルーム (Rolling のみ)
 *  3. 新規作成
 */
function findOrCreateRoom(category, mode) {
  // 優先度1: 同じカテゴリ・同じモードの1人ルーム
  const onePersonRooms = getOnePersonRooms(category, mode);
  if (onePersonRooms.length > 0) {
    return onePersonRooms[0];
  }

  // 優先度2: 同じカテゴリ・同じモードの2〜3人ルーム (Rolling のみ)
  const twoThreeRooms = getTwoThreePersonRooms(category, mode);
  if (twoThreeRooms.length > 0) {
    return twoThreeRooms[0];
  }

  // 優先度3: 新規作成
  return createRoom(category, mode);
}

/**
 * Rolling モード: 1人になったルーム同士を自動統合
 * 移動先への接続が成功してから旧ルームを解放する仕様に沿い、
 * サーバー側では参加者を移動先ルームに振り替える指示を出す
 */
function consolidateRollingRooms() {
  const onePersonRooms = getOnePersonRooms(null, 'rolling');
  if (onePersonRooms.length < 2) return;

  // 2つ以上の1人ルームがある場合、最初の2つを統合
  const [roomA, roomB] = onePersonRooms.slice(0, 2);
  const participantsA = getParticipantsInRoom(roomA.id);
  const participantsB = getParticipantsInRoom(roomB.id);

  // 参加者全員を roomA に集約（roomB の参加者を roomA に移動）
  for (const p of participantsB) {
    db.prepare('UPDATE participants SET room_id = ? WHERE id = ?').run(roomA.id, p.id);
    // シグナリングでルーム移動を通知
    io.to(p.socket_id).emit('room-move', {
      fromRoomId: roomB.id,
      toRoomId: roomA.id,
      participantId: p.id,
    });
    // Socket.io のルームも切り替え
    const sock = io.sockets.sockets.get(p.socket_id);
    if (sock) {
      sock.leave(roomB.id);
      sock.join(roomA.id);
    }
  }

  // roomB は参加者0になったので削除対象に
  deleteEmptyRooms();

  console.log(`[consolidate] merged room ${roomB.id} into ${roomA.id}`);
}

/**
 * ルームに参加させる
 */
function joinRoom(socket, { guestId, nickname, gender, age, category, mode = 'rolling' }) {
  // ゲストIDがなければ発行
  if (!guestId) {
    guestId = createGuest();
  }

  const room = findOrCreateRoom(category, mode);

  // 定員チェック（最大4人）
  const count = getParticipantCount(room.id);
  if (count >= 4) {
    // 定員いっぱいなら新規作成
    const newRoom = createRoom(category, mode);
    const participant = addParticipant(newRoom.id, guestId, nickname, gender, age, socket.id);
    setSocketId(participant.id, socket.id);
    socket.join(newRoom.id);
    return { room: newRoom, participant };
  }

  const participant = addParticipant(room.id, guestId, nickname, gender, age, socket.id);
  setSocketId(participant.id, socket.id);
  socket.join(room.id);
  return { room, participant };
}

// 接続処理
io.on('connection', (socket) => {
  console.log(`[socket] connected: ${socket.id}`);

  // ゲストID発行
  socket.on('create-guest', () => {
    const id = createGuest();
    socket.emit('guest-created', { guestId: id });
  });

  // 参加
  socket.on('join', (data) => {
    try {
      const { room, participant } = joinRoom(socket, data);

      // 自身に参加成功を返す
      socket.emit('joined', {
        roomId: room.id,
        participantId: participant.id,
        guestId: participant.guest_id,
        category: room.category,
        mode: room.mode,
      });

      // ルーム内の既存参加者に新参加者を通知
      const others = formatParticipants(room.id).filter((p) => p.id !== participant.id);
      socket.to(room.id).emit('participant-joined', {
        participant: {
          id: participant.id,
          guestId: participant.guest_id,
          nickname: participant.nickname,
          gender: participant.gender,
          age: participant.age,
          isMuted: participant.is_muted === 1,
          socketId: participant.socket_id,
          joinedAt: participant.joined_at,
        },
      });

      // 自身に既存参加者一覧を返す
      socket.emit('participants-list', { participants: others });

      console.log(`[join] ${participant.nickname || participant.guestId} -> room ${room.id}`);
    } catch (err) {
      console.error('[join] error:', err);
      socket.emit('error', { message: '参加処理に失敗しました' });
    }
  });

  // ミュート状態変更
  socket.on('mute-toggle', (data) => {
    const participant = getParticipantBySocket(socket.id);
    if (!participant) return;

    const updated = setMute(participant.id, data.isMuted);
    socket.to(participant.room_id).emit('participant-muted', {
      participantId: participant.id,
      isMuted: updated.is_muted === 1,
    });
  });

  // 通報
  socket.on('report', (data) => {
    const reporter = getParticipantBySocket(socket.id);
    if (!reporter) return;
    createReport(reporter.id, data.reportedId, reporter.room_id, data.reason);
    socket.emit('report-sent', { success: true });
    console.log(`[report] ${reporter.id} reported ${data.reportedId}: ${data.reason}`);
  });

  // ブロック
  socket.on('block', (data) => {
    const blocker = getParticipantBySocket(socket.id);
    if (!blocker) return;
    createBlock(blocker.id, data.blockedId);
    socket.emit('block-sent', { success: true, blockedId: data.blockedId });
    console.log(`[block] ${blocker.id} blocked ${data.blockedId}`);
  });

  // テキストチャットメッセージ（P2P中継、サーバーに保存しない）
  socket.on('chat-message', (data) => {
    const participant = getParticipantBySocket(socket.id);
    if (!participant) return;

    socket.to(participant.room_id).emit('chat-message', {
      participantId: participant.id,
      nickname: participant.nickname || participant.guest_id,
      message: data.message,
      timestamp: Date.now(),
    });
  });

  // WebRTC シグナリング: Offer
  socket.on('offer', (data) => {
    const { targetSocketId, offer } = data;
    io.to(targetSocketId).emit('offer', {
      senderSocketId: socket.id,
      offer,
    });
  });

  // WebRTC シグナリング: Answer
  socket.on('answer', (data) => {
    const { targetSocketId, answer } = data;
    io.to(targetSocketId).emit('answer', {
      senderSocketId: socket.id,
      answer,
    });
  });

  // WebRTC シグナリング: ICE Candidate
  socket.on('ice-candidate', (data) => {
    const { targetSocketId, candidate } = data;
    io.to(targetSocketId).emit('ice-candidate', {
      senderSocketId: socket.id,
      candidate,
    });
  });

  // 退出
  socket.on('leave', () => {
    const participant = getParticipantBySocket(socket.id);
    if (!participant) return;

    const roomId = participant.room_id;
    const participantId = participant.id;

    socket.leave(roomId);
    removeParticipant(participantId);

    socket.to(roomId).emit('participant-left', {
      participantId,
      roomId,
    });

    // 空のルームを削除
    deleteEmptyRooms();

    // Rolling モード: 1人ルーム同士を自動統合
    consolidateRollingRooms();

    console.log(`[leave] ${participant.nickname || participant.guestId} <- room ${roomId}`);
  });

  // 切断時の処理
  socket.on('disconnect', () => {
    const participant = getParticipantBySocket(socket.id);
    if (!participant) return;

    const roomId = participant.room_id;
    const participantId = participant.id;

    removeParticipant(participantId);

    io.to(roomId).emit('participant-left', {
      participantId,
      roomId,
    });

    deleteEmptyRooms();

    // Rolling モード: 1人ルーム同士を自動統合
    consolidateRollingRooms();

    console.log(`[disconnect] socket ${socket.id} cleaned up`);
  });
});

seedDefaultSettings();

// --- WebSocket 音声中継サーバー（WebRTC P2P が失敗したクライアント用フォールバック） ---
const wss = new WebSocketServer({ server: httpServer, path: '/ws/voice' });

// ルーム単位のクライアント管理: roomId -> Set<ws>
const voiceRooms = new Map();

function getVoiceClients(roomId) {
  if (!voiceRooms.has(roomId)) {
    voiceRooms.set(roomId, new Set());
  }
  return voiceRooms.get(roomId);
}

function removeVoiceClient(ws) {
  for (const [roomId, clients] of voiceRooms.entries()) {
    if (clients.has(ws)) {
      clients.delete(ws);
      if (clients.size === 0) {
        voiceRooms.delete(roomId);
      }
      break;
    }
  }
}

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const roomId = url.searchParams.get('room');
  const participantId = url.searchParams.get('pid');

  if (!roomId || !participantId) {
    ws.close(1008, 'Missing room or participant id');
    return;
  }

  const clients = getVoiceClients(roomId);
  clients.add(ws);

  ws.roomId = roomId;
  ws.participantId = participantId;

  console.log(`[ws/voice] participant ${participantId} joined room ${roomId} (${clients.size} clients)`);

  ws.on('message', (message) => {
    // 同じルームの他クライアントにブロードキャスト（送信者にはエコーしない）
    for (const client of clients) {
      if (client !== ws && client.readyState === WebSocket.OPEN) {
        client.send(message);
      }
    }
  });

  ws.on('close', () => {
    removeVoiceClient(ws);
    console.log(`[ws/voice] participant ${participantId} left room ${roomId}`);
  });

  ws.on('error', (err) => {
    console.error(`[ws/voice] error for ${participantId}:`, err.message);
  });
});

httpServer.listen(PORT, () => {
  console.log(`ITOSAN server listening on http://localhost:${PORT}`);
  console.log(`WebSocket voice relay at ws://localhost:${PORT}/ws/voice`);
});
