const socket = io();

// --- localStorage から状態を復元 ---
const roomId = localStorage.getItem('itosan_room_id');
const participantId = localStorage.getItem('itosan_participant_id');
const guestId = localStorage.getItem('itosan_guest_id');
const myNickname = localStorage.getItem('itosan_nickname') || '';

if (!roomId || !participantId || !guestId) {
  alert('セッション情報が見つかりません。もう一度参加し直してください。');
  window.location.href = '/';
}

// --- UI 要素 ---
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

// --- 状態 ---
let isMuted = false;
let myVolume = 100;
let localStream = null;
const participants = new Map(); // participantId -> { nickname, isMuted, socketId, volume }
const blockedParticipants = new Set(); // ブロックした participantId の集合
const peerConnections = new Map(); // participantId -> RTCPeerConnection
const dataChannels = new Map(); // participantId -> RTCDataChannel (P2P チャット用)
const remoteAudioElements = new Map(); // participantId -> HTMLAudioElement

// --- WebRTC 設定 (STUN 公開サーバー; TURN は coturn 必要に応じて) ---
const iceConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

// socketId から participantId を逆引き
function findParticipantIdBySocketId(socketId) {
  for (const [pid, p] of participants.entries()) {
    if (p.socketId === socketId) return pid;
  }
  return null;
}

// --- WebRTC 初期化 (マイクアクセス) ---
async function initWebRTC() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const audioTrack = localStream.getAudioTracks()[0];
    audioTrack.enabled = !isMuted;
    updateMuteUI();
    console.log('[webrtc] local stream ready');
  } catch (err) {
    console.error('[webrtc] mic access error:', err);
    alert('マイクの利用許可が得られませんでした。マイクなしで参加します。');
  }
}

// --- PeerConnection 作成 ---
function createPeerConnection(pid, isInitiator) {
  if (peerConnections.has(pid)) {
    return peerConnections.get(pid);
  }

  const pc = new RTCPeerConnection(iceConfig);

  // ローカルトラックを追加 (音声のみ)
  if (localStream) {
    localStream.getTracks().forEach((track) => {
      pc.addTrack(track, localStream);
    });
  }

  // データチャンネル作成 (P2P チャット)
  if (isInitiator) {
    const dc = pc.createDataChannel('chat', { negotiated: false });
    setupDataChannel(dc, pid);
  }

  // リモートデータチャンネル受信
  pc.ondatachannel = (event) => {
    const dc = event.channel;
    setupDataChannel(dc, pid);
  };

  // リモートストリーム受信 -> 音声再生
  pc.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (remoteStream) {
      playRemoteAudio(pid, remoteStream);
    }
  };

  // ICE 候補 -> シグナリング経由で相手に送信
  pc.onicecandidate = (event) => {
    if (event.candidate) {
      const p = participants.get(pid);
      if (p && p.socketId) {
        socket.emit('ice-candidate', {
          targetSocketId: p.socketId,
          candidate: event.candidate,
        });
      }
    }
  };

  // 接続状態変更
  pc.oniceconnectionstatechange = () => {
    updateConnectionStatus(pid, pc.iceConnectionState);
  };

  peerConnections.set(pid, pc);

  // 発信側なら Offer を作成
  if (isInitiator) {
    pc
      .createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => {
        setTimeout(() => {
          const p = participants.get(pid);
          if (p && p.socketId && pc.signalingState === 'stable') {
            socket.emit('offer', {
              targetSocketId: p.socketId,
              offer: pc.localDescription,
            });
          }
        }, 800);
      })
      .catch((err) => console.error('[webrtc] createOffer error:', err));
  }

  return pc;
}

