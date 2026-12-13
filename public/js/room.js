const socket = io();

// localStorage から状態を復元
const roomId = localStorage.getItem('itosan_room_id');
const participantId = localStorage.getItem('itosan_participant_id');
const guestId = localStorage.getItem('itosan_guest_id');
const myNickname = localStorage.getItem('itosan_nickname') || '';

if (!roomId || !participantId || !guestId) {
  alert('セッション情報が見つかりません。もう一度参加し直してください。');
  window.location.href = '/';
}

// UI 要素
const roomInfoEl = document.getElementById('room-info');
const participantCountEl = document.getElementById('participant-count');
const participantsListEl = document.getElementById('participants-list');
const muteBtn = document.getElementById('mute-btn');
const micIndicator = document.getElementById('mic-indicator');
const micStatusEl = document.getElementById('mic-status');
const leaveBtn = document.getElementById('leave-btn');
const chatInput = document.getElementById('chat-input');
const chatSend = document.getElementById('chat-send');
const chatMessages = document.getElementById('chat-messages');
const selfVolume = document.getElementById('self-volume');

// 状態
let isMuted = false;
let myVolume = 100;
const participants = new Map(); // participantId -> { nickname, isMuted, socketId, volume }

// 接続
socket.on('connect', () => {
  console.log('[room] connected:', socket.id);
  socket.emit('join', {
    guestId,
    nickname: myNickname,
    gender: '',
    age: '',
    category: '',
    mode: '',
  });
});

// 参加成功
socket.on('joined', (data) => {
  roomInfoEl.textContent = `ルームID: ${data.roomId} / カテゴリ: ${data.category} / モード: ${data.mode}`;
  console.log('[room] joined:', data);
});

// 参加者一覧（初回）
socket.on('participants-list', (data) => {
  participants.clear();
  participantsListEl.innerHTML = '';
  data.participants.forEach((p) => addParticipantCard(p));
  updateParticipantCount(data.participants.length);
});

// 新参加者
socket.on('participant-joined', (data) => {
  addParticipantCard(data.participant);
  updateParticipantCount((participantsListEl.querySelectorAll('.participant-card').length) + 1);
  appendSystemMessage(`${data.participant.nickname || data.participant.guestId} が参加しました`);
});

// 参加者退出
socket.on('participant-left', (data) => {
  const card = document.getElementById(`participant-${data.participantId}`);
  if (card) card.remove();
  participants.delete(data.participantId);
  updateParticipantCount(participantsListEl.querySelectorAll('.participant-card').length);
  appendSystemMessage(`参加者が退出しました`);
});

// ミュート状態変更通知
socket.on('participant-muted', (data) => {
  const p = participants.get(data.participantId);
  if (p) {
    p.isMuted = data.isMuted;
    updateParticipantCard(data.participantId);
  }
});

// テキストチャット受信
socket.on('chat-message', (data) => {
  appendChatMessage(data.nickname, data.message, data.timestamp, false);
});

// エラー
socket.on('error', (data) => {
  alert(data.message || 'エラーが発生しました');
});

// ミュートボタン
muteBtn.addEventListener('click', () => {
  isMuted = !isMuted;
  micIndicator.classList.toggle('bg-green-500', !isMuted);
  micIndicator.classList.toggle('bg-slate-400', isMuted);
  micIndicator.classList.toggle('animate-pulse', !isMuted);
  micStatusEl.textContent = isMuted ? 'ミュート中' : 'マイクON';
  muteBtn.classList.toggle('bg-indigo-600', !isMuted);
  muteBtn.classList.toggle('bg-slate-400', isMuted);

  socket.emit('mute-toggle', { isMuted });
});

// 退出ボタン
leaveBtn.addEventListener('click', () => {
  if (confirm('ルームを退出しますか？')) {
    socket.emit('leave');
    socket.disconnect();
    localStorage.removeItem('itosan_room_id');
    localStorage.removeItem('itosan_participant_id');
    window.location.href = '/';
  }
});

// チャット送信
chatSend.addEventListener('click', sendChatMessage);
chatInput.addEventListener('keypress', (e) => {
  if (e.key === 'Enter') sendChatMessage();
});

function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text) return;
  socket.emit('chat-message', { message: text });
  appendChatMessage('自分', text, Date.now(), true);
  chatInput.value = '';
  chatSend.disabled = true;
}

chatInput.addEventListener('input', () => {
  chatSend.disabled = chatInput.value.trim().length === 0;
});

// 個別音量スライダー（ブラウザ内でのみ処理、サーバーに送信しない）
selfVolume.addEventListener('input', (e) => {
  myVolume = parseInt(e.target.value, 10);
  // WebRTC の音量制御は Phase 4 で実装
});

