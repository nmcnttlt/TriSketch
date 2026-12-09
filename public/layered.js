'use strict';

// ============================================================================
// layered.js — Client của chế độ 3: VẼ CHỒNG LỚP
//
// Module độc lập (giống sequential.js), dùng chung hạ tầng với client.js qua `window.DCTS`
// (socket, state, showPage, toast, sendChat...). Quản lý:
//   • các vai trò trong một lượt: người vẽ (thấy MỌI lớp trước + vẽ chồng lên), người chờ tới
//     lượt, người đã vẽ xong, tất cả đều xem được nét của người vẽ trực tiếp;
//   • lượt nối thẳng lượt (không có pha nghỉ) và phát lại time-lapse từng lớp (REPLAY: tốc độ 1x/2x/4x, tạm dừng, bỏ qua);
//   • bảng vẽ iframe riêng, với các lớp đã hoàn thành làm NỀN (drawingTool.setLayeredBase);
//   • khôi phục phiên giữa chừng;
//   • màn hình kết quả: xếp chồng toàn bộ lớp thành một bức tranh + tải PNG.
//
// Server là nguồn sự thật: ai được vẽ, lớp nào đã xong đều do server quyết định. Nét của người
// vẽ đi qua socket `draw:*` (cùng giao thức với chế độ 1) và được client.js áp lên iframe này.
// ============================================================================

