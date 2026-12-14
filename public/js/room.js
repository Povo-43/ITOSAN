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
const micLabelEl = document.getElementById('mic-label');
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
const participants = new Map();
const blockedParticipants = new Set();
const peerConnections = new Map();
const dataChannels = new Map();
const remoteAudioElements = new Map();

// WebSocket 音声フォールバック（P2P WebRTC が失敗した場合）
let wsVoice = null;
let wsVoiceRoomId = null;
let audioContext = null;
let workletNode = null;
let mediaStreamSource = null;

// --- WebRTC 設定 ---
const iceConfig = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ],
};

function findParticipantIdBySocketId(socketId) {
  for (const [pid, p] of participants.entries()) {
    if (p.socketId === socketId) return pid;
  }
  return null;
}

// --- WebRTC 初期化 ---
async function initWebRTC() {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    localStream.getAudioTracks()[0].enabled = !isMuted;
    updateMuteUI();
  } catch (err) {
    console.error('[webrtc] mic access error:', err);
    alert('マイクの利用許可が得られませんでした。マイクなしで参加します。');
  }
}

// --- PeerConnection 作成 ---
function createPeerConnection(pid, isInitiator) {
  if (peerConnections.has(pid)) return peerConnections.get(pid);

  const pc = new RTCPeerConnection(iceConfig);

  if (localStream) {
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  }

  if (isInitiator) {
    const dc = pc.createDataChannel('chat', { negotiated: false });
    setupDataChannel(dc, pid);
  }

  pc.ondatachannel = (event) => setupDataChannel(event.channel, pid);
  pc.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (remoteStream) playRemoteAudio(pid, remoteStream);
  };

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      const p = participants.get(pid);
      if (p && p.socketId) socket.emit('ice-candidate', { targetSocketId: p.socketId, candidate: event.candidate });
    }
  };

  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    updateConnectionStatus(pid, state);
    if (state === 'failed') {
      onPeerConnectionFailed(pid);
    }
  };

  peerConnections.set(pid, pc);

  if (isInitiator) {
    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .then(() => {
        setTimeout(() => {
          const p = participants.get(pid);
          if (p && p.socketId && pc.signalingState === 'stable') {
            socket.emit('offer', { targetSocketId: p.socketId, offer: pc.localDescription });
          }
        }, 800);
      });
  }

  return pc;
}

// --- データチャンネル ---
function setupDataChannel(dc, pid) {
  dc.onopen = () => updateChatSendButtonState();
  dc.onmessage = (event) => {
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
  dc.onclose = () => { dataChannels.delete(pid); updateChatSendButtonState(); };
  dataChannels.set(pid, dc);
}

// --- WebSocket 音声フォールバック ---

function initWsVoice(roomId) {
  if (wsVoice && wsVoice.readyState === WebSocket.OPEN) return;
  const wsUrl = new URL(`/ws/voice?room=${encodeURIComponent(roomId)}&pid=${encodeURIComponent(participantId)}`, window.location.origin);
  wsUrl.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  wsVoice = new WebSocket(wsUrl);
  wsVoice.binaryType = 'arraybuffer';

  wsVoice.onopen = () => {
    console.log('[ws/voice] connected');
    startWsVoiceCapture();
  };

  wsVoice.onmessage = (event) => {
    if (event.data instanceof ArrayBuffer) {
      const view = new DataView(event.data);
      const senderLen = view.getUint32(0, true);
      if (senderLen > 0 && senderLen < event.data.byteLength - 4) {
        const senderId = new TextDecoder().decode(new Uint8Array(event.data, 4, senderLen));
        const pcm = new Float32Array(event.data, 4 + senderLen);
        playWsVoicePcm(senderId, pcm);
      } else {
        playWsVoicePcm('unknown', new Float32Array(event.data));
      }
    }
  };

  wsVoice.onclose = () => {
    console.log('[ws/voice] closed');
    stopWsVoiceCapture();
    wsVoice = null;
  };

  wsVoice.onerror = (err) => {
    console.error('[ws/voice] error:', err);
  };
}

const voiceWorkletCode = `
class VoiceRelayProcessor extends AudioWorkletProcessor {
  process(inputs, outputs, parameters) {
    const input = inputs[0];
    if (input && input[0]) {
      // ゼロコピーでメインスレッドへ転送
      this.port.postMessage({ buffer: input[0].buffer }, [input[0].buffer]);
    }
    return true;
  }
}
registerProcessor('voice-relay-processor', VoiceRelayProcessor);
`;

async function startWsVoiceCapture() {
  if (!localStream) return;
  if (!audioContext) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }
  }
  mediaStreamSource = audioContext.createMediaStreamSource(localStream);

  if (!workletNode) {
    const blob = new Blob([voiceWorkletCode], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    await audioContext.audioWorklet.addModule(url);
    workletNode = new AudioWorkletNode(audioContext, 'voice-relay-processor');
    workletNode.port.onmessage = (event) => {
      if (isMuted || !wsVoice || wsVoice.readyState !== WebSocket.OPEN) return;
      const pcm = new Float32Array(event.data.buffer);
      sendWsVoicePcm(pcm);
    };
  }

  mediaStreamSource.connect(workletNode);
  workletNode.connect(audioContext.destination);
}