// --- データチャンネル設定 (P2P チャット) ---
function setupDataChannel(dc, pid) {
  dc.onopen = () => {
    console.log('[dataclass] open:', pid);
    updateChatSendButtonState();
  };

  dc.onmessage = (event) => {
    // ブロック済み参加者からのメッセージは無視
    if (blockedParticipants.has(pid)) return;

    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'chat') {
        const p = participants.get(pid);
        appendChatMessage(p ? p.nickname : pid, msg.text, msg.timestamp, false);
      }
    } catch (e) {
      appendChatMessage(participants.get(pid)?.nickname || pid, event.data, Date.now(), false);
    }
  };

  dc.onclose = () => {
    console.log('[dataclass] close:', pid);
    dataChannels.delete(pid);
    updateChatSendButtonState();
  };

  dc.onerror = (err) => {
    console.error('[dataclass] error:', err);
  };

  dataChannels.set(pid, dc);
}

// --- リモート音声再生 ---
function playRemoteAudio(pid, stream) {
  let audioEl = remoteAudioElements.get(pid);
  if (!audioEl) {
    audioEl = new Audio();
    audioEl.autoplay = true;
    audioEl.setAttribute('playsinline', '');
    audioEl.muted = false;
    remoteAudioElements.set(pid, audioEl);
  }
  audioEl.srcObject = stream;
  // ブロック済み参加者は音量 0
  if (blockedParticipants.has(pid)) {
    audioEl.volume = 0;
  } else {
    updateRemoteVolume(pid);
  }
}

function updateRemoteVolume(pid) {
  const p = participants.get(pid);
  const audioEl = remoteAudioElements.get(pid);
  if (p && audioEl) {
    audioEl.volume = blockedParticipants.has(pid) ? 0 : p.volume / 100;
  }
}

// --- 接続状態表示更新 ---
function updateConnectionStatus(pid, state) {
  const card = document.getElementById(`participant-${pid}`);
  if (!card) return;
  const statusDot = card.querySelector('.w-2.h-2');
  const statusText = card.querySelector('.text-xs.text-slate-500');
  let colorClass = 'bg-slate-400';
  let text = '不明';
  switch (state) {
    case 'connected':
      colorClass = 'bg-green-500';
      text = '接続中';
      break;
    case 'connecting':
      colorClass = 'bg-yellow-500 animate-pulse';
      text = '接続中...';
      break;
    case 'closed':
    case 'failed':
      colorClass = 'bg-red-500';
      text = '切断';
      break;
    default:
      colorClass = 'bg-slate-400';
      text = state;
  }
  if (statusDot) statusDot.className = `w-2 h-2 rounded-full ${colorClass}`;
  if (statusText) statusText.textContent = text;
}

// --- ミュート UI 更新 ---
function updateMuteUI() {
  micIndicator.classList.toggle('bg-green-500', !isMuted);
  micIndicator.classList.toggle('bg-slate-400', isMuted);
  micIndicator.classList.toggle('animate-pulse', !isMuted);
  micStatusEl.textContent = isMuted ? 'ミュート中' : 'マイクON';
  muteBtn.classList.toggle('bg-indigo-600', !isMuted);
  muteBtn.classList.toggle('bg-slate-400', isMuted);

  if (localStream) {
    const track = localStream.getAudioTracks()[0];
    if (track) track.enabled = !isMuted;
  }
}

// --- チャット送信ボタンの有効/無効 ---
function updateChatSendButtonState() {
  const hasOpenDC = Array.from(dataChannels.values()).some((dc) => dc.readyState === 'open');
  chatSend.disabled = chatInput.value.trim().length === 0 || !hasOpenDC;
}

