const socket = io();

let selectedCategory = 'study';
let selectedMode = 'rolling';

// カテゴリ選択ボタンの切り替え
const categoryBtns = document.querySelectorAll('.category-btn');
const categoryInput = document.getElementById('category');

categoryBtns.forEach((btn) => {
  btn.addEventListener('click', () => {
    // 全てのボタンをリセット
    categoryBtns.forEach((b) => {
      b.classList.remove('bg-indigo-50', 'border-indigo-200', 'text-indigo-700');
      b.classList.add('bg-white', 'border-slate-200', 'text-slate-700');
    });
    // 選択されたボタンをハイライト
    btn.classList.remove('bg-white', 'border-slate-200', 'text-slate-700');
    btn.classList.add('bg-indigo-50', 'border-indigo-200', 'text-indigo-700');
    selectedCategory = btn.dataset.category;
    categoryInput.value = selectedCategory;
  });
});

// ゲストID発行（接続時）
socket.on('connect', () => {
  socket.emit('create-guest');
});

socket.on('guest-created', (data) => {
  localStorage.setItem('itosan_guest_id', data.guestId);
});

// 既にゲストIDがあれば使い回し（ページリロード時）
if (!localStorage.getItem('itosan_guest_id')) {
  localStorage.setItem('itosan_guest_id', crypto.randomUUID());
}

// ルーム形式のラジオ切り替え
document.querySelectorAll('input[name="mode"]').forEach((radio) => {
  radio.addEventListener('change', (e) => {
    selectedMode = e.target.value;
  });
});

// 参加フォーム送信
document.getElementById('join-form').addEventListener('submit', (e) => {
  e.preventDefault();

  const nickname = document.getElementById('nickname').value.trim();
  const gender = document.querySelector('input[name="gender"]:checked').value;
  const age = document.getElementById('age').value.trim();
  const category = selectedCategory;
  const mode = selectedMode;
  const guestId = localStorage.getItem('itosan_guest_id');

  const btn = document.getElementById('join-btn');
  btn.disabled = true;
  btn.textContent = '参加中...';

  socket.emit('join', { guestId, nickname, gender, age, category, mode });
});

// 参加成功 -> ルーム画面へ遷移
socket.on('joined', (data) => {
  localStorage.setItem('itosan_room_id', data.roomId);
  localStorage.setItem('itosan_participant_id', data.participantId);
  localStorage.setItem('itosan_guest_id', data.guestId);
  localStorage.setItem('itosan_category', data.category);
  localStorage.setItem('itosan_mode', data.mode);
  window.location.href = `/room.html?room=${data.roomId}`;
});

// エラー処理
socket.on('error', (data) => {
  alert(data.message || 'エラーが発生しました');
  const btn = document.getElementById('join-btn');
  btn.disabled = false;
  btn.textContent = '音声通話に参加';
});