function stopWsVoiceCapture() {
  if (workletNode) {
    workletNode.disconnect();
    workletNode.port.onmessage = null;
    workletNode = null;
  }
  if (mediaStreamSource) {
    mediaStreamSource.disconnect();
    mediaStreamSource = null;
  }
}

function sendWsVoicePcm(pcm) {
  if (!wsVoice || wsVoice.readyState !== WebSocket.OPEN) return;
  const senderIdBytes = new TextEncoder().encode(participantId);
  const len = senderIdBytes.length;
  const buffer = new ArrayBuffer(4 + len + pcm.byteLength);
  const view = new Uint8Array(buffer);
  new DataView(buffer).setUint32(0, len, true);
  view.set(senderIdBytes, 4);
  view.set(new Uint8Array(pcm.buffer), 4 + len);
  wsVoice.send(buffer);
}

function playWsVoicePcm(senderId, pcm) {
  if (!audioContext) {
    audioContext = new (window.AudioContext || window.webkitAudioContext)();
  }
  const buffer = audioContext.createBuffer(1, pcm.length, audioContext.sampleRate);
  buffer.copyToChannel(pcm, 0);
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(audioContext.destination);
  source.start();
  source.onended = () => {
    source.disconnect();
  };
}

function onPeerConnectionFailed(pid) {
  console.log(`[webrtc] P2P failed for ${pid}, switching to WebSocket voice fallback`);
  if (!wsVoiceRoomId) return;
  initWsVoice(wsVoiceRoomId);
  updateConnectionStatus(pid, 'relayed');
}

// --- 音声再生 ---
function playRemoteAudio(pid, stream) {
  let audioEl = remoteAudioElements.get(pid);
  if (!audioEl) {
    audioEl = new Audio();
    audioEl.autoplay = true;
    audioEl.setAttribute('playsinline', '');
    remoteAudioElements.set(pid, audioEl);
  }
  audioEl.srcObject = stream;
  updateRemoteVolume(pid);
}

function updateRemoteVolume(pid) {
  const p = participants.get(pid);
  const audioEl = remoteAudioElements.get(pid);
  if (p && audioEl) {
    audioEl.volume = blockedParticipants.has(pid) ? 0 : p.volume / 100;
  }
}

// --- 接続状態 ---
function updateConnectionStatus(pid, state) {
  const card = document.getElementById(`participant-${pid}`);
  if (!card) return;
  const dot = card.querySelector('.status-dot');
  const text = card.querySelector('.status-text');
  let color = 'bg-slate-400';
  let label = state;
  switch (state) {
    case 'connected': color = 'bg-green-500'; label = '接続中'; break;
    case 'connecting': color = 'bg-yellow-500'; label = '接続中...'; break;
    case 'closed': case 'failed': color = 'bg-red-500'; label = '切断'; break;
  }
  if (dot) dot.className = `status-dot w-2 h-2 rounded-full ${color}`;
  if (text) text.textContent = label;
}