// --- UI ヘルパー ---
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
  const isBlocked = blockedParticipants.has(id);

  const card = document.createElement('div');
  card.id = `participant-${id}`;
  card.className = 'participant-card bg-slate-50 border border-slate-200 rounded-xl p-3 flex items-center gap-3';

  card.innerHTML = `
    <div class="flex-1 min-w-0">
      <div class="flex items-center gap-2">
        <span class="font-medium text-slate-900 text-sm truncate">${escapeHtml(
          p.nickname
        )}</span>
        ${isMe ? '<span class="text-xs bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded">自分</span>' : ''}
        ${p.isMuted ? '<span class="text-xs bg-amber-100 text-amber-700 px-2 py-0.5 rounded">ミュート</span>' : ''}
        ${isBlocked ? '<span class="text-xs bg-red-100 text-red-700 px-2 py-0.5 rounded">ブロック済み</span>' : ''}
      </div>
      <div class="flex items-center gap-2 mt-1">
        <span class="w-2 h-2 rounded-full ${p.isMuted ? 'bg-slate-400' : 'bg-green-500'}"></span>
        <span class="text-xs text-slate-500">${p.isMuted ? 'ミュート中' : '接続中'}</span>
      </div>
    </div>

    ${isMe ? '' : `
    <div class="flex items-center gap-2">
      <label class="text-xs text-slate-500">音量</label>
      <input
        type="range"
        min="0"
        max="100"
        value="${isBlocked ? 0 : 100}"
        class="w-20 range-slider accent-indigo-600 participant-volume"
        data-participant-id="${id}"
        ${isBlocked ? 'disabled' : ''}
      />
    </div>

    <div class="flex gap-1 mt-2">
      <button
        class="report-btn flex-1 px-2 py-1.5 bg-red-50 text-red-600 text-xs rounded border border-red-200 hover:bg-red-100 transition-colors"
        data-participant-id="${id}"
      >
        通報
      </button>
      <button
        class="block-btn flex-1 px-2 py-1.5 ${isBlocked ? 'bg-red-100 text-red-600' : 'bg-slate-50 text-slate-600'} text-xs rounded border border-slate-200 hover:bg-slate-100 transition-colors"
        data-participant-id="${id}"
      >
        ${isBlocked ? 'ブロック解除' : 'ブロック'}
      </button>
    </div>
    `}
  `;

  participantsListEl.appendChild(card);

  // 通報ボタン
  const reportBtn = card.querySelector('.report-btn');
  reportBtn.addEventListener('click', () => {
    const reason = prompt('通報理由を入力してください：');
    if (reason && reason.trim()) {
      socket.emit('report', { reportedId: id, reason: reason.trim() });
      socket.once('report-sent', () => {
        alert('通報を受け付けました。');
      });
    }
  });

  // ブロックボタン
  const blockBtn = card.querySelector('.block-btn');
  blockBtn.addEventListener('click', () => {
    if (isBlocked) {
      // ブロック解除
      blockedParticipants.delete(id);
      socket.emit('block', { blockedId: id }); // サーバー側では重複 insert 防止のため、ここでは解除通知のみ
      updateParticipantCard(id);
      updateRemoteVolume(id);
      const audioEl = remoteAudioElements.get(id);
      if (audioEl) audioEl.volume = participants.get(id)?.volume / 100 || 1;
      appendSystemMessage(`${p.nickname} のブロックを解除しました`);
    } else {
      // ブロック
      blockedParticipants.add(id);
      socket.emit('block', { blockedId: id });
      updateParticipantCard(id);
      updateRemoteVolume(id);
      const audioEl = remoteAudioElements.get(id);
      if (audioEl) audioEl.volume = 0;
      appendSystemMessage(`${p.nickname} をブロックしました`);
    }
    updateChatSendButtonState();
  });

  if (!isMe) {
    const volInput = card.querySelector('.participant-volume');
    volInput.addEventListener('input', (e) => {
      const vol = parseInt(e.target.value, 10);
      const p2 = participants.get(id);
      if (p2) {
        p2.volume = vol;
        updateRemoteVolume(id);
      }
    });
  }
}

