'use strict';

// ============================================================================
// sequential.js — Client của chế độ 2: VẼ NỐI TIẾP
//
// Module độc lập, dùng chung hạ tầng với client.js qua `window.DCTS`
// (socket, state, showPage, toast, sendChat...). Quản lý:
//   • màn hình chơi: vai trò (vẽ / xem / chờ), đồng hồ, nút "Xong", thứ tự vẽ;
//   • bảng vẽ iframe riêng, với DẢI THAM CHIẾU (đáy bức vẽ của người trước);
//   • khôi phục phiên giữa chừng;
//   • phát lại time-lapse (REPLAY) cuối ván — cùng bộ điều khiển với chế độ Vẽ chồng lớp
//     (1x / 2x / 4x, tạm dừng, bỏ qua, xem lại từ màn kết quả), máy quay trượt xuống theo từng phần;
//   • khung CHỦ ĐỀ từ vựng vẽ (chung cho cả phòng);
//   • màn hình kết quả: ghép các phần thành MỘT bức tranh dài + tải PNG.
//
// Server là nguồn sự thật: ai được vẽ, ai được thấy gì, dải đáy nào được gửi đều do
// server quyết định. Client chỉ hiển thị và gửi thao tác.
// ============================================================================

(function () {
  const MAX_EXPORT_PIXELS = 16_000_000;   // an toàn cho canvas trên điện thoại (iOS ≈ 16.7 triệu pixel)
  const EXPORT_WIDTH = 1200;              // chiều rộng ảnh tải về (px)
  const CONFIRM_MS = 3000;                // nút "Xong" cần bấm 2 lần trong khoảng này

  // ----- Mô hình thời gian của phần phát lại (ms ở tốc độ 1x) — cùng thông số với chế độ Vẽ chồng lớp -----
  const REPLAY_WIDTH = 720;               // độ rộng khung phát lại (px); tranh dài nên chọn nhỏ để nhẹ bộ nhớ
  const RP = Object.freeze({
    STROKE_BASE: 60,      // thời gian tối thiểu của một nét…
    PER_POINT: 5,         // …cộng thêm theo số điểm
    STROKE_MIN: 70,
    STROKE_MAX: 800,
    STROKE_GAP: 35,       // nghỉ giữa hai nét
    SECTION_MIN: 1200,    // một phần được co/giãn về khoảng này để luôn "nhanh mà vẫn nhìn rõ"
    SECTION_MAX: 5500,
    PAN: 550,             // máy quay trượt xuống phần kế tiếp (không vẽ nét nào trong lúc trượt)
    END_HOLD: 1500,       // giữ khung hình cuối trước khi sang kết quả
    MAX_DT: 100,          // chặn bước thời gian khi tab bị treo
  });
  const SPEEDS = [1, 2, 4];

  let D = null;                            // window.DCTS
  let wired = false;

  // Trạng thái riêng của chế độ 2 (mọi giá trị đều đến từ server).
  const seq = {
    active: false,
    phase: 'LOBBY',        // DRAWING | TURN_END | REPLAY (chỉ ở client, cuối ván) | GAME_END | LOBBY
    role: 'none',          // drawer | watcher | waiting | none
    index: -1,
    total: 0,
    drawerId: null,
    drawerName: '',
    nextDrawerId: null,
    nextDrawerName: '',
    order: [],
    stripRatio: 0.18,
    timer: { anchor: 0, remaining: 0, total: 0, running: false },
    result: null,
    topic: null,           // chủ đề từ vựng của ván: { tu, nhom, goiY[] } — chỉ người vẽ đầu tiên thấy khi chơi
    pendingResult: null,   // kết quả chờ phát lại xong mới hiện
    stayCount: 0,          // số người xác nhận "ở lại phòng" ở màn kết quả (tính cả host)
  };

  // ----- DOM (tra cứu lúc init, khi DOM đã sẵn sàng) -----
  const el = {};
  const ids = [
    'khungVeNoiTiep', 'seqRole', 'seqTurnLabel', 'seqDoneBtn', 'seqTimerLabel', 'seqTimer', 'seqOrder',
    'seqBanner', 'seqSecret', 'seqSecretTitle', 'seqSecretText', 'seqHelp',
    'inputChatNoiTiep', 'btnGuiChatNoiTiep',
    'seqArtwork', 'seqArtworkWrap', 'seqDownloadBtn', 'seqContributors', 'seqResultNote',
    'seqLeaveBtn', 'seqContinueBtn', 'seqContinueNote',
    'seqTopic', 'seqTopicWord', 'seqTopicCat', 'seqTopicHints', 'seqResultTopic',
    'seqReplay', 'seqReplayCanvas', 'seqReplayPaused', 'seqReplayPlay', 'seqReplayProgress', 'seqReplayFill',
    'seqReplayTicks', 'seqReplaySpeed', 'seqReplaySkip', 'seqReplayAgainBtn',
  ];

  const pendingTool = []; // việc cần làm khi iframe bảng vẽ tải xong

  const tool = () => (el.khungVeNoiTiep.contentWindow && el.khungVeNoiTiep.contentWindow.drawingTool) || null;
  function whenToolReady(fn) {
    const t = tool();
    if (t) fn(t); else pendingTool.push(fn);
  }

  // ==========================================================================
  // Bảng vẽ (iframe): nối sự kiện vẽ lên socket + áp quyền vẽ
  // ==========================================================================
  /** Chỉ người đang tới lượt, trong pha DRAWING, mới được gửi nét vẽ lên server. */
  const canDraw = () => seq.active && seq.role === 'drawer' && seq.phase === 'DRAWING';

  function wireFrame() {
    const w = el.khungVeNoiTiep.contentWindow;
    if (!w || !w.drawingTool) return;
    if (!w.__daNoiSeq) {
      w.__daNoiSeq = true;
      // Giao diện iframe gọn như chế độ 1: ẩn topbar, người không vẽ không thấy bộ công cụ.
      const st = w.document.createElement('style');
      st.textContent = [
        '.topbar{display:none!important}',
        '.app-shell{padding:0!important}',
        'body{background:transparent!important}',
        'body.khach .sidebar{display:none!important}',
        'body.khach .layout{grid-template-columns:minmax(0,1fr)!important}',
        'body.khach .board-panel{box-shadow:none!important;border:0!important;background:transparent!important}',
        'body.khach .board-header,body.khach .board-footer{display:none!important}',
      ].join('');
      w.document.head.appendChild(st);

      const send = (event, detail) => { if (canDraw()) D.socket.emit(event, detail); };
      w.addEventListener('drawing:stroke-start', (e) => send('draw:stroke-start', e.detail));
      w.addEventListener('drawing:stroke-points', (e) => send('draw:stroke-points', e.detail));
      w.addEventListener('drawing:stroke-end', (e) => send('draw:stroke-end', e.detail));
      w.addEventListener('drawing:undo', (e) => send('draw:undo', e.detail));
      w.addEventListener('drawing:redo', (e) => send('draw:redo', e.detail));
      w.addEventListener('drawing:clear', () => send('draw:clear'));
    }
    // Nét đến sớm hơn lúc iframe sẵn sàng (vd. tải lại trang giữa chừng) được áp ngay bây giờ.
    if (D.state.gameMode === D.GAME_MODES.SEQUENTIAL) D.flushHangDoiNet(w);
    for (const fn of pendingTool.splice(0)) fn(w.drawingTool);
    applyPermissions();
  }

  function applyPermissions() {
    const frame = el.khungVeNoiTiep;
    const drawing = canDraw();
    frame.style.pointerEvents = drawing ? 'auto' : 'none';
    const doc = frame.contentDocument;
    if (doc && doc.body) doc.body.classList.toggle('khach', seq.role !== 'drawer');
  }

  // ==========================================================================
  // Đồng hồ
  // ==========================================================================
  function startTimer(ms, totalMs = 0) {
    seq.timer = { anchor: performance.now(), remaining: Math.max(0, Number(ms) || 0), total: totalMs || seq.timer.total, running: true };
    renderTimer();
  }
  function stopTimer() {
    seq.timer.running = false;
    el.seqTimer.textContent = '--:--';
    el.seqTimer.classList.remove('danger');
  }
  function timerLeft() {
    return seq.timer.running ? Math.max(0, seq.timer.remaining - (performance.now() - seq.timer.anchor)) : 0;
  }
  function renderTimer() {
    if (!seq.timer.running) return;
    const secs = Math.ceil(timerLeft() / 1000);
    el.seqTimer.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    el.seqTimer.classList.toggle('danger', seq.phase === 'DRAWING' && secs <= 10);
    if (seq.phase === 'TURN_END') renderBanner();
  }

  // ==========================================================================
  // Giao diện màn hình chơi
  // ==========================================================================
  const myId = () => D.state.myId;
  const myOrderNo = () => seq.order.findIndex(o => o.id === myId()) + 1;

  function renderOrder() {
    el.seqOrder.innerHTML = '';
    const ICON = { done: '✅', drawing: '✏️', pending: '⏳', skipped: '⏭️' };
    const replaying = !!replay.player && replay.activeId;
    // Khi phát lại: phần đang phát sáng lên (✏️), các phần chưa tới mờ đi (⏳) — theo thứ tự trong bức tranh.
    const pos = new Map(((seq.result && seq.result.artwork && seq.result.artwork.sections) || []).map((sc, k) => [sc.playerId, k]));
    const activePos = replaying ? pos.get(replay.activeId) : -1;
    seq.order.forEach((o, i) => {
      const player = D.state.players.find(p => p.id === o.id);
      let status = o.status;
      if (replaying && pos.has(o.id)) status = pos.get(o.id) === activePos ? 'drawing' : pos.get(o.id) > activePos ? 'pending' : 'done';
      const chip = document.createElement('span');
      chip.className = `seq-chip ${status}`;
      if (o.id === myId()) chip.classList.add('me');
      if (player && (player.ngatKetNoi || player.daRoi)) chip.classList.add('offline');
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = `${i + 1}.`;
      const name = document.createElement('span');
      name.textContent = `${ICON[status] || ''} ${player ? player.ten : o.name}${o.id === myId() ? ' (bạn)' : ''}`;
      chip.append(no, name);
      el.seqOrder.appendChild(chip);
    });
  }

  function renderRole() {
    const pct = Math.round(seq.stripRatio * 100);
    let role = '';
    let help = '';
    let secretTitle = '';
    let secretText = '';
    if (seq.phase === 'REPLAY' || replay.review) {
      role = '▶️ Xem lại time-lapse bức tranh';
      help = 'Cả bức tranh được vẽ lại nhanh theo thứ tự, từ phần đầu tới phần cuối; máy quay trượt xuống theo từng người vẽ.';
    } else if (seq.phase === 'TURN_END' && seq.nextDrawerId === myId()) {
      role = '🎯 Chuẩn bị — sắp đến lượt bạn!';
    } else if (seq.role === 'drawer') {
      role = '✏️ Đến lượt BẠN vẽ!';
      help = seq.index === 0
        ? `Bạn vẽ đầu tiên trên canvas trắng. Người sau chỉ thấy ~${pct}% dải đáy tranh. Bấm “Xong” khi hoàn thành.`
        : `Vẽ tiếp từ ~${pct}% dải đáy tranh của người trước. Bấm “Xong” khi hoàn thành.`;
    } else if (seq.role === 'watcher') {
      role = `👀 ${seq.drawerName || 'Ai đó'} đang vẽ — bạn xem trực tiếp`;
      help = 'Bạn đã vẽ xong. Xem trực tiếp phần đang vẽ.';
    } else if (seq.role === 'waiting') {
      role = `⏳ Chưa tới lượt bạn — ${seq.drawerName || 'Ai đó'} đang vẽ`;
      help = 'Bức tranh được giữ kín cho tới lượt bạn.';
      secretTitle = 'Chưa tới lượt bạn';
      secretText = `Bạn là người thứ ${myOrderNo()}/${seq.total}.`;
    } else {
      role = 'Đang chờ...';
    }
    el.seqRole.textContent = role;
    // Khi xem lại, phần đang phát đổi liên tục (hiện ở thanh thứ tự) nên không hiện số phần cố định ở đây.
    el.seqTurnLabel.textContent = seq.phase !== 'REPLAY' && !replay.review && seq.total ? `Phần ${seq.index + 1}/${seq.total}` : '';
    el.seqHelp.textContent = help || 'Mỗi người vẽ tiếp một phần của bức tranh.';
    el.seqTimerLabel.textContent = seq.phase === 'REPLAY' || replay.review ? 'CÒN LẠI' : seq.phase === 'TURN_END' ? 'CHUYỂN LƯỢT' : seq.role === 'drawer' ? 'THỜI GIAN CỦA BẠN' : 'THỜI GIAN PHẦN NÀY';
    // Che bức tranh với người chưa tới lượt (server cũng không gửi nét nào cho họ).
    const hideCanvas = seq.role === 'waiting' && seq.phase !== 'GAME_END';
    el.seqSecret.hidden = !hideCanvas;
    if (hideCanvas) {
      el.seqSecretTitle.textContent = seq.phase === 'TURN_END' && seq.nextDrawerId === myId() ? 'Sắp đến lượt bạn!' : secretTitle;
      el.seqSecretText.textContent = seq.phase === 'TURN_END' && seq.nextDrawerId === myId()
        ? `Sắp thấy dải đáy của ${seq.drawerName || 'người trước'}.`
        : secretText;
    }
    // Nút "Xong": chỉ người đang vẽ.
    el.seqDoneBtn.hidden = !canDraw();
    if (!canDraw()) resetDoneButton();
  }

  function renderBanner() {
    if (seq.phase === 'TURN_END') {
      const secs = Math.max(0, Math.ceil(timerLeft() / 1000));
      el.seqBanner.textContent = seq.nextDrawerName
        ? `🔒 Phần của ${seq.drawerName} đã khoá — tiếp theo: ${seq.nextDrawerId === myId() ? 'BẠN' : seq.nextDrawerName} (${secs}s)`
        : `🔒 Phần của ${seq.drawerName} đã khoá — đang ghép bức tranh...`;
      el.seqBanner.hidden = false;
    } else {
      el.seqBanner.hidden = true;
    }
  }

  let doneConfirmUntil = 0;
  let doneConfirmTimer = 0;
  function resetDoneButton() {
    doneConfirmUntil = 0;
    clearTimeout(doneConfirmTimer);
    el.seqDoneBtn.textContent = '✅ Xong';
    el.seqDoneBtn.disabled = false;
  }

  /** Chỉ người đang vẽ (và không phải người cuối cùng) cần đường gợi ý dải của người sau. */
  function nextHintRatio() {
    return seq.role === 'drawer' && seq.phase === 'DRAWING' && seq.index < seq.total - 1 ? seq.stripRatio : null;
  }

  /**
   * Khung CHỦ ĐỀ (từ vựng vẽ) — server chỉ gửi cho người vẽ đầu tiên trong lúc chơi.
   * Màn kết quả mới công bố chủ đề cho cả phòng (xem renderResultTopic).
   * Chỉ dùng textContent: dữ liệu đến từ server nhưng không bao giờ được chèn như HTML.
   */
  function renderTopic() {
    const t = seq.topic;
    if (!el.seqTopic) return;
    el.seqTopic.hidden = !t;
    if (!t) return;
    el.seqTopicWord.textContent = t.tu;
    el.seqTopicCat.textContent = t.nhom || '';
    el.seqTopicCat.hidden = !t.nhom;
    const hints = Array.isArray(t.goiY) ? t.goiY : [];
    el.seqTopicHints.textContent = hints.length ? `Từ vựng gợi ý (từ trên xuống): ${hints.join(' · ')}` : '';
  }

  function renderResultTopic() {
    if (!el.seqResultTopic) return;
    const t = seq.topic;
    el.seqResultTopic.hidden = !t;
    el.seqResultTopic.textContent = '';
    if (!t) return;
    const b = document.createElement('b');
    b.textContent = t.tu;
    el.seqResultTopic.append('🎲 Chủ đề: ', b, t.nhom ? ` · ${t.nhom}` : '');
  }

  function stayNote(count = seq.stayCount) {
    const min = (D.state.room && D.state.room.soNguoiToiThieu) || 3;
    return count > 0
      ? `${count}/${min} người xác nhận ở lại.`
      : `Cần ${min} người xác nhận ở lại để mở ván mới.`;
  }

  function renderResultActionLabel() {
    if (el.seqContinueBtn) el.seqContinueBtn.textContent = D.isHost() ? '🎮 Ván mới' : '🔁 Ở lại phòng';
  }

  function showPlayPage() {
    D.showPage(D.pages.manHinhNoiTiep);
  }

  // ==========================================================================
  // Sự kiện từ server
  // ==========================================================================
  function onTurnStarted(d) {
    seq.active = true;
    seq.phase = 'DRAWING';
    seq.role = d.vaiTro || 'waiting';
    seq.index = d.index;
    seq.total = d.total;
    seq.drawerId = d.drawerId;
    seq.drawerName = d.drawerName;
    seq.nextDrawerId = null;
    seq.nextDrawerName = '';
    seq.order = d.order || [];
    seq.stripRatio = d.stripRatio || seq.stripRatio;
    seq.topic = d.chuDe || seq.topic;
    D.state.phase = 'DRAWING';
    D.state.role = null;               // vai trò Vẽ & Đoán không dùng ở chế độ này
    D.hangDoiNet.length = 0;
    stopReplay();

    showPlayPage();
    renderTopic();
    whenToolReady((t) => {
      t.clear();                        // bỏ nét của phần trước
      t.setSequentialStrip(seq.role === 'waiting' ? null : d.strip);
      t.setSequentialNextHint(nextHintRatio());
    });
    startTimer(d.conLaiMs, d.totalMs);
    renderOrder();
    renderRole();
    renderBanner();
    applyPermissions();
    if (seq.role === 'drawer') D.sfx('turnStart');
  }

  function onTurnEnded(d) {
    seq.phase = 'TURN_END';
    seq.drawerId = d.drawerId;
    seq.drawerName = d.drawerName;
    seq.nextDrawerId = d.nextDrawerId;
    seq.nextDrawerName = d.nextDrawerName || '';
    seq.order = d.order || seq.order;
    // Người vừa vẽ xong chuyển sang vai "xem" để theo dõi các phần sau.
    if (seq.role === 'drawer') seq.role = 'watcher';
    D.state.phase = 'TURN_END';
    whenToolReady((t) => t.setSequentialNextHint(null));
    startTimer(d.conLaiMs);
    renderOrder();
    renderRole();
    renderBanner();
    applyPermissions();
    D.sfx('turnEnd');
  }

  /**
   * Hết ván: phát lại time-lapse toàn bộ bức tranh (giống chế độ Vẽ chồng lớp) rồi mới sang màn kết quả.
   * Phát lại hoàn toàn ở client — mọi nét đã nằm trong `seq:game_ended` — nên mỗi người xem/bỏ qua độc lập, không cần chờ nhau.
   * Khôi phục phiên (quiet) và ván không có nét nào thì vào thẳng kết quả.
   */
  function onGameEnded(d, { quiet = false } = {}) {
    stopReplay();
    seq.active = false;
    seq.phase = 'GAME_END';
    seq.role = 'none';
    seq.result = d;
    seq.stayCount = 0;
    seq.topic = (d && d.chuDe) || seq.topic;
    D.state.phase = 'GAME_END';
    D.state.role = null;
    stopTimer();
    el.seqBanner.hidden = true;
    el.seqSecret.hidden = true;
    applyPermissions();
    const artwork = d && d.artwork;
    if (!quiet && artwork && buildReplayTimeline(artwork).hasStrokes) {
      seq.phase = 'REPLAY';
      seq.pendingResult = d;
      showPlayPage();
      // Chưa hiện chủ đề ở pha xem lại; màn kết quả mới công bố cho cả phòng.
      renderRole();
      renderOrder();
      startReplay({ review: false });
      return;
    }
    showResult(d, { sound: !quiet });
  }

  function showResult(d, { sound = false } = {}) {
    seq.pendingResult = null;
    seq.phase = 'GAME_END';
    renderResult(d);
    D.showPage(D.pages.manHinhKetQuaNoiTiep);
    if (sound) D.sfx('correct');
  }

  /** Dựng lại màn hình từ snapshot (tải lại trang / khôi phục phiên). */
  function applySnapshot(snap) {
    const q = snap.seq || {};
    stopReplay();
    seq.phase = snap.phase;
    seq.topic = snap.chuDe || (snap.lastResult && snap.lastResult.chuDe) || null;
    D.state.phase = snap.phase;
    if (snap.phase === 'GAME_END') {
      if (snap.lastResult) onGameEnded(snap.lastResult, { quiet: true });
      return;
    }
    seq.active = true;
    seq.role = q.role || 'waiting';
    seq.index = q.index;
    seq.total = q.total;
    seq.drawerId = q.drawerId || null;
    seq.drawerName = q.drawerName || '';
    seq.nextDrawerId = q.nextDrawerId || null;
    seq.nextDrawerName = q.nextDrawerName || '';
    seq.order = q.order || [];
    seq.stripRatio = q.stripRatio || seq.stripRatio;
    D.hangDoiNet.length = 0;

    showPlayPage();
    renderTopic();
    const strokes = [...(q.strokes || []), ...(q.liveStroke ? [q.liveStroke] : [])];
    whenToolReady((t) => {
      t.loadStrokes(strokes);
      t.setSequentialStrip(seq.role === 'waiting' ? null : q.strip);
      t.setSequentialNextHint(nextHintRatio());
      if (q.liveStroke) t.activateRemoteStroke(q.liveStroke.id);
    });
    const left = Number.isFinite(snap.conLaiMs) ? snap.conLaiMs : Math.max(0, (snap.deadline || 0) - Date.now());
    startTimer(left, q.totalMs);
    renderOrder();
    renderRole();
    renderBanner();
    applyPermissions();
  }

  function reset() {
    stopReplay();
    seq.active = false;
    seq.phase = 'LOBBY';
    seq.role = 'none';
    seq.order = [];
    seq.result = null;
    seq.topic = null;
    seq.pendingResult = null;
    seq.stayCount = 0;
    if (el.seqTopic) el.seqTopic.hidden = true;
    // Trả bộ nhớ của ảnh kết quả / khung phát lại (hai canvas lớn) khi về phòng chờ hoặc rời phòng.
    if (el.seqArtwork) releaseCanvas(el.seqArtwork);
    if (el.seqReplayCanvas) releaseCanvas(el.seqReplayCanvas);
    stopTimer();
    if (el.seqBanner) { el.seqBanner.hidden = true; el.seqSecret.hidden = true; }
    if (el.seqOrder) el.seqOrder.innerHTML = '';
    if (el.seqContinueNote) el.seqContinueNote.textContent = '';
    resetDoneButton();
    const t = el.khungVeNoiTiep && tool();
    if (t) { t.clear(); t.setSequentialStrip(null); t.setSequentialNextHint(null); }
    applyPermissions();
  }

  // ==========================================================================
  // Ghép các phần thành MỘT bức tranh dài
  // ==========================================================================
  /**
   * Bố cục: phần i đặt ở top = i·step, với step = H·(1 − ratio). Dải tham chiếu (ratio·H trên cùng)
   * của phần i chính là đáy phần i−1 nên bị cắt đi; mỗi phần chỉ giữ vùng "của mình" bên dưới dải.
   */
  function artworkLayout(artwork, widthPx) {
    const n = Math.max(1, artwork.sections.length);
    const aspect = artwork.aspect || 4 / 3;
    const ratio = artwork.stripRatio;
    let W = widthPx;
    const totalFor = (w) => (w / aspect) * (1 + (n - 1) * (1 - ratio));
    if (W * totalFor(W) > MAX_EXPORT_PIXELS) W = Math.floor(Math.sqrt(MAX_EXPORT_PIXELS * (W / totalFor(W))));
    const H = W / aspect;
    return { W, H, ratio, step: H * (1 - ratio), totalH: Math.ceil(totalFor(W) - 1e-6), n }; // trừ sai số dấu phẩy động để không dư 1 hàng pixel
  }

  /** Vẽ một nét lên ctx — cùng thuật toán làm mượt như bảng vẽ (quadratic qua điểm giữa). */
  function drawStroke(ctx, stroke, W, H, top) {
    const pts = stroke.points;
    if (!Array.isArray(pts) || !pts.length) return;
    const P = pts.map(p => ({ x: p.x * W, y: top + p.y * H }));
    const lw = Math.max(0.75, (Number(stroke.size) || 0.006) * W);
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = lw;
    ctx.strokeStyle = stroke.color || '#1f2937';
    ctx.fillStyle = stroke.color || '#1f2937';
    if (P.length === 1) {
      ctx.beginPath();
      ctx.arc(P[0].x, P[0].y, lw / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(P[0].x, P[0].y);
      for (let i = 1; i < P.length - 1; i += 1) {
        ctx.quadraticCurveTo(P[i].x, P[i].y, (P[i].x + P[i + 1].x) / 2, (P[i].y + P[i + 1].y) / 2);
      }
      ctx.lineTo(P[P.length - 1].x, P[P.length - 1].y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function renderArtwork(canvas, artwork, widthPx = EXPORT_WIDTH) {
    const L = artworkLayout(artwork, widthPx);
    canvas.width = L.W;
    canvas.height = L.totalH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, L.W, L.totalH);
    artwork.sections.forEach((section, i) => {
      const top = i * L.step;
      ctx.save();
      ctx.beginPath();
      // Phần đầu: toàn bộ canvas. Các phần sau: chỉ vùng bên dưới dải tham chiếu.
      const clipTop = i === 0 ? top : top + L.ratio * L.H;
      ctx.rect(0, clipTop, L.W, top + L.H - clipTop);
      ctx.clip();
      for (const stroke of section.strokes || []) drawStroke(ctx, stroke, L.W, L.H, top);
      ctx.restore();
    });
    return L;
  }

  function renderResult(d) {
    const artwork = d && d.artwork ? d.artwork : { sections: [], stripRatio: seq.stripRatio, aspect: 4 / 3 };
    if (artwork.sections.length) renderArtwork(el.seqArtwork, artwork);
    else { el.seqArtwork.width = 600; el.seqArtwork.height = 200; el.seqArtwork.getContext('2d').clearRect(0, 0, 600, 200); }
    el.seqArtworkWrap.scrollTop = 0;
    const reasonNote = {
      completed: 'Mọi người đã vẽ xong. Đây là bức tranh ghép từ tất cả các phần!',
      not_enough_players: 'Không còn đủ người chơi nên trận kết thúc sớm — đây là phần đã hoàn thành.',
    }[d && d.lyDo] || '';
    el.seqResultNote.textContent = artwork.sections.length ? reasonNote : 'Chưa có phần vẽ nào được hoàn thành.';
    el.seqDownloadBtn.disabled = artwork.sections.length === 0;
    el.seqReplayAgainBtn.disabled = !buildReplayTimeline(artwork).hasStrokes;
    renderResultTopic();
    el.seqContributors.innerHTML = '';
    for (const c of (d && d.contributors) || []) {
      const li = document.createElement('li');
      li.textContent = c.name;
      el.seqContributors.appendChild(li);
    }
    el.seqContinueNote.textContent = stayNote();
    renderResultActionLabel();
  }

  function downloadPng() {
    const canvas = el.seqArtwork;
    const roomId = (D.state.room && D.state.room.idPhong) || 'phong';
    const filename = `ve-noi-tiep-${roomId}.png`;
    const save = (href, revoke) => {
      const a = document.createElement('a');
      a.href = href;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (revoke) setTimeout(() => URL.revokeObjectURL(href), 4000);
      D.toast('Đã tải ảnh xuống.', 'ok');
    };
    if (canvas.toBlob) {
      canvas.toBlob((blob) => {
        if (blob) save(URL.createObjectURL(blob), true);
        else save(canvas.toDataURL('image/png'), false);
      }, 'image/png');
    } else {
      save(canvas.toDataURL('image/png'), false);
    }
  }

  // ==========================================================================
  // Xem lại (REPLAY): time-lapse từng phần, máy quay trượt xuống theo thứ tự
  // ==========================================================================
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const easeInOut = (q) => q * q * (3 - 2 * q);

  /** Trả bộ nhớ của canvas về 0 ngay — Safari iOS giới hạn tổng bộ nhớ canvas và chỉ giải phóng khi GC. */
  function releaseCanvas(c) {
    if (c) { c.width = 0; c.height = 0; }
    return null;
  }

  function defaultBitmap(W, H) {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    return c;
  }

  /**
   * Dựng mốc thời gian phát lại (ms ở 1x). Mỗi phần có một đoạn thời gian riêng, co/giãn vào [SECTION_MIN, SECTION_MAX]
   * để phần nhiều nét vẫn "nhanh", phần ít nét vẫn đủ lâu để nhìn thấy; các nét chia thời gian theo số điểm.
   * Từ phần thứ hai trở đi có thêm một nhịp PAN để máy quay trượt xuống trước khi nét đầu tiên được vẽ.
   * Phần không có nét nào dài 0 ms (máy quay lướt qua). `items` là danh sách phẳng các nét theo thứ tự thời gian.
   */
  function buildReplayTimeline(artwork) {
    const sections = (artwork && artwork.sections) || [];
    const segments = [];
    const items = [];
    let cursor = 0;
    let seenFirst = false;
    sections.forEach((section, index) => {
      const strokes = ((section && section.strokes) || []).filter(st => st && Array.isArray(st.points) && st.points.length);
      const seg = {
        index, playerId: section && section.playerId, name: (section && section.name) || '',
        start: cursor, strokeStart: cursor, end: cursor, strokes: [],
      };
      if (strokes.length) {
        if (seenFirst) cursor += RP.PAN;
        seenFirst = true;
        seg.strokeStart = cursor;
        const natural = strokes.map(st => clamp(RP.STROKE_BASE + st.points.length * RP.PER_POINT, RP.STROKE_MIN, RP.STROKE_MAX));
        const sum = natural.reduce((a, b) => a + b, 0) + RP.STROKE_GAP * (strokes.length - 1);
        const target = clamp(sum, RP.SECTION_MIN, RP.SECTION_MAX);
        const k = target / sum;
        strokes.forEach((stroke, i) => {
          const item = { stroke, section: index, start: cursor, end: cursor + natural[i] * k };
          cursor = item.end + RP.STROKE_GAP * k;
          seg.strokes.push(item);
          items.push(item);
        });
        cursor -= RP.STROKE_GAP * k; // không có khoảng nghỉ sau nét cuối
      }
      seg.end = cursor;
      segments.push(seg);
    });
    const active = segments.filter(sg => sg.strokes.length > 0); // phần có nét: máy quay chỉ dừng ở các phần này
    const hasStrokes = active.length > 0;
    return { segments, active, items, total: hasStrokes ? cursor + RP.END_HOLD : 0, hasStrokes };
  }

  /** Bản sao của nét, chỉ giữ phần đã vẽ được `p` (0..1) dọc theo đường đi. Nét 1 điểm (chấm) hiện trọn khi p > 0. */
  function partialStroke(stroke, p) {
    const pts = stroke.points;
    if (pts.length < 2 || p >= 1) return stroke;
    const f = clamp(p, 0, 1) * (pts.length - 1);
    const i = Math.min(pts.length - 2, Math.floor(f));
    const q = f - i;
    const a = pts[i];
    const b = pts[i + 1];
    return { ...stroke, points: [...pts.slice(0, i + 1), { x: a.x + (b.x - a.x) * q, y: a.y + (b.y - a.y) * q }] };
  }

  /**
   * Bộ phát lại. Không biết gì về DOM / requestAnimationFrame: bên ngoài gọi `tick(dtMs)` mỗi khung hình.
   * Toàn bộ bức tranh dài được dựng dần trên MỘT bitmap lớn (`full`); canvas hiển thị chỉ là một "ô cửa" 4:3 — đúng khung
   * mà người vẽ phần đó đã thấy (dải đáy của người trước ở mép trên) — trượt xuống theo từng phần. Nét đã xong vẽ một lần
   * vào `full`; chỉ nét đang vẽ dở được vẽ lại mỗi khung. Mỗi nét bị cắt theo vùng của phần mình như renderArtwork nên khung
   * hình cuối khớp bức tranh ở màn hình kết quả.
   */
  function createReplayPlayer({ canvas, artwork, makeBitmap = defaultBitmap, width = REPLAY_WIDTH, hooks = {} }) {
    const L = artworkLayout(artwork, width);
    const winH = Math.round(L.H);
    canvas.width = L.W;
    canvas.height = winH;
    const ctx = canvas.getContext('2d');
    const tl = buildReplayTimeline(artwork);
    const items = tl.items;
    const full = makeBitmap(L.W, L.totalH);
    const fctx = full.getContext('2d');
    fctx.fillStyle = '#ffffff';
    fctx.fillRect(0, 0, L.W, L.totalH);

    let t = 0;
    let speed = 1;
    let paused = false;
    let finished = false;
    let next = 0;          // nét đầu tiên chưa được vẽ xong vào `full`
    let announced = -1;    // phần đã báo cho giao diện

    /** Vẽ một nét của phần `section` lên ctx, cắt theo vùng của phần đó; `offsetY` = toạ độ y toàn cục của mép trên ctx. */
    function paintItem(target, stroke, section, offsetY) {
      const top = section * L.step - offsetY;
      const clipTop = section === 0 ? top : top + L.ratio * L.H; // phần sau: bỏ dải tham chiếu (đã thuộc phần trước)
      target.save();
      target.beginPath();
      target.rect(0, clipTop, L.W, top + L.H - clipTop);
      target.clip();
      drawStroke(target, stroke, L.W, L.H, top);
      target.restore();
    }

    /** Phần mà máy quay đang hướng tới tại thời điểm t. */
    function activeSegment() {
      const act = tl.active;
      let k = 0;
      while (k + 1 < act.length && act[k + 1].start <= t) k += 1;
      return act[k] || null;
    }

    /** Vị trí máy quay (tính theo đơn vị "phần", có số lẻ khi đang trượt). */
    function cameraIndex() {
      const act = tl.active;
      if (!act.length) return 0;
      let k = 0;
      while (k + 1 < act.length && act[k + 1].start <= t) k += 1;
      if (k === 0) return act[0].index;
      const q = clamp((t - act[k].start) / RP.PAN, 0, 1);
      return act[k - 1].index + (act[k].index - act[k - 1].index) * easeInOut(q);
    }

    function settle() {
      while (next < items.length && items[next].end <= t) {
        paintItem(fctx, items[next].stroke, items[next].section, 0);
        next += 1;
      }
      const seg = activeSegment();
      if (seg && seg.index !== announced) {
        announced = seg.index;
        if (hooks.onSection) hooks.onSection(seg, seg.index);
      }
    }

    function drawPenTip(stroke, ptsDrawn, section, camY) {
      const tip = ptsDrawn[ptsDrawn.length - 1];
      if (!tip) return;
      const x = tip.x * L.W;
      const y = section * L.step + tip.y * L.H - camY;
      if (y < -20 || y > winH + 20) return;
      const r = Math.max(5, (Number(stroke.size) || 0.006) * L.W * 0.9);
      ctx.save();
      ctx.beginPath();
      ctx.arc(x, y, r + 3, 0, Math.PI * 2);
      ctx.lineWidth = 2;
      ctx.strokeStyle = stroke.tool === 'eraser' ? 'rgba(100,116,139,0.9)' : (stroke.color || '#1f2937');
      ctx.globalAlpha = 0.55;
      ctx.stroke();
      ctx.restore();
    }

    function render() {
      const camY = clamp(cameraIndex() * L.step, 0, Math.max(0, L.totalH - L.H));
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(full, 0, camY, L.W, L.H, 0, 0, L.W, winH);
      const item = items[next];
      if (item && t >= item.start) {
        const p = easeInOut(clamp((t - item.start) / Math.max(1, item.end - item.start), 0, 1));
        const part = partialStroke(item.stroke, p);
        paintItem(ctx, part, item.section, camY);
        drawPenTip(item.stroke, part.points, item.section, camY);
      }
    }

    const player = {
      timeline: tl,
      size: { W: L.W, H: winH },
      get t() { return t; },
      get total() { return tl.total; },
      get speed() { return speed; },
      get paused() { return paused; },
      get finished() { return finished; },
      get section() { const seg = activeSegment(); return seg ? seg.index : 0; },
      setSpeed(v) { speed = v; },
      pause() { paused = true; },
      resume() { paused = false; },
      togglePause() { paused = !paused; return paused; },
      render,
      /** Trả bộ nhớ của bitmap lớn (≈ 13MB với 10 người ở 720px). Gọi khi dừng phát lại; sau đó không dùng player nữa. */
      dispose() {
        releaseCanvas(full);
        finished = true;
      },
      /** Tiến `dtMs` ms thật (nhân với tốc độ). Trả true nếu có thay đổi cần vẽ lại. */
      tick(dtMs) {
        if (finished) return false;
        if (paused) return false;
        t = Math.min(tl.total, t + clamp(dtMs, 0, RP.MAX_DT) * speed);
        settle();
        render();
        if (t >= tl.total) {
          finished = true;
          if (hooks.onEnd) hooks.onEnd();
        }
        return true;
      },
      /** Nhảy thẳng tới khung cuối (vẽ đủ mọi phần) — dùng khi bỏ qua. */
      finishNow() {
        t = tl.total;
        settle();
        render();
        finished = true;
      },
    };
    settle();
    render();
    return player;
  }

  // ----- Giao diện điều khiển phát lại -----
  const replay = {
    player: null, raf: 0, last: 0,
    activeId: null,      // playerId của phần đang phát (để làm sáng thanh thứ tự)
    speed: 1,            // giữ tốc độ đã chọn giữa các lần phát
    review: false,       // xem lại từ màn hình kết quả (không còn chờ gì, xong thì quay về kết quả)
  };

  const fmtClock = (ms) => {
    const secs = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  };
  const prefersReducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function setReplayVisible(on) {
    el.seqReplay.hidden = !on;
    el.khungVeNoiTiep.style.display = on ? 'none' : '';
  }

  function stopReplay() {
    cancelAnimationFrame(replay.raf);
    replay.raf = 0;
    if (replay.player) replay.player.dispose();
    replay.player = null;
    replay.activeId = null;
    replay.review = false;
    if (el.seqReplaySkip) el.seqReplaySkip.textContent = '⏭ Bỏ qua';
    if (el.seqReplay) setReplayVisible(false);
  }

  function renderReplayControls() {
    const pl = replay.player;
    if (!pl) return;
    el.seqReplayPlay.textContent = pl.paused ? '▶️' : '⏸';
    el.seqReplayPlay.setAttribute('aria-label', pl.paused ? 'Tiếp tục' : 'Tạm dừng');
    el.seqReplayPaused.classList.toggle('show', pl.paused && !pl.finished);
    for (const b of el.seqReplaySpeed.querySelectorAll('button')) {
      const on = Number(b.dataset.speed) === pl.speed;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  /** Cập nhật thanh tiến độ / đồng hồ — gọi mỗi khung hình khi đang phát. */
  function renderReplayFrame() {
    const pl = replay.player;
    if (!pl || !pl.total) return;
    el.seqReplayFill.style.transform = `scaleX(${pl.t / pl.total})`;
    el.seqReplayProgress.setAttribute('aria-valuenow', String(Math.round((pl.t / pl.total) * 100)));
    el.seqTimer.textContent = fmtClock((pl.total - pl.t) / pl.speed);
    el.seqTimer.classList.remove('danger');
  }

  function onReplaySection(seg) {
    replay.activeId = seg.playerId;
    renderOrder(); // chỉ làm sáng phần đang phát ở thanh thứ tự (ngoài khung hình)
  }

  function replayLoop(now) {
    const pl = replay.player;
    if (!pl) return;
    const dt = replay.last ? now - replay.last : 16;
    replay.last = now;
    if (pl.tick(dt)) renderReplayFrame();
    if (pl.finished) return;
    // Tạm dừng: dừng hẳn vòng requestAnimationFrame (đỡ pin điện thoại); toggleReplayPause khởi động lại khi tiếp tục.
    if (pl.paused) { replay.raf = 0; return; }
    replay.raf = requestAnimationFrame(replayLoop);
  }

  function setReplaySpeed(v) {
    if (!SPEEDS.includes(v)) return;
    replay.speed = v;
    if (replay.player) replay.player.setSpeed(v);
    renderReplayControls();
    if (replay.player) renderReplayFrame();
  }

  function toggleReplayPause(force) {
    const pl = replay.player;
    if (!pl || pl.finished) return;
    const want = typeof force === 'boolean' ? force : !pl.paused;
    if (want) pl.pause();
    else {
      pl.resume();
      replay.last = 0;
      if (!replay.raf) replay.raf = requestAnimationFrame(replayLoop);
    }
    renderReplayControls();
  }

  /** Bắt đầu phát lại trên canvas riêng (thay cho bảng vẽ iframe). */
  function startReplay({ review = false } = {}) {
    stopReplay();
    replay.review = review;
    const d = seq.pendingResult || seq.result;
    const artwork = d && d.artwork;
    if (!artwork || !buildReplayTimeline(artwork).hasStrokes) {
      // Không có nét nào để phát → sang kết quả ngay.
      if (review) endReview(); else finishReplayLocal('empty');
      return;
    }
    el.seqSecret.hidden = true;
    el.seqBanner.hidden = true;
    el.seqDoneBtn.hidden = true;
    setReplayVisible(true);
    el.seqReplayTicks.innerHTML = '';
    const player = createReplayPlayer({
      canvas: el.seqReplayCanvas,
      artwork,
      hooks: {
        onSection: onReplaySection,
        onEnd: () => { renderReplayFrame(); finishReplayLocal('ended'); },
      },
    });
    replay.player = player;
    renderOrder(); // hook onSection của khung hình đầu chạy trước khi `replay.player` được gán → làm sáng lại phần đầu tiên
    // Vạch chia giữa các phần trên thanh tiến độ.
    for (const seg of player.timeline.active) {
      if (seg === player.timeline.active[0]) continue;
      const tick = document.createElement('i');
      tick.style.left = `${(seg.start / player.total) * 100}%`;
      el.seqReplayTicks.appendChild(tick);
    }
    player.setSpeed(prefersReducedMotion() ? 4 : replay.speed);
    replay.speed = player.speed;
    replay.last = 0;
    renderReplayControls();
    renderReplayFrame();
    replay.raf = requestAnimationFrame(replayLoop);
    if (review && el.seqReplaySkip) el.seqReplaySkip.textContent = '↩️ Quay lại kết quả';
  }

  /** Xem xong hoặc bỏ qua: hiện màn kết quả NGAY (không phải chờ người khác — phát lại hoàn toàn ở client). */
  function finishReplayLocal(reason) {
    if (replay.review) { endReview(); return; }
    if (seq.phase !== 'REPLAY' || !seq.pendingResult) return;
    const d = seq.pendingResult;
    const pl = replay.player;
    if (pl && !pl.finished) pl.finishNow();
    stopReplay();
    showResult(d, { sound: reason === 'ended' });
  }

  // ----- Xem lại time-lapse từ màn hình kết quả -----
  /** Phát lại lần nữa trên màn hình chơi (chỉ phía người xem; không gửi gì lên server). */
  function startReview() {
    const d = seq.result;
    if (replay.player || !d || !d.artwork || !buildReplayTimeline(d.artwork).hasStrokes) return;
    D.showPage(D.pages.manHinhNoiTiep);
    renderTopic();
    startReplay({ review: true });
    // Màn chơi đang mang trạng thái của ván cũ → đặt chữ cho đúng chế độ xem lại.
    renderRole();
    renderOrder();
    el.seqHelp.textContent = 'Cả bức tranh được vẽ lại nhanh theo thứ tự. Bấm “Quay lại kết quả” bất cứ lúc nào.';
  }

  function endReview() {
    stopReplay();
    if (el.seqTimer) el.seqTimer.textContent = '--:--';
    renderOrder();
    D.showPage(D.pages.manHinhKetQuaNoiTiep);
  }

  // ==========================================================================
  // Khởi tạo
  // ==========================================================================
  function init() {
    if (wired) return;
    D = window.DCTS;
    if (!D) return;
    wired = true;
    for (const id of ids) el[id] = document.getElementById(id);

    el.khungVeNoiTiep.addEventListener('load', wireFrame);
    wireFrame();
    setInterval(renderTimer, 200);

    const { socket } = D;
    socket.on('seq:turn_started', onTurnStarted);
    socket.on('seq:turn_ended', onTurnEnded);
    socket.on('seq:game_ended', (d) => onGameEnded(d));
    // Đồng bộ đồng hồ với server (chống lệch).
    socket.on('dong_ho', (d) => {
      if (seq.active && d && Number.isFinite(d.conLaiMs) && seq.timer.running) startTimer(d.conLaiMs);
    });
    // Tên / kết nối của người chơi đổi → vẽ lại thứ tự.
    socket.on('cap_nhat_danh_sach_nguoi_choi', () => {
      if (seq.active) renderOrder();
      if (seq.phase === 'GAME_END') renderResultActionLabel();
    });
    socket.on('ve_phong_cho', () => reset());
    socket.on('nguoi_choi_o_lai', (d) => {
      if (D.state.gameMode !== D.GAME_MODES.SEQUENTIAL) return;
      seq.stayCount = d.soNguoi || 0;
      el.seqContinueNote.textContent = stayNote(seq.stayCount);
    });

    // Điều khiển phát lại: tạm dừng / tiếp tục, tốc độ 1x-2x-4x, bỏ qua.
    el.seqReplayPlay.addEventListener('click', () => { D.sfx('click'); toggleReplayPause(); });
    el.seqReplayPaused.addEventListener('click', () => toggleReplayPause(false));
    el.seqReplaySpeed.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('button[data-speed]');
      if (b) { D.sfx('click'); setReplaySpeed(Number(b.dataset.speed)); }
    });
    el.seqReplaySkip.addEventListener('click', () => { D.sfx('click'); finishReplayLocal('skipped'); });
    el.seqReplayAgainBtn.addEventListener('click', () => { D.sfx('click'); startReview(); });
    document.addEventListener('keydown', (e) => {
      if (!replay.player || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
      if (e.key === ' ' || e.code === 'Space') {
        if (tag === 'BUTTON') return; // nút đang focus tự xử lý phím cách
        e.preventDefault();
        toggleReplayPause();
      } else if (['1', '2', '4'].includes(e.key)) {
        setReplaySpeed(Number(e.key));
      }
    });
    // Tab bị ẩn: tạm dừng để không mất đoạn phát lại.
    document.addEventListener('visibilitychange', () => { if (document.hidden) toggleReplayPause(true); });

    // Nút "Xong": bấm 2 lần trong 3 giây để khoá phần của mình (tránh bấm nhầm).
    el.seqDoneBtn.addEventListener('click', () => {
      if (!canDraw()) return;
      const now = performance.now();
      if (now > doneConfirmUntil) {
        doneConfirmUntil = now + CONFIRM_MS;
        el.seqDoneBtn.textContent = '⚠️ Bấm lần nữa để khoá';
        clearTimeout(doneConfirmTimer);
        doneConfirmTimer = setTimeout(resetDoneButton, CONFIRM_MS);
        return;
      }
      D.sfx('click');
      el.seqDoneBtn.disabled = true;
      socket.emit('seq:finish', (r) => {
        resetDoneButton();
        if (r && !r.ok) D.toast(r.thongBao || 'Không thể khoá phần vẽ.', 'warn');
      });
    });

    // Chat trong trận.
    el.btnGuiChatNoiTiep.addEventListener('click', () => D.sendChat(el.inputChatNoiTiep));
    el.inputChatNoiTiep.addEventListener('keydown', (e) => { if (e.key === 'Enter') D.sendChat(el.inputChatNoiTiep); });

    // Kết quả.
    el.seqDownloadBtn.addEventListener('click', () => { D.sfx('click'); downloadPng(); });
    el.seqContinueBtn.addEventListener('click', () => {
      D.sfx('click');
      socket.emit('yeu_cau_choi_tiep', (r) => {
        if (!r || !r.ok) return D.toast(r ? r.thongBao : 'Không thể tiếp tục.', 'warn');
        if (r.waiting) el.seqContinueNote.textContent = stayNote();
      });
    });
    el.seqLeaveBtn.addEventListener('click', () => {
      D.sfx('click');
      socket.emit('roi_phong', () => D.goHome());
    });
  }

  const api = {
    init, reset, applySnapshot,
    // Xuất để test / debug.
    renderArtwork, artworkLayout, getState: () => seq,
    buildReplayTimeline, createReplayPlayer, partialStroke,
  };
  if (typeof window !== 'undefined') {
    window.SeqMode = api;
    if (window.DCTS) init();
  }
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