// --- ミュート ---
function updateMuteUI() {
  micIndicator.className = `w-2 h-2 rounded-full ${isMuted ? 'bg-slate-400' : 'bg-green-500'}`;
  micStatusEl.textContent = isMuted ? 'ミュート中' : '接続中';
  micLabelEl.textContent = isMuted ? 'ミュート' : 'マイクON';
  muteBtn.className = `btn btn-sm ${isMuted ? 'btn-danger' : 'btn-secondary'}`;
  if (localStream) {
    localStream.getAudioTracks()[0].enabled = !isMuted;
  }
}

// --- チャット送信ボタン ---
function updateChatSendButtonState() {
  const hasOpenDC = Array.from(dataChannels.values()).some((dc) => dc.readyState === 'open');
  chatSend.disabled = chatInput.value.trim().length === 0 || !hasOpenDC;
}

// --- UI ヘルパー ---
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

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
  if (existing) { updateParticipantCard(id); return; }

  const p = participants.get(id);
  if (!p) return;
  const isMe = id === participantId;
  const isBlocked = blockedParticipants.has(id);

  const card = document.createElement('div');
  card.id = `participant-${id}`;
  card.className = 'border border-slate-200 bg-white rounded p-2 mb-2 flex items-center justify-between';

  card.innerHTML = `
    <div class="flex-1 min-w-0 flex items-center gap-2">
      <span class="text-sm text-slate-900 truncate">${escapeHtml(p.nickname)}</span>
      ${isMe ? '<span class="text-xs bg-indigo-100 text-indigo-700 px-1.5 py-0.5 rounded">自分</span>' : ''}
      ${p.isMuted ? '<span class="text-xs bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded">ミュート</span>' : ''}
      ${isBlocked ? '<span class="text-xs bg-red-100 text-red-700 px-1.5 py-0.5 rounded">ブロック済み</span>' : ''}
    </div>
    <div class="flex items-center gap-2">
      <div class="flex items-center gap-1">
        <span class="status-dot w-2 h-2 rounded-full ${p.isMuted || isBlocked ? 'bg-slate-400' : 'bg-green-500'}"></span>
        <span class="status-text text-xs text-slate-500">${p.isMuted ? 'ミュート中' : isBlocked ? 'ブロック済み' : '接続中'}</span>
      </div>
      ${!isMe ? `
      <div class="flex flex-col items-center gap-1">
        <label class="text-xs text-slate-500">音量</label>
        <input type="range" min="0" max="100" value="${isBlocked ? 0 : 100}" class="range-slider w-16 participant-volume" data-participant-id="${id}" ${isBlocked ? 'disabled' : ''} />
      </div>
      <div class="flex gap-1">
        <button class="report-btn btn btn-sm btn-secondary" data-participant-id="${id}">通報</button>
        <button class="block-btn btn btn-sm ${isBlocked ? 'btn-danger' : 'btn-secondary'}" data-participant-id="${id}">${isBlocked ? '解除' : 'ブロック'}</button>
      </div>
      ` : ''}
    </div>
  `;

  participantsListEl.appendChild(card);

  if (!isMe) {
    card.querySelector('.report-btn').addEventListener('click', () => {
      const reason = prompt('通報理由を入力してください：');
      if (reason && reason.trim()) {
        socket.emit('report', { reportedId: id, reason: reason.trim() });
        socket.once('report-sent', () => alert('通報を受け付けました。'));
      }
    });
    card.querySelector('.block-btn').addEventListener('click', () => {
      if (isBlocked) {
        blockedParticipants.delete(id);
        socket.emit('block', { blockedId: id });
      } else {
        blockedParticipants.add(id);
        socket.emit('block', { blockedId: id });
      }
      updateParticipantCard(id);
      updateRemoteVolume(id);
      updateChatSendButtonState();
    });
    card.querySelector('.participant-volume').addEventListener('input', (e) => {
      const vol = parseInt(e.target.value, 10);
      const p2 = participants.get(id);
      if (p2) { p2.volume = vol; updateRemoteVolume(id); }
    });
  }
}