function updateParticipantCard(id) {
  const card = document.getElementById(`participant-${id}`);
  if (!card) return;
  const p = participants.get(id);
  if (!p) return;

  const isBlocked = blockedParticipants.has(id);

  const nicknameEl = card.querySelector('.font-medium');
  const muteBadge = card.querySelector('.bg-amber-100');
  const blockedBadge = card.querySelector('.bg-red-100');
  const statusDot = card.querySelector('.w-2.h-2');
  const statusText = card.querySelector('.text-xs.text-slate-500');
  const blockBtn = card.querySelector('.block-btn');
  const volInput = card.querySelector('.participant-volume');

  if (nicknameEl) nicknameEl.textContent = escapeHtml(p.nickname);
  if (muteBadge) {
    muteBadge.textContent = p.isMuted ? 'ミュート' : '';
    muteBadge.style.display = p.isMuted ? 'inline' : 'none';
  }
  if (blockedBadge) {
    blockedBadge.textContent = isBlocked ? 'ブロック済み' : '';
    blockedBadge.style.display = isBlocked ? 'inline' : 'none';
  }
  if (statusDot) {
    statusDot.className = `w-2 h-2 rounded-full ${p.isMuted || isBlocked ? 'bg-slate-400' : 'bg-green-500'}`;
  }
  if (statusText) statusText.textContent = p.isMuted ? 'ミュート中' : isBlocked ? 'ブロック済み' : '接続中';
  if (blockBtn) {
    blockBtn.textContent = isBlocked ? 'ブロック解除' : 'ブロック';
    blockBtn.className = `flex-1 px-2 py-1.5 text-xs rounded border transition-colors ${isBlocked ? 'bg-red-100 text-red-600 border-red-200' : 'bg-slate-50 text-slate-600 border-slate-200'}`;
  }
  if (volInput) {
    volInput.value = isBlocked ? 0 : p.volume;
    volInput.disabled = isBlocked;
  }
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

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// --- チャット (P2P DataChannel) ---
function appendChatMessage(name, text, timestamp, isMe) {
  const div = document.createElement('div');
  div.className = `flex ${isMe ? 'justify-end' : 'justify-start'} mb-1`;
  const time = new Date(timestamp).toLocaleTimeString('ja-JP', {
    hour: '2-digit',
    minute: '2-digit',
  });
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

function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text) return;

  const msg = JSON.stringify({ type: 'chat', text, timestamp: Date.now() });

  // 全オープン DataChannel にブロードキャスト (P2P)
  let sent = 0;
  for (const [pid, dc] of dataChannels.entries()) {
    // ブロック済み相手にも送信するが、相手側で無視される (一方的なブロック)
    if (dc.readyState === 'open') {
      dc.send(msg);
      sent++;
    }
  }

  // 自分にも表示
  appendChatMessage('自分', text, Date.now(), true);
  chatInput.value = '';
  updateChatSendButtonState();
}

chatInput.addEventListener('input', updateChatSendButtonState);

// --- Socket.io イベントハンドラ (シグナリング専用) ---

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
  initWebRTC();
});

socket.on('joined', (data) => {
  roomInfoEl.textContent = `ルームID: ${data.roomId} / カテゴリ: ${data.category} / モード: ${data.mode}`;
  console.log('[room] joined:', data);
});

socket.on('participants-list', (data) => {
  participants.clear();
  participantsListEl.innerHTML = '';
  data.participants.forEach((p) => addParticipantCard(p));
  updateParticipantCount(data.participants.length);
});

socket.on('participant-joined', (data) => {
  const p = data.participant;
  addParticipantCard(p);
  updateParticipantCount(
    participantsListEl.querySelectorAll('.participant-card').length
  );
  appendSystemMessage(`${p.nickname || p.guestId} が参加しました`);

  // WebRTC: 新参加者との接続を張る (自分から Offer を送る)
  createPeerConnection(p.id, true);
});

socket.on('participant-left', (data) => {
  const card = document.getElementById(`participant-${data.participantId}`);
  if (card) card.remove();

  // WebRTC 接続をクローズ
  const pc = peerConnections.get(data.participantId);
  if (pc) {
    pc.close();
    peerConnections.delete(data.participantId);
  }
  const dc = dataChannels.get(data.participantId);
  if (dc) {
    dc.close();
    dataChannels.delete(data.participantId);
  }
  blockedParticipants.delete(data.participantId);
  const audioEl = remoteAudioElements.get(data.participantId);
  if (audioEl) {
    audioEl.srcObject = null;
    remoteAudioElements.delete(data.participantId);
  }

  participants.delete(data.participantId);
  updateParticipantCount(participantsListEl.querySelectorAll('.participant-card').length);
  appendSystemMessage('参加者が退出しました');
  updateChatSendButtonState();
});

