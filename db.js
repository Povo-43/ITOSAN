import { DatabaseSync } from 'node:sqlite';
import { v4 as uuidv4 } from 'uuid';
import path from 'node:path';

const DB_PATH = path.resolve(process.cwd(), 'itosan.db');

const db = new DatabaseSync(DB_PATH);

// SQLite 安定化: WALモード（並行読み書き）、busyタイムアウト
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA busy_timeout = 5000');

// テーブル初期化
db.exec(`
  CREATE TABLE IF NOT EXISTS guests (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'rolling',
    max_participants INTEGER NOT NULL DEFAULT 4,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS participants (
    id TEXT PRIMARY KEY,
    room_id TEXT NOT NULL,
    guest_id TEXT NOT NULL,
    nickname TEXT,
    gender TEXT,
    age TEXT,
    is_muted INTEGER NOT NULL DEFAULT 0,
    socket_id TEXT,
    joined_at INTEGER NOT NULL,
    FOREIGN KEY (room_id) REFERENCES rooms(id),
    FOREIGN KEY (guest_id) REFERENCES guests(id)
  );

  CREATE INDEX IF NOT EXISTS idx_participants_room ON participants(room_id);
  CREATE INDEX IF NOT EXISTS idx_rooms_category ON rooms(category);

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT NOT NULL,
    reported_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS blocks (
    id TEXT PRIMARY KEY,
    blocker_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_id);
  CREATE INDEX IF NOT EXISTS idx_reports_reported ON reports(reported_id);
  CREATE INDEX IF NOT EXISTS idx_blocks_blocker ON blocks(blocker_id);
  CREATE INDEX IF NOT EXISTS idx_blocks_blocked ON blocks(blocked_id);
`);

const now = () => Date.now();

/**
 * ゲストIDを発行（または既存のものを返す）
 */
export function createGuest() {
  const id = uuidv4();
  db.prepare('INSERT INTO guests (id, created_at) VALUES (?, ?)').run(id, now());
  return id;
}

/**
 * ルームを作成
 */