(function () {
  const MAX_EXPORT_PIXELS = 16_000_000;   // an toàn cho canvas trên điện thoại
  const EXPORT_WIDTH = 1200;              // chiều rộng ảnh tải về (px)
  const ASPECT = 4 / 3;                   // khớp .canvas-frame của bảng vẽ
  const CONFIRM_MS = 3000;                // nút "Xong" cần bấm 2 lần trong khoảng này

  // ----- Mô hình thời gian của phần phát lại (ms ở tốc độ 1x) -----
  const REPLAY_WIDTH = 960;               // độ rộng canvas phát lại (px) — nhỏ hơn ảnh xuất để mượt hơn
  const RP = Object.freeze({
    STROKE_BASE: 60,      // thời gian tối thiểu của một nét…
    PER_POINT: 5,         // …cộng thêm theo số điểm
    STROKE_MIN: 70,
    STROKE_MAX: 800,
    STROKE_GAP: 35,       // nghỉ giữa hai nét
    LAYER_MIN: 1200,      // một lớp được co/giãn về khoảng này để luôn \"nhanh mà vẫn nhìn rõ\"
    LAYER_MAX: 5500,
    END_HOLD: 1500,       // giữ khung hình cuối trước khi sang kết quả
    MAX_DT: 100,          // chặn bước thời gian khi tab bị treo
  });
  const SPEEDS = [1, 2, 4];

  let D = null;                            // window.DCTS
  let wired = false;

  // Trạng thái riêng của chế độ 3 (mọi giá trị đều đến từ server).
  const ly = {
    active: false,
    phase: 'LOBBY',        // DRAWING | REPLAY | RESULT | LOBBY
    role: 'none',          // drawer | viewer | none
    index: -1,
    total: 0,
    drawerId: null,
    drawerName: '',
    order: [],             // [{ id, name, status }]
    layers: [],            // các lớp đã hoàn thành (theo thứ tự từ dưới lên)
    timer: { anchor: 0, remaining: 0, total: 0, running: false },
    result: null,
    replayDoneLocal: false, // đã xem xong / bỏ qua phần phát lại (đang chờ server chốt sang kết quả)
    offline: false,        // socket đang đứt: không gửi nét vào hư không, chờ khôi phục phiên rồi dựng lại từ server
    serverResult: false,   // đã nhận RESULT thật từ server (khác với màn kết quả tạm sau khi xem xong)
    artworkKey: '',        // chữ ký các lớp đã vẽ lên canvas kết quả → không vẽ lại cùng một bức tranh hai lần
    lastSnapSig: '', lastSnapAt: 0, // chống áp dụng cùng một snapshot hai lần (ack + sự kiện khôi phục phiên)
    autoNote: '',
    stayCount: 0,          // số người đã xác nhận "ở lại phòng" ở màn kết quả (tính cả host)
    topic: null,           // chủ đề từ vựng của ván: { tu, nhom, goiY[] } — chỉ người vẽ đầu tiên thấy khi chơi
  };

  // ----- DOM (tra cứu lúc init, khi DOM đã sẵn sàng) -----
  const el = {};
  const ids = [
    'khungVeLop', 'lyRole', 'lyTurnLabel', 'lyDoneBtn', 'lyTimerLabel', 'lyTimer', 'lyOrder', 'lyBanner',
    'lyHelp', 'lyLayerList', 'lyLayerEmpty', 'inputChatLop', 'btnGuiChatLop',
    'lyReplay', 'lyReplayCanvas', 'lyReplayPaused', 'lyReplayPlay', 'lyReplayProgress', 'lyReplayFill',
    'lyReplayTicks', 'lyReplaySpeed', 'lyReplaySkip',
    'lyTopic', 'lyTopicWord', 'lyTopicCat', 'lyTopicHints', 'lyResultTopic',
    'lyArtwork', 'lyDownloadBtn', 'lyReplayAgainBtn', 'lyContributors', 'lyResultNote', 'lyLeaveBtn', 'lyContinueBtn', 'lyContinueNote',
  ];

  /**
   * Gộp các điểm của một nét thành gói ~25 lần/giây thay vì mỗi sự kiện chạm (màn hình 120Hz + getCoalescedEvents
   * có thể sinh hàng trăm gói/giây → nghẽn mạng di động, và server cũng giới hạn tốc độ). Mọi thao tác khác
   * (mở / kết thúc nét, undo, redo, xoá) gọi flush() trước để thứ tự sự kiện không đổi.
   */
  function createPointBatcher({ send, delay = 40, maxBatch = 400, setTimer = setTimeout, clearTimer = clearTimeout }) {
    let id = null;
    let buf = [];
    let timer = null;
    const stopTimer = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
    function flush() {
      stopTimer();
      if (!buf.length) return;
      const out = { id, points: buf };
      buf = [];
      send(out);
    }
    return {
      add(detail) {
        if (!detail || !Array.isArray(detail.points) || !detail.points.length) return;
        if (id !== null && detail.id !== id) flush();
        id = detail.id;
        for (const pt of detail.points) buf.push(pt);
        if (buf.length >= maxBatch) flush();
        else if (timer === null) timer = setTimer(flush, delay);
      },
      flush,
      cancel() { stopTimer(); buf = []; },
      get pending() { return buf.length; },
    };
  }
  let pointBatcher = null;

  /** Trả bộ nhớ của canvas về 0 ngay — Safari iOS giới hạn tổng bộ nhớ canvas và chỉ giải phóng khi GC. */
  function releaseCanvas(c) {
    if (c) { c.width = 0; c.height = 0; }
    return null;
  }

  const pendingTool = []; // việc cần làm khi iframe bảng vẽ tải xong

  const tool = () => (el.khungVeLop && el.khungVeLop.contentWindow && el.khungVeLop.contentWindow.drawingTool) || null;
  function whenToolReady(fn) {
    const t = tool();
    if (t) fn(t); else pendingTool.push(fn);
  }

  // ==========================================================================
  // Bảng vẽ (iframe): nối sự kiện vẽ lên socket + áp quyền vẽ
  // ==========================================================================
  /** Chỉ người đang tới lượt, trong pha DRAWING, mới được gửi nét vẽ lên server. */
  const canDraw = () => ly.active && !ly.offline && ly.role === 'drawer' && ly.phase === 'DRAWING';

  function wireFrame() {
    const w = el.khungVeLop.contentWindow;
    if (!w || !w.drawingTool) return;
    if (!w.__daNoiLop) {
      w.__daNoiLop = true;
      // Giao diện iframe gọn như các chế độ khác: ẩn topbar, người không vẽ không thấy bộ công cụ.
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

      w.document.body.classList.add('ly'); // giao diện cảm ứng gọn (xem public/drawing/style.css)

      pointBatcher = createPointBatcher({ send: (d) => { if (canDraw()) D.socket.emit('draw:stroke-points', d); } });
      const send = (event, detail) => { pointBatcher.flush(); if (canDraw()) D.socket.emit(event, detail); };
      w.addEventListener('drawing:stroke-start', (e) => send('draw:stroke-start', e.detail));
      w.addEventListener('drawing:stroke-points', (e) => { if (canDraw()) pointBatcher.add(e.detail); });
      w.addEventListener('drawing:stroke-end', (e) => send('draw:stroke-end', e.detail));
      w.addEventListener('drawing:undo', (e) => send('draw:undo', e.detail));
      w.addEventListener('drawing:redo', (e) => send('draw:redo', e.detail));
      w.addEventListener('drawing:clear', () => send('draw:clear'));

      // Trên điện thoại iframe ôm sát nội dung (canvas + bộ công cụ): không còn "khung nhỏ cuộn bên trong trang".
      const shell = w.document.querySelector('.app-shell');
      if (shell && typeof w.ResizeObserver === 'function') new w.ResizeObserver(fitFrameHeight).observe(shell);
      w.addEventListener('resize', fitFrameHeight);
    }
    fitFrameHeight();
    // Thứ tự quan trọng: dựng lại nền / nháp từ snapshot TRƯỚC, rồi mới áp các nét trực tiếp đến sớm
    // (hàng đợi chỉ chứa nét đến SAU lúc dựng snapshot — snapshot / lượt mới đã xoá hàng đợi cũ).
    for (const fn of pendingTool.splice(0)) fn(w.drawingTool);
    if (D.state.gameMode === D.GAME_MODES.LAYERED) D.flushHangDoiNet(w);
    applyPermissions();
  }

  const NARROW_FRAME = 640; // khớp breakpoint bố cục một cột của bảng vẽ (tính theo bề rộng iframe)
  function fitFrameHeight() {
    const f = el.khungVeLop;
    const doc = f && f.contentDocument;
    const shell = doc && doc.querySelector('.app-shell');
    if (!shell) return;
    if (f.clientWidth > NARROW_FRAME) { f.style.height = ''; return; }
    const h = Math.ceil(shell.getBoundingClientRect().height);
    if (h > 50) f.style.height = `${h}px`;
  }

  function applyPermissions() {
    const frame = el.khungVeLop;
    frame.style.pointerEvents = canDraw() ? 'auto' : 'none';
    const doc = frame.contentDocument;
    if (doc && doc.body) doc.body.classList.toggle('khach', ly.role !== 'drawer');
  }

  // ==========================================================================
  // Đồng hồ
  // ==========================================================================
  function startTimer(ms, totalMs = 0) {
    ly.timer = { anchor: performance.now(), remaining: Math.max(0, Number(ms) || 0), total: totalMs || ly.timer.total, running: true };
    renderTimer();
  }
  function stopTimer() {
    ly.timer.running = false;
    if (el.lyTimer) {
      el.lyTimer.textContent = '--:--';
      el.lyTimer.classList.remove('danger');
    }
  }
  function timerLeft() {
    return ly.timer.running ? Math.max(0, ly.timer.remaining - (performance.now() - ly.timer.anchor)) : 0;
  }
  function renderTimer() {
    if (!ly.timer.running) return;
    const secs = Math.ceil(timerLeft() / 1000);
    el.lyTimer.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    el.lyTimer.classList.toggle('danger', ly.phase === 'DRAWING' && secs <= 10);
  }

  // ==========================================================================
  // Giao diện màn hình chơi
  // ==========================================================================
  const myId = () => D.state.myId;
  const myEntry = () => ly.order.find(o => o.id === myId()) || null;
  const myOrderNo = () => ly.order.findIndex(o => o.id === myId()) + 1;
  /** pending (chưa tới lượt) | drawing | done (đã vẽ xong) | skipped | null (chưa biết). */
  const myStatus = () => { const e = myEntry(); return e ? e.status : null; };

  function renderOrder() {
    el.lyOrder.innerHTML = '';
    const ICON = { done: '✅', drawing: '✏️', pending: '⏳', skipped: '⏭️' };
    ly.order.forEach((o, i) => {
      const player = D.state.players.find(p => p.id === o.id);
      const chip = document.createElement('span');
      chip.className = `seq-chip ${o.status}`;
      if (o.id === myId()) chip.classList.add('me');
      if (player && (player.ngatKetNoi || player.daRoi)) chip.classList.add('offline');
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = `${i + 1}.`;
      const name = document.createElement('span');
      name.textContent = `${ICON[o.status] || ''} ${player ? player.ten : o.name}${o.id === myId() ? ' (bạn)' : ''}`;
      chip.append(no, name);
      el.lyOrder.appendChild(chip);
    });
  }

  /**
   * Danh sách các lớp (mới nhất ở trên, như một chồng lớp). Dựng từ `order` — thứ tự nộp lớp trùng
   * thứ tự lượt, và `order` được cập nhật ngay ở sự kiện chuyển lượt (lớp vừa nộp hiện ngay,
   * không phải chờ gói đầu lượt sau mang danh sách lớp chính thức).
   */
  function renderLayerList() {
    el.lyLayerList.innerHTML = '';
    const rows = [];
    if ((ly.phase === 'REPLAY' || replay.review) && ly.layers.length) {
      // Phát lại: mỗi lớp là một dòng; lớp đang phát sáng lên, lớp chưa tới mờ đi.
      ly.layers.forEach((l, i) => rows.push({
        no: i + 1, name: l.playerName, id: l.playerId,
        live: i === replay.layer, pending: replay.layer >= 0 && i > replay.layer,
      }));
    } else {
      for (const o of ly.order) {
        if (o.status === 'done') rows.push({ no: rows.length + 1, name: o.name, id: o.id, live: false });
        else if (o.status === 'drawing' && ly.phase === 'DRAWING') rows.push({ no: rows.length + 1, name: o.name, id: o.id, live: true });
      }
    }
    for (const r of rows.reverse()) {
      const li = document.createElement('li');
      if (r.live) li.classList.add('live');
      if (r.pending) li.classList.add('pending');
      if (r.id === myId()) li.classList.add('me');
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = `Lớp ${r.no}`;
      const nm = document.createElement('span');
      nm.className = 'nm';
      const player = D.state.players.find(p => p.id === r.id);
      nm.textContent = `${r.live ? ((ly.phase === 'REPLAY' || replay.review) ? '▶️ ' : '✏️ ') : ''}${player ? player.ten : r.name || 'Ai đó'}${r.id === myId() ? ' (bạn)' : ''}`;
      li.append(no, nm);
      el.lyLayerList.appendChild(li);
    }
  }

  function renderRole() {
    let role = '';
    let help = '';
    const status = myStatus();
    const drawerLabel = ly.drawerName || 'Ai đó';

    if (ly.phase === 'REPLAY') {
      role = '▶️ Xem lại time-lapse các lớp';
      help = 'Xem lại các lớp theo thứ tự.';
    } else if (ly.role === 'drawer') {
      role = '✏️ Đến lượt BẠN vẽ!';
      help = ly.index === 0
        ? 'Bạn vẽ lớp đầu tiên trên canvas trắng. Bấm “Xong” khi hoàn thành.'
        : `Vẽ chồng lên ${ly.layers.length} lớp trước. Tẩy chỉ xoá nét của bạn. Bấm “Xong” khi hoàn thành.`;
    } else if (status === 'done' || status === 'skipped') {
      role = `🙈 ${drawerLabel} đang vẽ (được giữ kín)`;
      help = 'Lớp của bạn đã lưu. Chờ mọi người vẽ xong.';
    } else if (status === 'pending') {
      role = `⏳ Chưa tới lượt bạn — ${drawerLabel} đang vẽ`;
      help = 'Đến lượt bạn, bạn sẽ thấy các lớp trước và vẽ chồng lên.';
    } else {
      role = ly.phase === 'DRAWING' ? `🙈 ${drawerLabel} đang vẽ (được giữ kín)` : 'Đang chờ...';
    }

    el.lyRole.textContent = role;
    // Khi xem lại, lớp đang phát thay đổi liên tục (hiện ở danh sách bên cạnh) nên không hiện số lớp cố định ở đây.
    el.lyTurnLabel.textContent = ly.phase !== 'REPLAY' && ly.total && ly.index >= 0 ? `Lớp ${ly.index + 1}/${ly.total}` : '';
    el.lyHelp.textContent = help || 'Mỗi người vẽ chồng một lớp lên tranh.';
    el.lyTimerLabel.textContent = ly.phase === 'REPLAY' ? 'CÒN LẠI'
      : ly.role === 'drawer' ? 'THỜI GIAN CỦA BẠN' : 'THỜI GIAN LỚP NÀY';
    // Nút "Xong": chỉ người đang vẽ.
    el.lyDoneBtn.hidden = !canDraw();
    if (!canDraw()) resetDoneButton();
    renderLayerList();
  }

  function renderBanner() {
    const drawerPlayer = ly.phase === 'DRAWING' && ly.drawerId ? D.state.players.find(p => p.id === ly.drawerId) : null;
    if (ly.offline && ly.active) {
      el.lyBanner.textContent = '📡 Bạn đang mất kết nối — đang thử kết nối lại...';
      el.lyBanner.hidden = false;
      return;
    }
    if (ly.phase === 'DRAWING' && ly.role !== 'drawer' && drawerPlayer && drawerPlayer.ngatKetNoi) {
      // Người vẽ rớt mạng: server giữ chỗ 30 giây rồi nộp phần đã vẽ và chuyển lượt → báo để người xem không tưởng bị treo.
      el.lyBanner.textContent = `📡 ${drawerPlayer.ten} mất kết nối — đang chờ kết nối lại (tối đa 30 giây)...`;
      el.lyBanner.hidden = false;
      return;
    }
    el.lyBanner.hidden = true;
  }

  let doneConfirmUntil = 0;
  let doneConfirmTimer = 0;
  function resetDoneButton() {
    doneConfirmUntil = 0;
    clearTimeout(doneConfirmTimer);
    if (!el.lyDoneBtn) return;
    el.lyDoneBtn.textContent = '✅ Xong';
    el.lyDoneBtn.disabled = false;
  }

  /**
   * Khung CHỦ ĐỀ (từ vựng vẽ) — server chỉ gửi cho người vẽ đầu tiên trong lúc chơi.
   * Màn kết quả mới công bố chủ đề cho cả phòng (xem renderResultTopic).
   * Gợi ý xếp theo thứ tự nên vẽ: nền trước, chi tiết sau.
   * Chỉ dùng textContent: dữ liệu đến từ server nhưng không bao giờ được chèn như HTML.
   */
  function renderTopic() {
    const t = ly.topic;
    if (!el.lyTopic) return;
    el.lyTopic.hidden = !t;
    if (!t) return;
    el.lyTopicWord.textContent = t.tu;
    el.lyTopicCat.textContent = t.nhom || '';
    el.lyTopicCat.hidden = !t.nhom;
    const hints = Array.isArray(t.goiY) ? t.goiY : [];
    el.lyTopicHints.textContent = hints.length ? `Từ vựng gợi ý (từ nền tới chi tiết): ${hints.join(' · ')}` : '';
  }

  function renderResultTopic() {
    if (!el.lyResultTopic) return;
    const t = ly.topic;
    el.lyResultTopic.hidden = !t;
    el.lyResultTopic.textContent = '';
    if (!t) return;
    const b = document.createElement('b');
    b.textContent = t.tu;
    el.lyResultTopic.append('🎲 Chủ đề: ', b, t.nhom ? ` · ${t.nhom}` : '');
  }

  function showPlayPage() {
    D.showPage(D.pages.manHinhLop);
    renderTopic();
  }

  // ==========================================================================
  // Xem lại (REPLAY): time-lapse từng lớp, lớp sau chồng lên lớp trước
  // ==========================================================================
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const easeOut = (q) => 1 - (1 - q) * (1 - q);
  const easeInOut = (q) => q * q * (3 - 2 * q);

  /**
   * Dựng mốc thời gian phát lại (ms ở 1x). Phát LIỀN MẠCH: không thẻ tên, không nghỉ giữa các lớp —
   * lớp sau bắt đầu vẽ ngay khi lớp trước vẽ xong (lớp không có nét nào có độ dài 0 nên bị lướt qua tức thì).
   * Thời gian vẽ của lớp được co/giãn vào [LAYER_MIN, LAYER_MAX] nên lớp nhiều nét vẫn \"nhanh\",
   * lớp ít nét vẫn đủ lâu để nhìn thấy. Các nét chia thời gian theo số điểm của chúng.
   */
  function buildReplayTimeline(layers) {
    const segments = [];
    let cursor = 0;
    (layers || []).forEach((layer, index) => {
      const strokes = ((layer && layer.strokes) || []).filter(st => st && Array.isArray(st.points) && st.points.length);
      const seg = {
        index, playerId: layer && layer.playerId, name: (layer && layer.playerName) || '',
        start: cursor, end: 0, strokes: [],
      };
      if (strokes.length) {
        const natural = strokes.map(st => clamp(RP.STROKE_BASE + st.points.length * RP.PER_POINT, RP.STROKE_MIN, RP.STROKE_MAX));
        const sum = natural.reduce((a, b) => a + b, 0) + RP.STROKE_GAP * (strokes.length - 1);
        const target = clamp(sum, RP.LAYER_MIN, RP.LAYER_MAX);
        const k = target / sum;
        strokes.forEach((stroke, i) => {
          const start = cursor;
          cursor += natural[i] * k;
          seg.strokes.push({ stroke, start, end: cursor });
          cursor += RP.STROKE_GAP * k;
        });
        cursor -= RP.STROKE_GAP * k; // không có khoảng nghỉ sau nét cuối
      }
      seg.end = cursor;
      segments.push(seg);
    });
    const hasStrokes = segments.some(sg => sg.strokes.length > 0);
    return { segments, total: hasStrokes ? cursor + RP.END_HOLD : 0, hasStrokes };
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
   * Vẽ tăng dần: nét đã xong vẽ một lần vào bitmap của lớp; chỉ nét đang vẽ dở được vẽ lại mỗi khung.
   * Khi hết lớp, bitmap của lớp được ghép vào `base` (nền trắng + các lớp dưới) — đúng thuật toán của
   * renderArtwork nên khung hình cuối giống hệt bức tranh ở màn hình kết quả. Tẩy chỉ cắt trong bitmap của lớp.
   */
  function createReplayPlayer({ canvas, layers, makeBitmap = defaultBitmap, width = REPLAY_WIDTH, hooks = {} }) {
    const { W, H } = artworkSize(width);
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    const tl = buildReplayTimeline(layers);
    const segs = tl.segments;
    const base = makeBitmap(W, H);
    const cur = makeBitmap(W, H);
    const scratch = makeBitmap(W, H);
    const baseCtx = base.getContext('2d');
    const curCtx = cur.getContext('2d');
    const scratchCtx = scratch.getContext('2d');
    baseCtx.fillStyle = '#ffffff';
    baseCtx.fillRect(0, 0, W, H);

    let t = 0;
    let speed = 1;
    let paused = false;
    let finished = false;
    let active = 0;       // chỉ số lớp đang phát
    let committed = 0;    // số nét của lớp đang phát đã vẽ xong vào `cur`
    let announced = -1;   // lớp đã báo cho giao diện

    function flatten() {
      const seg = segs[active];
      paintLayer(curCtx, seg.strokes.slice(committed).map(x => x.stroke), W, H);
      baseCtx.drawImage(cur, 0, 0);
      curCtx.clearRect(0, 0, W, H);
      committed = 0;
    }

    function settle() {
      while (active < segs.length && t >= segs[active].end) { flatten(); active += 1; }
      if (active < segs.length) {
        const seg = segs[active];
        const done = [];
        while (committed < seg.strokes.length && seg.strokes[committed].end <= t) { done.push(seg.strokes[committed].stroke); committed += 1; }
        if (done.length) paintLayer(curCtx, done, W, H);
      }
      const shown = Math.min(active, segs.length - 1);
      if (shown !== announced && segs.length) {
        announced = shown;
        if (hooks.onLayer) hooks.onLayer(segs[shown], shown);
      }
    }

    /** Nét đang vẽ dở ở thời điểm t (hoặc null) + tiến độ 0..1. */
    function inFlight() {
      if (active >= segs.length) return null;
      const item = segs[active].strokes[committed];
      if (!item || t < item.start) return null;
      return { stroke: item.stroke, p: easeInOut(clamp((t - item.start) / Math.max(1, item.end - item.start), 0, 1)) };
    }

    function drawPenTip(stroke, ptsDrawn) {
      const tip = ptsDrawn[ptsDrawn.length - 1];
      if (!tip) return;
      const x = tip.x * W;
      const y = tip.y * H;
      const r = Math.max(5, (Number(stroke.size) || 0.006) * W * 0.9);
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
      ctx.globalCompositeOperation = 'source-over';
      ctx.drawImage(base, 0, 0);
      if (active >= segs.length) return;
      const flight = inFlight();
      if (flight) {
        const part = partialStroke(flight.stroke, flight.p);
        scratchCtx.clearRect(0, 0, W, H);
        scratchCtx.drawImage(cur, 0, 0);
        paintLayer(scratchCtx, [part], W, H);
        ctx.drawImage(scratch, 0, 0);
        drawPenTip(flight.stroke, part.points);
      } else {
        ctx.drawImage(cur, 0, 0);
      }
    }

    const player = {
      timeline: tl,
      size: { W, H },
      get t() { return t; },
      get total() { return tl.total; },
      get speed() { return speed; },
      get paused() { return paused; },
      get finished() { return finished; },
      get layer() { return Math.min(active, segs.length - 1); },
      setSpeed(v) { speed = v; },
      pause() { paused = true; },
      resume() { paused = false; },
      togglePause() { paused = !paused; return paused; },
      render,
      /** Trả bộ nhớ của 3 canvas phụ (≈ 8MB ở 960px). Gọi khi dừng phát lại; sau đó không dùng player nữa. */
      dispose() {
        releaseCanvas(base); releaseCanvas(cur); releaseCanvas(scratch);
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
      /** Nhảy thẳng tới khung cuối (vẽ đủ mọi lớp) — dùng khi bỏ qua. */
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
    player: null, raf: 0, last: 0, layer: -1,
    speed: 1,            // giữ tốc độ đã chọn giữa các lần phát
    ended: false,
    review: false,       // xem lại từ màn hình kết quả (không báo server, xong thì quay về kết quả)
  };

  const fmtClock = (ms) => {
    const secs = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  };
  const prefersReducedMotion = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function setReplayVisible(on) {
    el.lyReplay.hidden = !on;
    el.khungVeLop.style.display = on ? 'none' : '';
  }

  function stopReplay() {
    cancelAnimationFrame(replay.raf);
    replay.raf = 0;
    if (replay.player) replay.player.dispose();
    replay.player = null;
    replay.layer = -1;
    replay.review = false;
    if (el.lyReplaySkip) el.lyReplaySkip.textContent = '⏭ Bỏ qua';
    if (el.lyReplay) setReplayVisible(false);
  }

  function renderReplayControls() {
    const pl = replay.player;
    if (!pl) return;
    el.lyReplayPlay.textContent = pl.paused ? '▶️' : '⏸';
    el.lyReplayPlay.setAttribute('aria-label', pl.paused ? 'Tiếp tục' : 'Tạm dừng');
    el.lyReplayPaused.classList.toggle('show', pl.paused && !pl.finished);
    for (const b of el.lyReplaySpeed.querySelectorAll('button')) {
      const on = Number(b.dataset.speed) === pl.speed;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  /** Cập nhật thanh tiến độ / đồng hồ — gọi mỗi khung hình khi đang phát. Không có lớp phủ tên nào trên khung hình. */
  function renderReplayFrame() {
    const pl = replay.player;
    if (!pl || !pl.total) return;
    el.lyReplayFill.style.transform = `scaleX(${pl.t / pl.total})`;
    el.lyReplayProgress.setAttribute('aria-valuenow', String(Math.round((pl.t / pl.total) * 100)));
    el.lyTimer.textContent = fmtClock((pl.total - pl.t) / pl.speed);
  }

  function onReplayLayer(seg, i) {
    replay.layer = i;
    // Chỉ đánh dấu lớp đang phát ở danh sách bên cạnh (ngoài khung hình); không chèn tên / âm báo vào phần phát.
    renderLayerList();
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
    if (!review) ly.replayDoneLocal = false;
    replay.ended = false;
    const layers = ly.layers;
    if (!buildReplayTimeline(layers).hasStrokes) {
      // Không có nét nào để phát → sang kết quả ngay.
      if (review) endReview(); else finishReplayLocal('empty');
      return;
    }
    setReplayVisible(true);
    el.lyReplayTicks.innerHTML = '';
    const player = createReplayPlayer({
      canvas: el.lyReplayCanvas,
      layers,
      hooks: {
        onLayer: onReplayLayer,
        onEnd: () => { renderReplayFrame(); if (replay.review) endReview(); else finishReplayLocal('ended'); },
      },
    });
    replay.player = player;
    // Vạch chia lớp trên thanh tiến độ.
    for (const seg of player.timeline.segments) {
      if (seg.index === 0) continue;
      const tick = document.createElement('i');
      tick.style.left = `${(seg.start / player.total) * 100}%`;
      el.lyReplayTicks.appendChild(tick);
    }
    player.setSpeed(prefersReducedMotion() ? 4 : replay.speed);
    replay.speed = player.speed;
    replay.last = 0;
    renderReplayControls();
    renderReplayFrame();
    replay.raf = requestAnimationFrame(replayLoop);
  }

  /**
   * Xem xong hoặc bỏ qua: báo server (để chốt sang RESULT khi mọi người xong) và hiện màn kết quả NGAY
   * bằng các lớp đã có — không phải chờ người khác. Server gửi `layered:game_ended` sau đó sẽ chốt lại.
   */
  function finishReplayLocal(reason) {
    if (replay.review) { endReview(); return; }
    if (ly.replayDoneLocal || ly.phase !== 'REPLAY') return;
    ly.replayDoneLocal = true;
    const pl = replay.player;
    if (pl && !pl.finished) pl.finishNow();
    stopReplay();
    D.socket.emit('layered:replay_done', () => {});
    showLocalResult(reason);
  }


  // ----- Xem lại time-lapse từ màn hình kết quả -----
  /** Phát lại lần nữa trên màn hình chơi (chỉ ở phía người xem; không gửi gì lên server). */
  function startReview() {
    if (replay.player || !ly.layers.length || !buildReplayTimeline(ly.layers).hasStrokes) return;
    // Màn chơi đang mang trạng thái của ván cũ → đặt chữ cho đúng chế độ xem lại.
    el.lyRole.textContent = '▶️ Xem lại time-lapse';
    el.lyTurnLabel.textContent = '';
    el.lyTimerLabel.textContent = 'CÒN LẠI';
    el.lyHelp.textContent = 'Từng lớp được vẽ lại nhanh theo thứ tự. Bấm “Quay lại kết quả” bất cứ lúc nào.';
    el.lyDoneBtn.hidden = true;
    el.lyBanner.hidden = true;
    el.lyOrder.innerHTML = '';
    D.showPage(D.pages.manHinhLop);
    startReplay({ review: true });
    if (replay.player) el.lyReplaySkip.textContent = '↩️ Quay lại kết quả';
  }

  function endReview() {
    stopReplay(); // cũng tắt cờ review và trả lại bảng vẽ
    if (el.lyTimer) el.lyTimer.textContent = '--:--';
    renderLayerList();
    D.showPage(D.pages.manHinhKetQuaLop);
  }

  function showLocalResult(reason) {
    stopTimer();
    el.lyBanner.hidden = true;
    ly.result = {
      lyDo: 'completed',
      layers: ly.layers,
      contributors: ly.layers.map((l, i) => ({ index: i + 1, id: l.playerId, name: l.playerName })),
      order: ly.order.map(o => ({ id: o.id, name: o.name, status: o.status })),
    };
    ly.serverResult = false;
    renderResult(ly.result);
    // Chưa phải RESULT thật: "Tiếp tục" chỉ dùng được sau khi server chốt (mọi người xem xong).
    updateContinueButton();
    D.showPage(D.pages.manHinhKetQuaLop);
    if (reason === 'ended') D.sfx('correct');
  }

  // ==========================================================================
  // Sự kiện từ server
  // ==========================================================================
  /** Nhận được sự kiện từ server nghĩa là socket đang sống: cho phép vẽ trở lại. */
  function markOnline() {
    ly.offline = false;
  }

  function onTurnStarted(d) {
    markOnline();
    if (pointBatcher) pointBatcher.cancel();
    stopReplay();
    ly.active = true;
    ly.phase = 'DRAWING';
    ly.role = d.vaiTro === 'drawer' ? 'drawer' : 'viewer';
    ly.index = d.index;
    ly.total = d.total;
    ly.drawerId = d.drawerId;
    ly.drawerName = d.drawerName;
    ly.order = d.order || [];
    ly.layers = d.layers || [];
    ly.topic = d.chuDe || ly.topic;
    D.state.phase = 'DRAWING';
    D.state.role = null;               // vai trò Vẽ & Đoán không dùng ở chế độ này
    D.hangDoiNet.length = 0;           // nét cũ của lượt trước không được lọt vào lượt mới

    showPlayPage();
    whenToolReady((t) => {
      t.setLayeredBase(ly.layers);      // TOÀN BỘ lớp đã xong làm nền…
      t.clear();                        // …còn nháp của lượt trước (đã nằm trong lớp) thì bỏ
    });
    startTimer(d.conLaiMs, d.totalMs);
    renderOrder();
    renderRole();
    renderBanner();
    applyPermissions();
    if (ly.role === 'drawer') D.sfx('turnStart');
  }

  /**
   * Lớp của người vừa vẽ đã được lưu. KHÔNG có pha nghỉ: `layered:turn_started` (hoặc `layered:replay_started`)
   * tới ngay sau gói này, nên ở đây chỉ chốt nốt gói điểm cuối và khoá bảng vẽ của người vừa nộp.
   */
  function onTurnEnded(d) {
    markOnline();
    if (pointBatcher) pointBatcher.flush(); // gói điểm cuối của người vừa vẽ xong (vẫn thuộc lượt cũ)
    ly.order = d.order || ly.order;
    if (ly.role === 'drawer' && d.drawerId === myId()) {
      ly.role = 'viewer';
      applyPermissions();
    }
    D.sfx('turnEnd');
  }

  function onReplayStarted(d) {
    markOnline();
    ly.active = true;
    ly.phase = 'REPLAY';
    ly.role = 'viewer';
    ly.layers = d.layers || ly.layers;
    ly.order = d.order || ly.order;
    ly.topic = d.chuDe || ly.topic;
    ly.drawerId = null;
    D.state.phase = 'REPLAY';
    D.hangDoiNet.length = 0;
    showPlayPage();
    whenToolReady((t) => t.clear());    // nháp cuối đã nằm trong lớp cuối cùng
    stopTimer();                        // đồng hồ của pha này do bộ phát lại tự hiển thị (thời gian còn lại ở tốc độ hiện tại)
    renderOrder();
    renderRole();
    renderBanner();
    applyPermissions();
    startReplay();
  }

  function onGameEnded(d, { quiet = false } = {}) {
    markOnline();
    const alreadyShown = ly.replayDoneLocal; // đã xem kết quả tạm ngay sau khi xem xong / bỏ qua
    ly.serverResult = true;
    stopReplay();
    ly.replayDoneLocal = false;
    ly.active = false;
    ly.phase = 'RESULT';
    ly.role = 'none';
    ly.result = d;
    ly.layers = (d && d.layers) || ly.layers;
    ly.stayCount = 0;
    ly.topic = (d && d.chuDe) || ly.topic;
    D.state.phase = 'RESULT';
    D.state.role = null;
    stopTimer();
    el.lyBanner.hidden = true;
    applyPermissions();
    renderResult(d);
    updateContinueButton();
    D.showPage(D.pages.manHinhKetQuaLop);
    if (!quiet && !alreadyShown) D.sfx('correct');
  }

  /** Dựng lại màn hình từ snapshot (tải lại trang / khôi phục phiên). */
  function applySnapshot(snap) {
    const q = snap.layered || {};
    markOnline();
    // Khôi phục phiên đến HAI lần (ack + sự kiện khoi_phuc_thanh_cong): bỏ lần trùng, đỡ dựng lại cả chồng lớp và
    // cấp phát lại canvas phát lại ngay lúc mạng yếu.
    const sig = [snap.phase, q.index, (q.layers || []).length, (q.strokes || []).length,
      q.liveStroke ? q.liveStroke.id : '', q.replayDone ? 1 : 0, (snap.lastResult && snap.lastResult.reason) || ''].join('|');
    const t = performance.now();
    if (sig === ly.lastSnapSig && t - ly.lastSnapAt < 1500) return;
    ly.lastSnapSig = sig;
    ly.lastSnapAt = t;
    if (pointBatcher) pointBatcher.cancel();
    stopReplay();
    ly.phase = snap.phase;
    ly.topic = snap.chuDe || (snap.lastResult && snap.lastResult.chuDe) || null;
    D.state.phase = snap.phase;
    D.state.role = null;
    if (snap.phase === 'RESULT') {
      if (snap.lastResult) onGameEnded(snap.lastResult, { quiet: true });
      return;
    }
    ly.active = true;
    ly.role = q.role === 'drawer' && snap.phase === 'DRAWING' ? 'drawer' : 'viewer';
    ly.index = Number.isFinite(q.index) ? q.index : -1;
    ly.total = q.total || 0;
    ly.drawerId = q.drawerId || null;
    ly.drawerName = q.drawerName || '';
    ly.order = q.order || [];
    ly.layers = q.layers || [];
    D.hangDoiNet.length = 0;

    if (snap.phase === 'REPLAY' && q.replayDone) {
      // Đã xem xong trước khi tải lại trang: vào thẳng màn kết quả tạm, chờ server chốt.
      ly.phase = 'REPLAY';
      ly.replayDoneLocal = true;
      showLocalResult('restored');
      return;
    }
    showPlayPage();
    const draft = [...(q.strokes || []), ...(q.liveStroke ? [q.liveStroke] : [])];
    whenToolReady((t) => {
      t.setLayeredBase(ly.layers);
      t.loadStrokes(draft);
      if (q.liveStroke) t.activateRemoteStroke(q.liveStroke.id);
    });
    const left = Number.isFinite(snap.conLaiMs) ? snap.conLaiMs : Math.max(0, (snap.deadline || 0) - Date.now());
    if (snap.phase === 'REPLAY') stopTimer(); else startTimer(left, q.totalMs);
    renderOrder();
    renderRole();
    renderBanner();
    applyPermissions();
    if (snap.phase === 'REPLAY') startReplay();
  }

  function reset() {
    stopReplay();
    ly.active = false;
    ly.phase = 'LOBBY';
    ly.role = 'none';
    ly.order = [];
    ly.layers = [];
    ly.result = null;
    ly.replayDoneLocal = false;
    ly.offline = false;
    ly.serverResult = false;
    ly.artworkKey = '';
    ly.lastSnapSig = '';
    ly.autoNote = '';
    ly.stayCount = 0;
    ly.topic = null;
    if (el.lyTopic) el.lyTopic.hidden = true;
    if (pointBatcher) pointBatcher.cancel();
    stopTimer();
    // Trả bộ nhớ ảnh kết quả / phát lại (hai canvas lớn) khi về phòng chờ hoặc rời phòng.
    if (el.lyArtwork) releaseCanvas(el.lyArtwork);
    if (el.lyReplayCanvas) releaseCanvas(el.lyReplayCanvas);
    if (el.lyContinueBtn) el.lyContinueBtn.disabled = false;
    if (el.lyBanner) el.lyBanner.hidden = true;
    if (el.lyOrder) el.lyOrder.innerHTML = '';
    if (el.lyLayerList) el.lyLayerList.innerHTML = '';
    if (el.lyContinueNote) el.lyContinueNote.textContent = '';
    resetDoneButton();
    const t = el.khungVeLop && tool();
    if (t) { t.clear(); t.setLayeredBase(null); }
    if (el.khungVeLop) applyPermissions();
  }

  // ==========================================================================
  // Xếp chồng các lớp thành MỘT bức tranh
  // ==========================================================================
  function artworkSize(widthPx = EXPORT_WIDTH) {
    let W = widthPx;
    if (W * (W / ASPECT) > MAX_EXPORT_PIXELS) W = Math.floor(Math.sqrt(MAX_EXPORT_PIXELS * ASPECT));
    return { W, H: Math.round(W / ASPECT) };
  }

  /** Vẽ một nét lên ctx — cùng thuật toán làm mượt như bảng vẽ (quadratic qua điểm giữa). */
  function drawStroke(ctx, stroke, W, H) {
    const pts = stroke && stroke.points;
    if (!Array.isArray(pts) || !pts.length) return;
    const P = pts.map(p => ({ x: p.x * W, y: p.y * H }));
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

  /**
   * Vẽ các nét của MỘT lớp: cọ vẽ bình thường, tẩy dùng destination-out nên chỉ xoá trong chính lớp
   * (ctx phải là bitmap trong suốt riêng của lớp, không phải canvas đã có các lớp khác).
   */
  function paintLayer(ctx, strokes, W, H) {
    for (const stroke of strokes || []) {
      ctx.globalCompositeOperation = stroke && stroke.tool === 'eraser' ? 'destination-out' : 'source-over';
      drawStroke(ctx, stroke, W, H);
    }
    ctx.globalCompositeOperation = 'source-over';
  }

  /**
   * Nền trắng, rồi từng lớp (theo thứ tự) được vẽ vào bitmap riêng và ghép lên trên.
   * `makeBitmap(W, H)` tạo canvas phụ — mặc định dùng document; test có thể truyền canvas giả.
   */
  function renderArtwork(canvas, layers, widthPx = EXPORT_WIDTH, makeBitmap = defaultBitmap) {
    const { W, H } = artworkSize(widthPx);
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    // MỘT bitmap phụ dùng lại cho mọi lớp (xoá giữa các lớp) rồi trả bộ nhớ ngay: trước đây mỗi lớp cấp phát một canvas
    // 1200×900 (4,3MB) và bỏ đó cho GC — mười lớp × mỗi lần dựng ≈ hàng chục MB, đủ làm sập tab Safari trên iPhone.
    let bitmap = null;
    for (const layer of layers || []) {
      const strokes = layer && Array.isArray(layer.strokes) ? layer.strokes : [];
      if (!strokes.length) continue;
      if (!bitmap) bitmap = makeBitmap(W, H);
      else { const bctx = bitmap.getContext('2d'); bctx.globalCompositeOperation = 'source-over'; bctx.clearRect(0, 0, W, H); }
      paintLayer(bitmap.getContext('2d'), strokes, W, H);
      ctx.drawImage(bitmap, 0, 0);
    }
    releaseCanvas(bitmap);
    return { W, H, layers: (layers || []).length };
  }

  function defaultBitmap(W, H) {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    return c;
  }

  function renderResult(d) {
    const layers = (d && d.layers) || [];
    const key = layers.map(l => `${l.playerId}:${l.strokes.length}`).join('|');
    if (layers.length) {
      // Màn kết quả tạm và RESULT thật mang cùng các lớp: chỉ vẽ lại khi nội dung thực sự đổi.
      if (key !== ly.artworkKey || !el.lyArtwork.width) { renderArtwork(el.lyArtwork, layers); ly.artworkKey = key; }
    } else {
      ly.artworkKey = '';
      el.lyArtwork.width = 600;
      el.lyArtwork.height = 450;
      const ctx = el.lyArtwork.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, 600, 450);
    }
    const reasonNote = {
      completed: 'Mọi người đã vẽ xong. Đây là bức tranh xếp chồng từ tất cả các lớp!',
      not_enough_players: 'Không còn đủ người chơi nên trận kết thúc sớm — đây là các lớp đã hoàn thành.',
    }[d && d.lyDo] || '';
    el.lyResultNote.textContent = layers.length ? reasonNote : 'Chưa có lớp nào được hoàn thành.';
    el.lyDownloadBtn.disabled = layers.length === 0;
    renderResultTopic();
    el.lyReplayAgainBtn.disabled = !buildReplayTimeline(layers).hasStrokes;
    renderRoster(d, layers);
    el.lyContinueNote.textContent = '';
    renderResultActions();
  }

  /**
   * Danh sách người chơi theo thứ tự vẽ (lớp 1 = dưới cùng). Ưu tiên `order` của server (có cả người
   * không kịp vẽ); không có thì dùng `contributors`. Số nét lấy từ chính lớp của họ.
   */
  function renderRoster(d, layers) {
    el.lyContributors.innerHTML = '';
    const byId = new Map(layers.map((l, i) => [l.playerId, { layer: l, no: i + 1 }]));
    const order = (d && Array.isArray(d.order) && d.order.length)
      ? d.order
      : ((d && d.contributors) || []).map(c => ({ id: c.id, name: c.name, status: 'done' }));
    order.forEach((o, i) => {
      const drew = byId.get(o.id);
      const player = D.state.players.find(p => p.id === o.id);
      const li = document.createElement('li');
      if (!drew) li.classList.add('skipped');
      if (o.id === myId()) li.classList.add('me');
      if (player && (player.ngatKetNoi || player.daRoi)) li.classList.add('offline');
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = drew ? `Lớp ${drew.no}` : `Lượt ${i + 1}`;
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = `${player ? player.ten : o.name || 'Ai đó'}${o.id === myId() ? ' (bạn)' : ''}`;
      const meta = document.createElement('span');
      meta.className = 'meta';
      const n = drew ? drew.layer.strokes.length : 0;
      meta.textContent = !drew ? 'không kịp vẽ' : n ? `${n} nét` : 'lớp trống';
      li.append(no, nm, meta);
      el.lyContributors.appendChild(li);
    });
  }

  /** Nút ở cuối màn hình kết quả: chủ phòng → Ván mới; người khác → Ở lại phòng. */
  function renderResultActions() {
    if (!el.lyContinueBtn) return;
    const host = Boolean(D.isHost && D.isHost());
    el.lyContinueBtn.textContent = host ? '🎮 Ván mới' : '🔁 Ở lại phòng';
    el.lyContinueBtn.title = host ? 'Bắt đầu ngay ván mới với những người đang có mặt' : 'Báo cho chủ phòng biết bạn muốn chơi tiếp';
    updateContinueButton();
  }

  /**
   * Nút "Ván mới" / "Ở lại": chỉ bấm được khi server đã chốt kết quả; chủ phòng còn cần đủ người đang trực tuyến
   * (tối thiểu 3) — thay vì bấm rồi mới nhận lỗi. Tự cập nhật khi có người rời / mất kết nối / đổi chủ phòng.
   */
  function updateContinueButton() {
    if (!el.lyContinueBtn) return;
    const min = (D.state.room && D.state.room.soNguoiToiThieu) || 3;
    // Nút luôn bấm được sau khi server chốt kết quả: host bấm "Ván mới" cũng là +1 xác nhận.
    el.lyContinueBtn.disabled = !ly.serverResult;
    let note = '';
    if (!ly.serverResult) note = 'Đang chờ mọi người xem xong phần phát lại...';
    else if (ly.stayCount > 0) note = `${ly.stayCount}/${min} người xác nhận ở lại.`;
    else note = `Cần ${min} người xác nhận ở lại để mở ván mới.`;
    if (note) { el.lyContinueNote.textContent = note; ly.autoNote = note; }
    else if (ly.autoNote && el.lyContinueNote.textContent === ly.autoNote) { el.lyContinueNote.textContent = ''; ly.autoNote = ''; }
  }

  function downloadPng() {
    const canvas = el.lyArtwork;
    const roomId = (D.state.room && D.state.room.idPhong) || 'phong';
    const filename = `ve-chong-lop-${roomId}.png`;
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
  // Khởi tạo
  // ==========================================================================
  function init() {
    if (wired) return;
    D = window.DCTS;
    if (!D) return;
    wired = true;
    for (const id of ids) el[id] = document.getElementById(id);

    el.khungVeLop.addEventListener('load', wireFrame);
    wireFrame();
    setInterval(renderTimer, 200);

    const { socket } = D;
    socket.on('layered:turn_started', onTurnStarted);
    socket.on('layered:turn_ended', onTurnEnded);
    socket.on('layered:replay_started', onReplayStarted);
    socket.on('layered:game_ended', (d) => onGameEnded(d));
    // Mất kết nối: ngừng nhận nét vẽ mới (nếu vẫn vẽ, nét sẽ rơi vào hư không rồi bị thay bằng bản của server lúc khôi phục
    // phiên). Quay lại online khi nhận snapshot / sự kiện mới từ server.
    socket.on('disconnect', () => {
      if (!ly.active) return;
      ly.offline = true;
      if (pointBatcher) pointBatcher.cancel();
      applyPermissions();
      renderRole();
      renderBanner();
    });
    socket.on('layered:stroke_rejected', (d) => {
      D.toast(d && d.lyDo === 'rate'
        ? 'Bạn vẽ quá nhanh — một số nét bị bỏ qua.'
        : 'Lớp của bạn đã đạt giới hạn nét vẽ. Hãy hoàn tác bớt hoặc bấm “Xong”.', 'warn');
    });
    // Đồng bộ đồng hồ với server (chống lệch).
    socket.on('dong_ho', (d) => {
      if (ly.active && d && Number.isFinite(d.conLaiMs) && ly.timer.running) startTimer(d.conLaiMs);
    });
    // Tên / kết nối của người chơi đổi → vẽ lại thứ tự.
    socket.on('cap_nhat_danh_sach_nguoi_choi', () => {
      if (ly.active) { renderOrder(); renderLayerList(); renderBanner(); }
      // Chủ phòng có thể đổi khi đang ở màn hình kết quả (chủ cũ rời đi).
      if (ly.phase === 'RESULT' || ly.replayDoneLocal) { renderResultActions(); if (ly.result) renderRoster(ly.result, ly.layers); }
    });
    socket.on('ve_phong_cho', () => reset());
    socket.on('nguoi_choi_o_lai', (d) => {
      if (D.state.gameMode !== D.GAME_MODES.LAYERED) return;
      ly.stayCount = d.soNguoi || 0;
      updateContinueButton();
    });

    // Nút "Xong": bấm 2 lần trong 3 giây để nộp lớp của mình (tránh bấm nhầm).
    el.lyDoneBtn.addEventListener('click', () => {
      if (!canDraw()) return;
      const now = performance.now();
      if (now > doneConfirmUntil) {
        doneConfirmUntil = now + CONFIRM_MS;
        el.lyDoneBtn.textContent = '⚠️ Bấm lần nữa để nộp lớp';
        clearTimeout(doneConfirmTimer);
        doneConfirmTimer = setTimeout(resetDoneButton, CONFIRM_MS);
        return;
      }
      D.sfx('click');
      el.lyDoneBtn.disabled = true;
      socket.emit('layered:finish', (r) => {
        resetDoneButton();
        if (r && !r.ok) D.toast(r.thongBao || 'Không thể nộp lớp vẽ.', 'warn');
      });
    });

    // Điều khiển phát lại: tạm dừng / tiếp tục, tốc độ 1x-2x-4x, bỏ qua.
    el.lyReplayPlay.addEventListener('click', () => { D.sfx('click'); toggleReplayPause(); });
    el.lyReplayPaused.addEventListener('click', () => toggleReplayPause(false));
    el.lyReplaySpeed.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('button[data-speed]');
      if (b) { D.sfx('click'); setReplaySpeed(Number(b.dataset.speed)); }
    });
    el.lyReplaySkip.addEventListener('click', () => { D.sfx('click'); finishReplayLocal('skipped'); });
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

    // Chat trong trận.
    el.btnGuiChatLop.addEventListener('click', () => D.sendChat(el.inputChatLop));
    el.inputChatLop.addEventListener('keydown', (e) => { if (e.key === 'Enter') D.sendChat(el.inputChatLop); });

    // Kết quả.
    el.lyDownloadBtn.addEventListener('click', () => { D.sfx('click'); downloadPng(); });
    el.lyReplayAgainBtn.addEventListener('click', () => { D.sfx('click'); startReview(); });
    // Host "Ván mới" và người khác "Ở lại phòng" dùng chung một luồng xác nhận:
    // đủ 3 người (tính cả host) mới về phòng chờ; chưa đủ thì host nhận thông báo.
    el.lyContinueBtn.addEventListener('click', () => {
      D.sfx('click');
      el.lyContinueBtn.disabled = true;
      socket.emit('yeu_cau_choi_tiep', (r) => {
        updateContinueButton();
        if (!r || !r.ok) return D.toast(r ? r.thongBao : 'Không thể tiếp tục.', 'warn');
      });
    });
    el.lyLeaveBtn.addEventListener('click', () => {
      D.sfx('click');
      socket.emit('roi_phong', () => D.goHome());
    });
  }

  const api = {
    init, reset, applySnapshot,
    // Xuất để test / debug.
    renderArtwork, artworkSize, paintLayer, getState: () => ly,
    buildReplayTimeline, partialStroke, createReplayPlayer, REPLAY_TIMING: RP, REPLAY_SPEEDS: SPEEDS,
    createPointBatcher, releaseCanvas,
  };
  if (typeof window !== 'undefined') {
    window.LayeredMode = api;
    if (window.DCTS) init();
  }
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