socket.on('participant-muted', (data) => {
  const p = participants.get(data.participantId);
  if (p) {
    p.isMuted = data.isMuted;
    updateParticipantCard(data.participantId);
  }
});

// エラー
socket.on('error', (data) => {
  alert(data.message || 'エラーが発生しました');
});

// 通報完了
socket.on('report-sent', (data) => {
  if (data.success) {
    // 通報はサーバーに記録済み。ユーザーには通知済み (ボタンハンドラ側で alert)
  }
});

// ブロック完了
socket.on('block-sent', (data) => {
  if (data.success) {
    // ブロックはサーバーに記録済み。ローカル UI はハンドラ側で更新済み
  }
});

// WebRTC シグナリング: Offer を受信
socket.on('offer', async (data) => {
  const { senderSocketId, offer } = data;
  const pid = findParticipantIdBySocketId(senderSocketId);
  if (!pid) {
    console.warn('[webrtc] offer from unknown socket:', senderSocketId);
    return;
  }

  const pc = createPeerConnection(pid, false);
  try {
    await pc.setRemoteDescription(offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);

    const target = participants.get(pid);
    if (target && target.socketId) {
      socket.emit('answer', {
        targetSocketId: target.socketId,
        answer: pc.localDescription,
      });
    }
  } catch (err) {
    console.error('[webrtc] handleOffer error:', err);
  }
});

// WebRTC シグナリング: Answer を受信
socket.on('answer', async (data) => {
  const { senderSocketId, answer } = data;
  const pid = findParticipantIdBySocketId(senderSocketId);
  if (!pid) return;

  const pc = peerConnections.get(pid);
  if (pc) {
    try {
      await pc.setRemoteDescription(answer);
    } catch (err) {
      console.error('[webrtc] handleAnswer error:', err);
    }
  }
});

// WebRTC シグナリング: ICE Candidate を受信
socket.on('ice-candidate', async (data) => {
  const { senderSocketId, candidate } = data;
  const pid = findParticipantIdBySocketId(senderSocketId);
  if (!pid) return;

  const pc = peerConnections.get(pid);
  if (pc) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (err) {
      console.error('[webrtc] addIceCandidate error:', err);
    }
  }
});

// ルーム移動指示 (Rolling 統合時など)
socket.on('room-move', (data) => {
  console.log('[room-move]', data);
  alert('ルームが統合されました。ページを再読み込みします。');
  window.location.reload();
});

// --- ミュートボタン ---
muteBtn.addEventListener('click', () => {
  isMuted = !isMuted;
  updateMuteUI();
  socket.emit('mute-toggle', { isMuted });
});

// --- 退出ボタン ---
leaveBtn.addEventListener('click', () => {
  if (confirm('ルームを退出しますか？')) {
    // WebRTC 接続をクローズ
    for (const [pid, pc] of peerConnections.entries()) {
      pc.close();
    }
    peerConnections.clear();

    for (const [pid, dc] of dataChannels.entries()) {
      dc.close();
    }
    dataChannels.clear();

    if (localStream) {
      localStream.getTracks().forEach((t) => t.stop());
      localStream = null;
    }

    socket.emit('leave');
    socket.disconnect();
    localStorage.removeItem('itosan_room_id');
    localStorage.removeItem('itosan_participant_id');
    window.location.href = '/';
  }
});

// --- チャット送信ボタン ---
chatSend.addEventListener('click', sendChatMessage);
chatInput.addEventListener('keypress', (e) => {
  if (e.key === 'Enter') sendChatMessage();
});

// --- 自己音量 (将来の WebRTC 音量制御用プレースホルダー) ---
selfVolume.addEventListener('input', (e) => {
  myVolume = parseInt(e.target.value, 10);
});