export function createRoom(category, mode = 'rolling') {
  const id = uuidv4();
  db.prepare(
    'INSERT INTO rooms (id, category, mode, max_participants, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(id, category, mode, 4, now());
  return getRoom(id);
}

/**
 * ルームを取得
 */
export function getRoom(id) {
  return db.prepare('SELECT * FROM rooms WHERE id = ?').get(id);
}

/**
 * 指定カテゴリのルーム一覧を取得（参加者数付き）
 */
export function getRoomsByCategory(category) {
  return db.prepare(`
    SELECT r.*, COUNT(p.id) AS participant_count
    FROM rooms r
    LEFT JOIN participants p ON p.room_id = r.id
    WHERE r.category = ?
    GROUP BY r.id
    ORDER BY r.created_at ASC
  `).all(category);
}

/**
 * 参加者をルームに追加
 */
export function addParticipant(roomId, guestId, nickname, gender, age, socketId) {
  const id = uuidv4();
  db.prepare(
    'INSERT INTO participants (id, room_id, guest_id, nickname, gender, age, socket_id, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, roomId, guestId, nickname, gender, age, socketId, now());
  return getParticipant(id);
}

/**
 * 参加者を取得
 */
export function getParticipant(id) {
  return db.prepare('SELECT * FROM participants WHERE id = ?').get(id);
}

/**
 * 参加者を socket_id で取得
 */
export function getParticipantBySocket(socketId) {
  return db.prepare('SELECT * FROM participants WHERE socket_id = ?').get(socketId);
}

/**
 * ルームの参加者一覧を取得
 */
export function getParticipantsInRoom(roomId) {
  return db.prepare('SELECT * FROM participants WHERE room_id = ? ORDER BY joined_at ASC').all(roomId);
}

/**
 * 参加者を削除（退出）
 */
export function removeParticipant(id) {
  const p = getParticipant(id);
  db.prepare('DELETE FROM participants WHERE id = ?').run(id);
  return p;
}

/**
 * ミュート状態を更新
 */
export function setMute(participantId, isMuted) {
  db.prepare('UPDATE participants SET is_muted = ? WHERE id = ?').run(isMuted ? 1 : 0, participantId);
  return getParticipant(participantId);
}

/**
 * ソケットIDを更新
 */
export function setSocketId(participantId, socketId) {
  db.prepare('UPDATE participants SET socket_id = ? WHERE id = ?').run(socketId, participantId);
}

/**
 * ソケット切断時に参加者をクリア
 */
export function clearSocketId(socketId) {
  db.prepare('UPDATE participants SET socket_id = NULL WHERE socket_id = ?').run(socketId);
}

/**
 * 1人ルームを取得（同じカテゴリ・モード）
 * mode を指定すればそのモードのみ、省略すれば全モード対象
 */
export function getOnePersonRooms(category, mode) {
  if (mode === 'fixed') {
    return db.prepare(`
      SELECT r.*, COUNT(p.id) AS participant_count
      FROM rooms r
      LEFT JOIN participants p ON p.room_id = r.id
      WHERE r.mode = 'fixed' ${category ? 'AND r.category = ?' : ''}
      GROUP BY r.id
      HAVING participant_count = 1
      ORDER BY r.created_at ASC
    `).all(category ? [category] : []);
  }
  if (mode === 'rolling') {
    return db.prepare(`
      SELECT r.*, COUNT(p.id) AS participant_count
      FROM rooms r
      LEFT JOIN participants p ON p.room_id = r.id
      WHERE r.mode = 'rolling' ${category ? 'AND r.category = ?' : ''}
      GROUP BY r.id
      HAVING participant_count = 1
      ORDER BY r.created_at ASC
    `).all(category ? [category] : []);
  }
  // モード指定なし：全モードの1人ルーム
  return db.prepare(`
    SELECT r.*, COUNT(p.id) AS participant_count
    FROM rooms r
    LEFT JOIN participants p ON p.room_id = r.id
    WHERE 1=1 ${category ? 'AND r.category = ?' : ''}
    GROUP BY r.id
    HAVING participant_count = 1
    ORDER BY r.created_at ASC
  `).all(category ? [category] : []);
}

/**
 * 2〜3人ルームを取得（同じカテゴリ・モード）
 * Fixed モードは参加者固定なので、空席があっても補充対象外（Rolling のみ）
 */
export function getTwoThreePersonRooms(category, mode) {
  if (mode === 'rolling') {
    return db.prepare(`
      SELECT r.*, COUNT(p.id) AS participant_count
      FROM rooms r
      LEFT JOIN participants p ON p.room_id = r.id
      WHERE r.mode = 'rolling' ${category ? 'AND r.category = ?' : ''}
      GROUP BY r.id
      HAVING participant_count >= 2 AND participant_count <= 3
      ORDER BY r.created_at ASC
    `).all(category ? [category] : []);
  }
  // Fixed モードでは 2〜3人ルームへの新規参加は行わない
  return [];
}

/**
 * ルームの参加者数を取得
 */
export function getParticipantCount(roomId) {
  const row = db.prepare('SELECT COUNT(*) AS cnt FROM participants WHERE room_id = ?').get(roomId);
  return row.cnt;
}

/**
 * 空のルームを削除（参加者0になったルーム）
 */
export function deleteEmptyRooms() {
  db.prepare(`
    DELETE FROM rooms WHERE id NOT IN (SELECT DISTINCT room_id FROM participants)
  `).run();
}

/**
 * 通報を記録
 */
export function createReport(reporterId, reportedId, roomId, reason) {
  const id = uuidv4();
  db.prepare(
    'INSERT INTO reports (id, reporter_id, reported_id, room_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, reporterId, reportedId, roomId, reason, now());
  return id;
}

/**
 * ブロックを記録
 */
export function createBlock(blockerId, blockedId) {
  const id = uuidv4();
  db.prepare(
    'INSERT INTO blocks (id, blocker_id, blocked_id, created_at) VALUES (?, ?, ?, ?)'
  ).run(id, blockerId, blockedId, now());
  return id;
}

/**
 * ブロック状態を確認
 */
export function isBlocked(blockerId, blockedId) {
  const row = db.prepare(
    'SELECT id FROM blocks WHERE blocker_id = ? AND blocked_id = ?'
  ).get(blockerId, blockedId);
  return !!row;
}

/**
 * ブロック一覧を取得
 */
export function getBlocks(blockerId) {
  return db.prepare(
    'SELECT blocked_id FROM blocks WHERE blocker_id = ?'
  ).all(blockerId);
}

/**
 * 設定テーブル初期化
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`);

/**
 * 設定値を取得
 */
export function getSetting(key, defaultValue = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : defaultValue;
}

/**
 * 設定値を保存
 */
export function setSetting(key, value) {
  const existing = db.prepare('SELECT key FROM settings WHERE key = ?').get(key);
  if (existing) {
    db.prepare(
      'UPDATE settings SET value = ?, updated_at = ? WHERE key = ?'
    ).run(value, now(), key);
  } else {
    db.prepare(
      'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)'
    ).run(key, value, now());
  }
  return { key, value };
}

/**
 * 全設定を取得
 */
export function getAllSettings() {
  return db.prepare('SELECT key, value FROM settings').all();
}

/**
 * デフォルト設定をシード（存在しない場合のみ）
 */
export function seedDefaultSettings() {
  const defaults = {
    max_participants_per_room: '4',
    rate_limit_per_ip_per_sec: '20',
    sqlite_busy_timeout_ms: '5000',
    enable_room_consolidation: 'true',
    default_mic_state: 'on',
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!getSetting(key)) {
      setSetting(key, value);
    }
  }
}

export { db, now };