// ---------- UI ヘルパー ----------

function addParticipantCard(p) {
  participants.set(p.id, {
    nickname: p.nickname || `ゲスト${p.guestId.slice(0, 4)}`,
    isMuted: p.isMuted,
    socketId: p.socketId,
    volume: 100,
  });
  renderParticipantCard(p.id);
}

function renderParticipantCard(id) {
  const existing = document.getElementById(`participant-${id}`);
  if (existing) {
    updateParticipantCard(id);
    return;
  }

  const p = participants.get(id);
  if (!p) return;

  const isMe = id === participantId;

  const card = document.createElement('div');
  card.id = `participant-${id}`;
  card.className = 'participant-card bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center gap-3';

  card.innerHTML = `
    <div class="flex-1 min-w-0">
      <div class="flex items-center gap-2">
        <span class="font-medium text-slate-900 text-sm truncate">${escapeHtml(p.nickname)}</span>
        ${isMe ? '<span class="text-xs bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded">自分</span>' : ''}
        ${p.isMuted ? '<span class="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded">ミュート</span>' : ''}
      </div>
      <div class="flex items-center gap-2 mt-1">
        <span class="w-2 h-2 rounded-full ${p.isMuted ? 'bg-slate-400' : 'bg-green-500'}"></span>
        <span class="text-xs text-slate-500">${p.isMuted ? 'ミュート中' : '接続中'}</span>
      </div>
    </div>

    <div class="flex items-center gap-2">
      <label class="text-xs text-slate-500">音量</label>
      <input
        type="range"
        min="0"
        max="100"
        value="${isMe ? myVolume : p.volume}"
        class="w-20 range-slider accent-indigo-600 participant-volume"
        data-participant-id="${id}"
        ${isMe ? '' : 'disabled'}
      />
    </div>
  `;

  participantsListEl.appendChild(card);

  // 他者の音量スライダーは Phase 4 で有効化
  if (!isMe) {
    const volInput = card.querySelector('.participant-volume');
    volInput.addEventListener('input', (e) => {
      const vol = parseInt(e.target.value, 10);
      const p2 = participants.get(id);
      if (p2) p2.volume = vol;
      // WebRTC 音量制御は Phase 4 で実装
    });
  }
}

function updateParticipantCard(id) {
  const card = document.getElementById(`participant-${id}`);
  if (!card) return;
  const p = participants.get(id);
  if (!p) return;

  const nicknameEl = card.querySelector('.font-medium');
  const muteBadge = card.querySelector('.bg-amber-100');
  const statusDot = card.querySelector('.w-2.h-2');
  const statusText = card.querySelector('.text-xs.text-slate-500');

  if (nicknameEl) nicknameEl.textContent = escapeHtml(p.nickname);
  if (muteBadge) muteBadge.textContent = p.isMuted ? 'ミュート' : '';
  if (muteBadge) muteBadge.style.display = p.isMuted ? 'inline' : 'none';
  if (statusDot) {
    statusDot.className = `w-2 h-2 rounded-full ${p.isMuted ? 'bg-slate-400' : 'bg-green-500'}`;
  }
  if (statusText) statusText.textContent = p.isMuted ? 'ミュート中' : '接続中';
}

function updateParticipantCount(count) {
  participantCountEl.textContent = `(${count})`;
  const emptyMsg = participantsListEl.querySelector('.text-center.text-slate-400');
  if (count > 0 && emptyMsg) emptyMsg.remove();
  if (count === 0 && !emptyMsg) {
    const div = document.createElement('div');
    div.className = 'text-center text-slate-400 text-sm py-10';
    div.textContent = '参加者がいません';
    participantsListEl.appendChild(div);
  }
}

function appendChatMessage(name, text, timestamp, isMe) {
  const div = document.createElement('div');
  div.className = `flex ${isMe ? 'justify-end' : 'justify-start'} mb-1`;
  const time = new Date(timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  div.innerHTML = `
    <div class="max-w-[80%] ${isMe ? 'bg-indigo-100 text-indigo-900' : 'bg-slate-100 text-slate-900'} p-2.5 rounded-lg rounded-${isMe ? 'tl-tr-bl' : 'tr-tl-br'} text-sm">
      <div class="flex items-center gap-1 mb-1">
        <span class="font-semibold text-xs">${escapeHtml(name)}</span>
        <span class="text-[10px] opacity-60">${time}</span>
      </div>
      <div>${escapeHtml(text)}</div>
    </div>
  `;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function appendSystemMessage(text) {
  const div = document.createElement('div');
  div.className = 'text-center my-2';
  div.innerHTML = `<span class="text-[10px] text-slate-400 bg-slate-100 px-2 py-0.5 rounded-full">${escapeHtml(text)}</span>`;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