function updateParticipantCard(id) {
  const card = document.getElementById(`participant-${id}`);
  if (!card) return;
  const p = participants.get(id);
  if (!p) return;
  const isBlocked = blockedParticipants.has(id);
  const blockBtn = card.querySelector('.block-btn');
  const volInput = card.querySelector('.participant-volume');
  const dot = card.querySelector('.status-dot');
  const text = card.querySelector('.status-text');

  if (blockBtn) {
    blockBtn.textContent = isBlocked ? '解除' : 'ブロック';
    blockBtn.className = `btn btn-sm ${isBlocked ? 'btn-danger' : 'btn-secondary'}`;
  }
  if (volInput) { volInput.value = isBlocked ? 0 : p.volume; volInput.disabled = isBlocked; }
  if (dot) dot.className = `status-dot w-2 h-2 rounded-full ${p.isMuted || isBlocked ? 'bg-slate-400' : 'bg-green-500'}`;
  if (text) text.textContent = p.isMuted ? 'ミュート中' : isBlocked ? 'ブロック済み' : '接続中';
}

function updateParticipantCount(count) {
  participantCountEl.textContent = count + '人';
  const emptyMsg = participantsListEl.querySelector('.text-center');
  if (count > 0 && emptyMsg) emptyMsg.remove();
  if (count === 0 && !emptyMsg) {
    const div = document.createElement('div');
    div.className = 'text-center text-xs text-slate-400 py-10';
    div.textContent = '参加者がいません';
    participantsListEl.appendChild(div);
  }
}

function appendChatMessage(name, text, timestamp, isMe) {
  const div = document.createElement('div');
  div.className = `flex ${isMe ? 'justify-end' : 'justify-start'} mb-1`;
  const time = new Date(timestamp).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
  div.innerHTML = `
    <div class="max-w-[80%] ${isMe ? 'bg-indigo-100 text-indigo-900' : 'bg-slate-100 text-slate-900'} px-2.5 py-1.5 rounded text-sm">
      <div class="flex items-center gap-1 mb-0.5">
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
  div.innerHTML = `<span class="text-[10px] text-slate-400 bg-slate-100 px-1.5 py-0.5 rounded-full">${escapeHtml(text)}</span>`;
  chatMessages.appendChild(div);
  chatMessages.scrollTop = chatMessages.scrollHeight;
}

// --- Socket.io ---
socket.on('connect', () => {
  socket.emit('join', { guestId, nickname: myNickname, gender: '', age: '', category: '', mode: '' });
  initWebRTC();
});

socket.on('joined', (data) => {
  roomInfoEl.textContent = `ルームID: ${data.roomId} / ${data.category} / ${data.mode}`;
  wsVoiceRoomId = data.roomId;
});

socket.on('participants-list', (data) => {
  participants.clear();
  participantsListEl.innerHTML = '';
  data.participants.forEach((p) => addParticipantCard(p));
  updateParticipantCount(data.participants.length);
  // 既存参加者とのPCは、IDの小さい方だけが作成する（重複防止）
  data.participants.forEach((p) => {
    if (p.id !== participantId && participantId < p.id && !peerConnections.has(p.id)) {
      createPeerConnection(p.id, true);
    }
  });
});

socket.on('participant-joined', (data) => {
  addParticipantCard(data.participant);
  updateParticipantCount(participantsListEl.children.length);
  appendSystemMessage(`${data.participant.nickname || data.participant.guestId} が参加しました`);
  // IDの小さい方だけがイニシアターとなりPCを作成（重複防止）
  if (data.participant.id !== participantId && participantId < data.participant.id && !peerConnections.has(data.participant.id)) {
    createPeerConnection(data.participant.id, true);
  }
});

socket.on('participant-left', (data) => {
  const card = document.getElementById(`participant-${data.participantId}`);
  if (card) card.remove();
  const pc = peerConnections.get(data.participantId);
  if (pc) { pc.close(); peerConnections.delete(data.participantId); }
  const dc = dataChannels.get(data.participantId);
  if (dc) { dc.close(); dataChannels.delete(data.participantId); }
  blockedParticipants.delete(data.participantId);
  const audioEl = remoteAudioElements.get(data.participantId);
  if (audioEl) { audioEl.srcObject = null; remoteAudioElements.delete(data.participantId); }
  participants.delete(data.participantId);
  updateParticipantCount(participantsListEl.children.length);
  appendSystemMessage('参加者が退出しました');
  updateChatSendButtonState();
});

socket.on('participant-muted', (data) => {
  const p = participants.get(data.participantId);
  if (p) { p.isMuted = data.isMuted; updateParticipantCard(data.participantId); }
});

socket.on('chat-message', (data) => {
  appendChatMessage(data.nickname, data.message, data.timestamp, false);
});

socket.on('error', (data) => alert(data.message || 'エラーが発生しました'));

socket.on('offer', async (data) => {
  const pid = findParticipantIdBySocketId(data.senderSocketId);
  if (!pid) return;
  const pc = createPeerConnection(pid, false);
  try {
    await pc.setRemoteDescription(data.offer);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    const target = participants.get(pid);
    if (target && target.socketId) socket.emit('answer', { targetSocketId: target.socketId, answer: pc.localDescription });
  } catch (err) { console.error('[webrtc] handleOffer error:', err); }
});

socket.on('answer', async (data) => {
  const pid = findParticipantIdBySocketId(data.senderSocketId);
  if (!pid) return;
  const pc = peerConnections.get(pid);
  if (pc) {
    try { await pc.setRemoteDescription(data.answer); } catch (err) { console.error('[webrtc] handleAnswer error:', err); }
  }
});

socket.on('ice-candidate', async (data) => {
  const pid = findParticipantIdBySocketId(data.senderSocketId);
  if (!pid) return;
  const pc = peerConnections.get(pid);
  if (pc) {
    try { await pc.addIceCandidate(data.candidate); } catch (err) { console.error('[webrtc] addIceCandidate error:', err); }
  }
});

socket.on('room-move', () => {
  alert('ルームが統合されました。ページを再読み込みします。');
  window.location.reload();
});

// --- イベント ---
muteBtn.addEventListener('click', () => {
  isMuted = !isMuted;
  updateMuteUI();
  socket.emit('mute-toggle', { isMuted });
});

leaveBtn.addEventListener('click', () => {
  if (confirm('ルームを退出しますか？')) {
    for (const pc of peerConnections.values()) pc.close();
    peerConnections.clear();
    for (const dc of dataChannels.values()) dc.close();
    dataChannels.clear();
    stopWsVoiceCapture();
    if (wsVoice) { wsVoice.close(); wsVoice = null; }
    if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
    socket.emit('leave');
    socket.disconnect();
    localStorage.removeItem('itosan_room_id');
    localStorage.removeItem('itosan_participant_id');
    window.location.href = '/';
  }
});

chatSend.addEventListener('click', () => {
  const text = chatInput.value.trim();
  if (!text) return;
  const msg = JSON.stringify({ type: 'chat', text, timestamp: Date.now() });
  for (const dc of dataChannels.values()) {
    if (dc.readyState === 'open') dc.send(msg);
  }
  appendChatMessage('自分', text, Date.now(), true);
  chatInput.value = '';
  updateChatSendButtonState();
});

chatInput.addEventListener('input', updateChatSendButtonState);
chatInput.addEventListener('keypress', (e) => { if (e.key === 'Enter') chatSend.click(); });

selfVolume.addEventListener('input', (e) => { myVolume = parseInt(e.target.value, 10); });
