'use strict';
// ============================================================================
// layered-game.js — Chế độ 3: VẼ CHỒNG LỚP (layered)   [đã chơi được trọn vẹn]
//
// Máy trạng thái:
//
//   LOBBY ──start()──▶ DRAWING ──(hết giờ / Xong / người vẽ rời)──▶ DRAWING (người kế, NGAY LẬP TỨC — không nghỉ giữa lượt)
//                         └─ người cuối xong ──▶ REPLAY ──(mọi người xem xong / hết trần giờ)──▶ RESULT
//
//   RESULT ──returnToLobby()──▶ LOBBY.   Thiếu người giữa trận (< minPlayers) → nhảy thẳng RESULT.
//
// Mỗi người vẽ đúng 1 LỚP theo thứ tự ngẫu nhiên. Khi lượt kết thúc, lớp của người đó được
// lưu vào `layers` dưới dạng { playerId, playerName, strokes }.
//
// LƯU & CHUYỀN LỚP:
//  • Chỉ người vẽ của lượt hiện tại (pha DRAWING) ghi được nét. QUÁ TRÌNH VẼ ĐƯỢC GIỮ KÍN: server KHÔNG relay nét
//    nào cho người xem (kể cả qua snapshot khôi phục phiên) — mọi người chỉ thấy lớp đã hoàn thành, rồi xem
//    time-lapse toàn bộ ở pha REPLAY. Mọi nét đi qua sanitizeStroke của chế độ 1.
//  • Khi lượt kết thúc, TOÀN BỘ nét của người đó được gộp thành MỘT lớp và nối vào `layers` (theo
//    đúng thứ tự lượt). Lớp đã lưu là bất biến: undo / redo / xoá chỉ tác động lên bản nháp của lượt.
//  • Đầu mỗi lượt, server gửi CẢ DANH SÁCH các lớp đã hoàn thành (toàn bộ canvas) cho từng người
//    (layered:turn_started.layers); người vào lại giữa chừng nhận cùng dữ liệu trong snapshot.
//
// REPLAY: client tự phát lại time-lapse (tốc độ 1x/2x/4x, tạm dừng, bỏ qua); mỗi người báo
// `layered:replay_done` khi xem xong — tất cả xong thì sang RESULT, nếu không thì hết trần giờ.
//
// Engine cài cùng "hợp đồng" (duck typing) với GarticGame / SequentialGame để RoomManager dùng
// chung: players, phase, start, tick, addPlayer, removePlayer, markDisconnected/Reconnected,
// renamePlayer, sendChat, nét vẽ, snapshotFor, returnToLobby...
// ============================================================================

/**
 * Các pha của chế độ này. Hai pha LOBBY / DRAWING trùng chuỗi với `Phase` của chế độ 1
 * nên code dùng chung (tick đồng hồ, kiểm tra phòng chờ) vẫn hiểu đúng.
 */
const LayeredPhase = Object.freeze({
  LOBBY: 'LOBBY',       // phòng chờ
  DRAWING: 'DRAWING',   // một người đang vẽ lớp của mình
  REPLAY: 'REPLAY',     // phát lại time-lapse từng lớp (client phát, server chờ mọi người xem xong)
  RESULT: 'RESULT',     // tổng kết
});

const { sanitizeStroke } = require('./gartic-game');
const { pickTopic } = require('./drawing-vocab');

const LAYERED_DEFAULTS = Object.freeze({
  drawTime: 120,        // giây / người (host chọn 5–15 phút, bước 2 phút)
  replayTime: 5,        // giây TỐI THIỂU của pha REPLAY (kể cả khi không có nét nào)
  replayGraceTime: 45,  // giây dư ra ngoài thời lượng phát lại 1x (để người xem tạm dừng / xem chậm)
  replayMaxTime: 240,   // trần cứng của pha REPLAY (giây) — hết là sang RESULT dù còn người chưa xem xong
  minPlayers: 3,
  maxPlayers: 10,
  maxChatLength: 200,
  maxChatHistory: 120,
  maxStrokes: 3000,          // số nét tối đa của một lớp
  maxStrokePoints: 4000,     // số điểm tối đa của một nét
  maxLayerPoints: 60000,     // trần tổng số điểm ĐANG CÓ của một lớp (hoàn tác thì được hoàn lại) → giới hạn gói gửi cho người kế tiếp
  maxStrokeBegins: 5000,     // số lần MỞ nét tối đa / lượt, kể cả nét đã hoàn tác → chặn spam và giới hạn bộ nhớ của id nét
  maxPointsPerBatch: 500,    // số điểm tối đa trong MỘT gói draw:stroke-points (phần dư bị cắt)
  drawEventBurst: 240,       // giới hạn tốc độ (token bucket) cho thao tác vẽ của người vẽ: dung lượng đột biến…
  drawEventsPerSec: 120,     // …và tốc độ nạp lại. Client bình thường (đã gộp gói) chỉ cần < 60 sự kiện/giây.
  rejectNoticeMs: 1000,      // tối thiểu giữa hai lần báo "nét bị từ chối" cho người vẽ
});

const round4 = (n) => Math.round(n * 10000) / 10000;

const LayerStatus = Object.freeze({
  PENDING: 'pending',   // chưa tới lượt
  DRAWING: 'drawing',   // đang vẽ
  DONE: 'done',         // đã nộp lớp
  SKIPPED: 'skipped',   // mất kết nối / rời phòng trước lượt của mình
});

function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

class LayeredGame {
  /**
   * @param {object} opts
   * @param {(event:string, payload:object, toPlayerId?:string|null)=>void} opts.emit
   * @param {object} [opts.config]
   * @param {()=>number} [opts.clock]
   * @param {()=>number} [opts.rng]
   * @param {()=>string|null} [opts.getHostId]
   * @param {(playerId:string, reason:string)=>void} [opts.onPlayerRemoved]  (không dùng — chế độ này không có tố cáo)
   * @param {Array<{word:string,category:string,hints:string[]}>} [opts.topics]  kho chủ đề tuỳ chỉnh (mặc định: src/drawing-vocab.js)
   */
  constructor({ emit, config = {}, clock = Date.now, rng = Math.random, getHostId = () => null, onPlayerRemoved = () => {}, topics = null }) {
    this.emit = emit;
    this.topicPool = Array.isArray(topics) && topics.length ? topics : null;
    this.lastTopicWord = null; // chủ đề của ván trước → ván kế không lặp lại
    this.cfg = { ...LAYERED_DEFAULTS, ...config };
    this.clock = clock;
    this.rng = rng;
    this.getHostId = getHostId;
    this.onPlayerRemoved = onPlayerRemoved;

    this.players = new Map();
    this.phase = LayeredPhase.LOBBY;
    this.chats = { lobby: [], game: [] };
    // RoomManager đọc hai trường này khi dựng thông tin phòng; chế độ 3 không có tố cáo.
    this.reportLimit = 0;
    this.reportsUsed = 0;
    this.strokeSeq = 0;
    this.resetGameState();
  }

  newDraft() { return { strokes: [], undone: [], liveStroke: null, points: 0, begins: 0 }; }

  resetGameState() {
    this.order = [];          // [{ index, playerId, name, status }] — thứ tự vẽ (đã xáo trộn)
    this.currentIndex = -1;   // chỉ số người đang vẽ trong `order`
    this.layers = [];         // [{ playerId, playerName, strokes }] — theo thứ tự nộp
    this.draft = this.newDraft(); // bản nháp của người đang vẽ: { strokes, undone, liveStroke, points }
    this.usedStrokeIds = new Set(); // id nét đã dùng trong cả trận → id luôn duy nhất trên toàn canvas
    this.buckets = new Map();       // playerId -> { tokens, at, lastNotice } — chỉ người vẽ hiện tại mới có mục
    this.deadline = 0;
    this.lastResult = null;
    this.topic = null;            // chủ đề từ vựng của ván: { word, category, hints } — chỉ người vẽ đầu tiên thấy khi chơi
    this.topicViewerId = null;    // người vẽ lớp 0 — người duy nhất nhận chủ đề trong lúc chơi
    this.replayDone = new Set(); // người chơi đã xem xong / bỏ qua phần phát lại
    this.chats.game = [];
    for (const p of this.players.values()) p.score = 0;
  }

  setConfig(partial) {
    if (this.phase !== LayeredPhase.LOBBY) return false;
    Object.assign(this.cfg, partial);
    return true;
  }

  // ----- Người chơi -----
  addPlayer(id, name) {
    if (this.players.has(id)) return false;
    this.players.set(id, { id, name, score: 0, connected: true, left: false, violations: 0 });
    this.emit('player_joined', { id, name, players: this.publicPlayers() }, null);
    return true;
  }

  markDisconnected(id) {
    const p = this.players.get(id);
    if (!p || p.left) return;
    p.connected = false;
    // Người vẽ đang kéo dở một nét → chốt nét đó để không treo liveStroke.
    if (this.drawerDraft(id)) this.finalizeLiveStroke();
    this.emit('player_connection', {
      id, name: p.name, connected: false, kenh: this.chatChannel(), players: this.publicPlayers(),
    }, null);
    this.checkReplayComplete(); // người mất kết nối không cần được chờ ở pha REPLAY
  }

  markReconnected(id) {
    const p = this.players.get(id);
    if (!p || p.left) return false;
    p.connected = true;
    this.emit('player_connection', {
      id, name: p.name, connected: true, kenh: this.chatChannel(), players: this.publicPlayers(),
    }, null);
    return true;
  }

  removePlayer(id) {
    const p = this.players.get(id);
    if (!p || p.left) return;
    if (!this.inGame()) {
      this.players.delete(id);
      this.emit('player_left', { id, name: p.name, kenh: 'lobby', players: this.publicPlayers() }, null);
      return;
    }
    p.left = true;
    p.connected = false;
    this.emit('player_left', { id, name: p.name, kenh: 'game', players: this.publicPlayers() }, null);

    this.buckets.delete(id);
    const cur = this.currentEntry();
    const tooFew = this.activePlayers().length < this.cfg.minPlayers;
    if (this.phase === LayeredPhase.DRAWING) {
      // Còn đang CẦN người vẽ mà quá ít người → kết thúc sớm (endGame nộp phần đã vẽ của lượt hiện tại, lớp đã nộp vẫn được giữ).
      // Không gọi endTurn trước: nó sẽ mở ngay lượt kế và endGame sẽ nộp nhầm một lớp rỗng cho người chưa vẽ.
      if (tooFew) this.endGame('not_enough_players');
      else if (cur && cur.playerId === id) this.endTurn('drawer_left'); // có thể tự chuyển sang REPLAY
      return;
    }
    // Ở REPLAY mọi lớp đã xong: người rời đi không được phép cắt ngang phần xem lại của những người còn lại.
    this.checkReplayComplete();
  }

  renamePlayer(id, newName, note = '') {
    const p = this.players.get(id);
    if (!p || p.left) return false;
    const oldName = p.name;
    p.name = String(newName).slice(0, 30) || oldName;
    for (const o of this.order) if (o.playerId === id) o.name = p.name;
    for (const l of this.layers) if (l.playerId === id) l.playerName = p.name;
    this.emit('player_renamed', {
      id, oldName, name: p.name, note, kenh: this.chatChannel(), players: this.publicPlayers(),
    }, null);
    return true;
  }

  activePlayers() { return [...this.players.values()].filter(p => !p.left); }
  connectedPlayers() { return [...this.players.values()].filter(p => !p.left && p.connected); }
  inGame() { return this.phase !== LayeredPhase.LOBBY && this.phase !== LayeredPhase.RESULT; }
  atResults() { return this.phase === LayeredPhase.RESULT; }
  chatChannel() { return this.inGame() ? 'game' : 'lobby'; }

  publicPlayers() {
    const hostId = this.getHostId();
    const cur = this.phase === LayeredPhase.DRAWING ? this.currentEntry() : null;
    return [...this.players.values()].map(({ id, name, score, connected, left, violations }) => {
      const entry = this.order.find(o => o.playerId === id) || null;
      return {
        id, name, score, connected, left,
        isHost: id === hostId,
        isDrawer: !!cur && cur.playerId === id,
        solved: false,
        hasDrawn: !!entry && entry.status === LayerStatus.DONE,
        violations,
        reportedThisTurn: false,
        // Dùng chung nhãn với chế độ 2 để view model của socket không phải rẽ nhánh.
        seqOrder: entry ? entry.index + 1 : null,
        seqStatus: entry ? entry.status : null,
      };
    });
  }

  // ----- Vòng đời trận -----
  start() {
    if (this.phase !== LayeredPhase.LOBBY && this.phase !== LayeredPhase.RESULT) return false;
    const active = this.connectedPlayers();
    if (active.length < this.cfg.minPlayers || active.length > this.cfg.maxPlayers) return false;
    // Giữ chỗ người đang mất kết nối trong 30 giây; chỉ xoá người đã rời hẳn.
    for (const [id, p] of this.players) if (p.left) this.players.delete(id);

    this.resetGameState();
    this.chats = { lobby: this.chats.lobby, game: [] };
    const ids = shuffle(this.connectedPlayers().map(p => p.id), this.rng);
    this.order = ids.map((playerId, index) => ({
      index, playerId, name: this.players.get(playerId).name, status: LayerStatus.PENDING, endReason: null,
    }));
    // Chọn chủ đề SAU khi xáo thứ tự để dãy số ngẫu nhiên của thứ tự vẽ không đổi.
    this.topic = pickTopic('layered', this.rng, this.lastTopicWord, this.topicPool);
    this.lastTopicWord = this.topic ? this.topic.word : null;
    this.topicViewerId = this.order.length ? this.order[0].playerId : null;

    this.emit('game_started', { rounds: 1, players: this.publicPlayers(), reportLimit: 0, topic: this.topic }, null);
    this.emit('chat_cleared', { kenh: 'game' }, null);
    this.beginTurn(0);
    return true;
  }

  returnToLobby() {
    if (this.phase !== LayeredPhase.RESULT && this.phase !== LayeredPhase.LOBBY) return false;
    // Người đang trong 30 giây giữ chỗ vẫn được giữ lại khi về phòng chờ.
    for (const [id, p] of this.players) if (p.left) this.players.delete(id);
    this.resetGameState();
    this.phase = LayeredPhase.LOBBY;
    this.chats = { lobby: [], game: [] };
    this.emit('lobby_reset', { players: this.publicPlayers() }, null);
    this.emit('chat_cleared', { kenh: 'lobby' }, null);
    return true;
  }

  currentEntry() { return this.currentIndex >= 0 ? this.order[this.currentIndex] || null : null; }
  currentDrawerId() { const e = this.currentEntry(); return this.phase === LayeredPhase.DRAWING && e ? e.playerId : null; }

  /**
   * Người kế tiếp còn trực tuyến.
   *  • Đã rời phòng → SKIPPED ngay.
   *  • Đang mất kết nối nhưng còn giữ chỗ (rớt mạng thoáng qua, khoá màn hình, đổi wifi↔4G) → KHÔNG bị loại ngay:
   *    được dời xuống CUỐI hàng đúng một lần (`requeued`). Tới lúc hàng đi hết vòng mà họ vẫn offline → SKIPPED.
   * Mỗi người chỉ bị dời tối đa một lần nên vòng lặp luôn kết thúc.
   */
  findNextIndex(from) {
    let i = from;
    while (i < this.order.length) {
      const e = this.order[i];
      const p = this.players.get(e.playerId);
      if (p && !p.left && p.connected) {
        if (e.status === LayerStatus.SKIPPED) e.status = LayerStatus.PENDING; // quay lại kịp
        return i;
      }
      if (!p || p.left || e.requeued) { e.status = LayerStatus.SKIPPED; i += 1; continue; }
      e.requeued = true;
      this.order.splice(i, 1);
      this.order.push(e);
      this.order.forEach((o, k) => { o.index = k; });
    }
    return -1;
  }

  /** DRAWING: bắt đầu lượt của người ở vị trí `index`. */
  beginTurn(index) {
    const entry = this.order[index];
    this.currentIndex = index;
    this.draft = this.newDraft();
    this.buckets.clear();
    entry.status = LayerStatus.DRAWING;
    this.phase = LayeredPhase.DRAWING;
    this.deadline = this.clock() + this.cfg.drawTime * 1000;
    this.emit('layered_turn_started', {
      index,
      topic: this.topic,
      topicViewerId: this.topicViewerId,
      total: this.order.length,
      drawerId: entry.playerId,
      drawerName: entry.name,
      order: this.orderView(),
      layers: this.layersView(), // toàn bộ canvas đã hoàn thành, theo thứ tự lớp
      deadline: this.deadline,
      totalMs: this.cfg.drawTime * 1000,
      players: this.publicPlayers(),
    }, null);
  }

  /**
   * Kết thúc lượt hiện tại (hết giờ / bấm Xong / người vẽ rời phòng): nộp lớp rồi chuyển NGAY sang người kế tiếp
   * (hoặc sang REPLAY nếu đã hết người). Không có pha nghỉ giữa hai người.
   */
  endTurn(reason) {
    const entry = this.currentEntry();
    if (!entry || this.phase !== LayeredPhase.DRAWING) return false;
    this.finalizeLiveStroke();
    this.storeLayer(entry.playerId, this.draft.strokes); // toàn bộ nét của lượt → MỘT lớp
    this.draft = this.newDraft();
    entry.status = LayerStatus.DONE;
    entry.endReason = reason;

    this.emit('layered_turn_ended', this.turnEndedPayload(entry, reason), null);
    const next = this.findNextIndex(this.currentIndex + 1);
    if (next === -1) this.beginReplay();
    else this.beginTurn(next);
    return true;
  }

  turnEndedPayload(entry, reason) {
    return {
      index: entry.index,
      reason,
      drawerId: entry.playerId,
      drawerName: entry.name,
      layerCount: this.layers.length,
      order: this.orderView(),
      players: this.publicPlayers(),
    };
  }

  /** Người vẽ bấm "Xong" — chỉ người đang tới lượt mới được phép. */
  finishTurn(playerId) {
    const entry = this.currentEntry();
    if (this.phase !== LayeredPhase.DRAWING || !entry || entry.playerId !== playerId) return false;
    return this.endTurn('finished');
  }

  /**
   * Ước lượng thời lượng phát lại ở tốc độ 1x (ms). CHỈ dùng để đặt trần giờ cho server — mô hình
   * thời gian thật nằm ở client (public/layered.js) và cố ý ước lượng dư để client không bị cắt ngang.
   */
  estimateReplayMs() {
    if (!this.layers.some(l => l.strokes.length)) return 0; // không có nét nào → client bỏ qua phát lại
    let ms = 1500; // giữ khung hình cuối
    for (const l of this.layers) {
      if (!l.strokes.length) continue; // lớp rỗng: client lướt qua tức thì
      const pts = l.strokes.reduce((n, s) => n + s.points.length, 0);
      ms += Math.min(5500, Math.max(1200, 300 + pts * 8 + l.strokes.length * 40));
    }
    return ms;
  }

  /** REPLAY: tất cả lớp đã nộp. Client phát lại từng lớp; server chờ mọi người xem xong (hoặc hết trần giờ). */
  beginReplay() {
    this.phase = LayeredPhase.REPLAY;
    this.currentIndex = -1;
    this.replayDone = new Set();
    const estimate = this.estimateReplayMs();
    const ms = Math.min(
      this.cfg.replayMaxTime * 1000,
      Math.max(this.cfg.replayTime * 1000, estimate ? estimate + this.cfg.replayGraceTime * 1000 : 0),
    );
    this.deadline = this.clock() + ms;
    this.emit('layered_replay_started', {
      topic: this.topic,
      layers: this.layersView(),
      order: this.orderView(),
      deadline: this.deadline,
      totalMs: ms,
      players: this.publicPlayers(),
    }, null);
  }

  /** Người chơi xem xong / bấm bỏ qua phần phát lại. Tất cả người đang trực tuyến xong → sang RESULT ngay. */
  finishReplay(playerId) {
    const p = this.players.get(playerId);
    if (this.phase !== LayeredPhase.REPLAY || !p || p.left) return false;
    this.replayDone.add(playerId);
    this.checkReplayComplete();
    return true;
  }

  /** Mọi người còn trực tuyến đều đã xong phần phát lại (hoặc không còn ai) → kết thúc trận. */
  checkReplayComplete() {
    if (this.phase !== LayeredPhase.REPLAY) return;
    const waiting = this.connectedPlayers().filter(p => !this.replayDone.has(p.id));
    if (!waiting.length) this.endGame('completed');
  }

  endGame(reason) {
    if (this.phase === LayeredPhase.RESULT) return;
    // Đang giữa lượt vẽ (ví dụ thiếu người) → vẫn nộp phần đã vẽ để không mất lớp.
    const entry = this.currentEntry();
    if (this.phase === LayeredPhase.DRAWING && entry) {
      this.finalizeLiveStroke();
      this.storeLayer(entry.playerId, this.draft.strokes);
      entry.status = LayerStatus.DONE;
      entry.endReason = reason;
    }
    this.draft = this.newDraft();
    this.usedStrokeIds.clear(); // hết trận: không nhận nét nào nữa → giải phóng sớm
    this.buckets.clear();
    this.phase = LayeredPhase.RESULT;
    this.deadline = 0;
    this.lastResult = {
      reason,
      topic: this.topic,
      layers: this.layersView(),
      contributors: this.layers.map((l, i) => ({ index: i + 1, id: l.playerId, name: l.playerName })),
      order: this.orderView(), // cả người bị bỏ qua (không kịp vẽ) — để màn kết quả liệt kê đủ thứ tự
    };
    this.emit('layered_game_ended', { ...this.lastResult, players: this.publicPlayers() }, null);
  }

  tick() {
    const now = this.clock();
    if (this.phase === LayeredPhase.DRAWING) {
      if (now >= this.deadline) this.endTurn('timeout');
    } else if (this.phase === LayeredPhase.REPLAY) {
      if (now >= this.deadline) this.endGame('completed');
    }
  }

  // ----- Lớp -----
  /**
   * Lưu (hoặc thay) lớp của một người. Mỗi người chỉ có tối đa một lớp; giữ vị trí cũ khi thay.
   * Phòng thủ thêm một lớp: mọi nét được chạy lại qua sanitizeStroke (nét hỏng bị bỏ), giới hạn
   * số nét / số điểm và trùng id; lớp lưu là bản sao nên sửa mảng gốc không làm bẩn lớp.
   * @returns {object} lớp đã lưu { playerId, playerName, strokes }
   */
  storeLayer(playerId, strokes = []) {
    const p = this.players.get(playerId);
    const clean = [];
    const ids = new Set();
    let points = 0;
    for (const raw of Array.isArray(strokes) ? strokes : []) {
      if (clean.length >= this.cfg.maxStrokes) break;
      const s = sanitizeStroke(raw, () => `stroke-${++this.strokeSeq}`);
      if (!s || ids.has(s.id) || points + s.points.length > this.cfg.maxLayerPoints) continue;
      ids.add(s.id);
      points += s.points.length;
      // Lớp đã nộp là BẤT BIẾN: đóng băng sâu. Nhờ vậy sau này (kể cả bug hay code gọi nhầm) cũng không sửa được lớp cũ,
      // và có thể chia sẻ tham chiếu cho mọi bản gửi đi mà không phải sao chép hàng chục nghìn điểm mỗi lần.
      clean.push(Object.freeze({ ...s, points: Object.freeze(s.points.map(pt => Object.freeze({ x: round4(pt.x), y: round4(pt.y) }))) }));
    }
    const layer = { playerId, playerName: p ? p.name : '', strokes: Object.freeze(clean) };
    const at = this.layers.findIndex(l => l.playerId === playerId);
    if (at >= 0) this.layers[at] = layer; else this.layers.push(layer);
    return layer;
  }

  /**
   * Các lớp đã lưu (theo thứ tự) để gửi đi. Vỏ ngoài là bản mới (đổi tên không ảnh hưởng nhau), còn nét thì dùng chung
   * mảng ĐÃ ĐÓNG BĂNG — bên nhận không thể sửa trạng thái server và không tốn bộ nhớ sao chép.
   */
  layersView() {
    return this.layers.map(l => ({ playerId: l.playerId, playerName: l.playerName, strokes: l.strokes }));
  }

  orderView() {
    return this.order.map(o => ({ id: o.playerId, name: o.name, status: o.status }));
  }

  // ----- Nét vẽ: CHỈ người vẽ của lượt hiện tại, pha DRAWING. Người khác là người xem. -----
  /** Bản nháp của người vẽ hiện tại, hoặc null nếu `playerId` không được phép vẽ lúc này. */
  drawerDraft(playerId) {
    const e = this.currentEntry();
    return this.phase === LayeredPhase.DRAWING && e && e.playerId === playerId ? this.draft : null;
  }

  /**
   * Token bucket cho thao tác vẽ. Chỉ gọi SAU khi đã xác nhận là người vẽ hiện tại → người xem có spam bao nhiêu
   * cũng không tạo thêm trạng thái nào trên server.
   */
  allowDrawEvent(playerId) {
    const now = this.clock();
    let b = this.buckets.get(playerId);
    if (!b) { b = { tokens: this.cfg.drawEventBurst, at: now, lastNotice: -Infinity }; this.buckets.set(playerId, b); }
    b.tokens = Math.min(this.cfg.drawEventBurst, b.tokens + ((now - b.at) / 1000) * this.cfg.drawEventsPerSec);
    b.at = now;
    if (b.tokens < 1) { this.notifyRejected(playerId, 'rate'); return false; }
    b.tokens -= 1;
    return true;
  }

  /** Báo riêng cho người vẽ biết nét của họ bị từ chối (đầy lớp / quá nhanh) — có điều tiết để không gây bão tin. */
  notifyRejected(playerId, reason) {
    const b = this.buckets.get(playerId);
    if (!b) return;
    const now = this.clock();
    if (now - b.lastNotice < this.cfg.rejectNoticeMs) return;
    b.lastNotice = now;
    this.emit('layered_stroke_rejected', { reason }, playerId);
  }

  /** Mở một nét mới. Nét chỉ được GHI vào bản nháp trên server — không relay cho ai (quá trình vẽ được giữ kín). */
  beginStroke(playerId, raw) {
    const d = this.drawerDraft(playerId);
    if (!d || !this.allowDrawEvent(playerId)) return false;
    this.finalizeLiveStroke(); // nét cũ chưa kịp 'end' → chốt trước khi mở nét mới
    if (d.strokes.length >= this.cfg.maxStrokes || d.points >= this.cfg.maxLayerPoints || d.begins >= this.cfg.maxStrokeBegins) {
      this.notifyRejected(playerId, 'limit');
      return false;
    }
    const s = sanitizeStroke(raw, () => `stroke-${++this.strokeSeq}`);
    if (!s || s.points.length > this.cfg.maxStrokePoints) return false;
    // id phải duy nhất trên TOÀN canvas (kể cả lớp cũ) — undo / redo ở client tìm nét theo id.
    if (this.usedStrokeIds.has(s.id)) return false;
    s.points = s.points.map(p => ({ x: round4(p.x), y: round4(p.y) }));
    this.usedStrokeIds.add(s.id);
    d.begins += 1;
    d.points += s.points.length;
    d.liveStroke = s;
    return true;
  }

  appendStrokePoints(playerId, strokeId, points) {
    const d = this.drawerDraft(playerId);
    if (!d) return false;
    const live = d.liveStroke;
    if (!live || live.id !== strokeId || !Array.isArray(points) || points.length === 0) return false;
    if (!this.allowDrawEvent(playerId)) return false;
    const added = [];
    const batch = points.length > this.cfg.maxPointsPerBatch ? points.slice(0, this.cfg.maxPointsPerBatch) : points;
    for (const p of batch) {
      if (live.points.length >= this.cfg.maxStrokePoints || d.points >= this.cfg.maxLayerPoints) break;
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) continue;
      const point = { x: round4(p.x), y: round4(p.y) };
      live.points.push(point);
      added.push(point);
      d.points += 1;
    }
    if (!added.length) { this.notifyRejected(playerId, 'limit'); return false; }
    return true;
  }

  endStroke(playerId, strokeId) {
    const d = this.drawerDraft(playerId);
    if (!d) return false;
    const live = d.liveStroke;
    if (!live || (strokeId && live.id !== strokeId)) return false;
    if (!this.allowDrawEvent(playerId)) return false;
    d.liveStroke = null;
    d.strokes.push(live);
    d.undone = [];
    return true;
  }

  /** Chốt nét đang kéo dở của bản nháp hiện tại. */
  finalizeLiveStroke() {
    const d = this.draft;
    if (!d || !d.liveStroke) return;
    const live = d.liveStroke;
    d.liveStroke = null;
    d.strokes.push(live);
    d.undone = [];
  }

  // Undo / redo / xoá chỉ tác động lên bản nháp của lượt — các lớp đã lưu không bao giờ bị đụng tới.
  // Nếu client gửi kèm id nét thì chỉ đúng nét đó được hoàn tác / làm lại; id lạ → bỏ qua (không pop nét khác),
  // nên server và bản vẽ trên máy người vẽ không lệch nhau âm thầm.
  undoStroke(playerId, strokeId) {
    const d = this.drawerDraft(playerId);
    if (!d || !this.allowDrawEvent(playerId)) return false;
    this.finalizeLiveStroke();
    let idx = d.strokes.length - 1;
    if (strokeId !== undefined && strokeId !== null) idx = typeof strokeId === 'string' ? d.strokes.findIndex(x => x.id === strokeId) : -1;
    if (idx < 0) return false;
    const [s] = d.strokes.splice(idx, 1);
    d.points = Math.max(0, d.points - s.points.length); // hoàn lại ngân sách điểm
    d.undone.push(s);
    return true;
  }

  redoStroke(playerId, strokeId) {
    const d = this.drawerDraft(playerId);
    if (!d || !this.allowDrawEvent(playerId)) return false;
    let idx = d.undone.length - 1;
    if (strokeId !== undefined && strokeId !== null) idx = typeof strokeId === 'string' ? d.undone.findIndex(x => x.id === strokeId) : -1;
    if (idx < 0) return false;
    const s = d.undone[idx];
    if (d.strokes.length >= this.cfg.maxStrokes || d.points + s.points.length > this.cfg.maxLayerPoints) {
      this.notifyRejected(playerId, 'limit');
      return false;
    }
    d.undone.splice(idx, 1);
    d.strokes.push(s);
    d.points += s.points.length;
    return true;
  }

  clearCanvas(playerId) {
    const d = this.drawerDraft(playerId);
    if (!d || !this.allowDrawEvent(playerId)) return false;
    d.strokes = [];
    d.undone = [];
    d.liveStroke = null;
    d.points = 0; // `begins` cố ý KHÔNG đặt lại: xoá liên tục không được làm lách giới hạn
    return true;
  }

  setCursor() { return false; }

  // ----- Chat -----
  sendChat(playerId, text) {
    const p = this.players.get(playerId);
    if (!p || !p.connected || p.left) return { ok: false, reason: 'NO_PLAYER' };
    const raw = String(text ?? '').trim();
    if (!raw || raw.length > this.cfg.maxChatLength) return { ok: false, reason: 'INVALID_TEXT' };
    const kenh = this.chatChannel();
    const at = this.clock();
    this.pushChat(kenh, { loai: 'chat', tenNguoiDung: p.name, noiDungChat: raw, kenh, at });
    this.emit('chat', { from: playerId, name: p.name, text: raw, kenh, at, daChe: false }, null);
    return { ok: true, kenh, masked: false };
  }

  pushChat(kenh, msg) {
    const list = kenh === 'game' ? this.chats.game : this.chats.lobby;
    list.push(msg);
    if (list.length > this.cfg.maxChatHistory) list.splice(0, list.length - this.cfg.maxChatHistory);
  }

  // ----- Thao tác của chế độ 1 mà chế độ này không hỗ trợ -----
  submitGuess() { return { ok: false, reason: 'NOT_GUESSING_PHASE' }; }
  createReport() { return { ok: false, reason: 'NOT_SUPPORTED' }; }
  voteReport() { return { ok: false, reason: 'NOT_SUPPORTED' }; }

  // ----- Khôi phục phiên -----
  snapshotFor(playerId) {
    const me = this.players.get(playerId);
    const entry = this.currentEntry();
    const drawerId = this.currentDrawerId();
    const isDrawer = drawerId === playerId; // chỉ người vẽ được nhận lại nháp; người xem không bao giờ thấy quá trình vẽ
    // Khi chơi chỉ người vẽ đầu tiên thấy chủ đề; tới màn kết quả thì cả phòng cùng thấy đáp án.
    const canSeeTopic = playerId === this.topicViewerId || this.phase === LayeredPhase.RESULT;
    return {
      gameMode: 'layered',
      phase: this.phase,
      topic: canSeeTopic && (this.inGame() || this.phase === LayeredPhase.RESULT) ? this.topic : null,
      difficulty: 'normal',
      deadline: this.deadline,
      conLaiMs: Math.max(0, this.deadline - this.clock()),
      players: this.publicPlayers(),
      drawerId,
      turnNo: entry ? entry.index + 1 : 0,
      layered: {
        role: isDrawer ? 'drawer' : 'viewer',
        index: this.currentIndex,
        total: this.order.length,
        order: this.orderView(),
        drawerId,
        drawerName: this.phase === LayeredPhase.DRAWING && entry ? entry.name : '',
        totalMs: this.phase === LayeredPhase.DRAWING ? this.cfg.drawTime * 1000 : 0,
        layerCount: this.layers.length,
        replayDone: this.phase === LayeredPhase.REPLAY && this.replayDone.has(playerId),
        // Toàn bộ canvas đã hoàn thành (các lớp theo thứ tự) — giống hệt gói đầu lượt.
        layers: this.layersView(),
        // Nháp của lượt đang vẽ: CHỈ người vẽ nhận lại để vẽ nối tiếp; người xem luôn nhận rỗng.
        strokes: isDrawer ? this.draft.strokes : [],
        liveStroke: isDrawer ? this.draft.liveStroke : null,
      },
      me: me && {
        score: 0, attempts: 0, solved: false, cooldownUntil: 0, canGuess: false,
        connected: me.connected, left: me.left,
      },
      chats: this.chats[this.inGame() ? 'game' : 'lobby'],
      report: null,
      reportLimit: 0,
      reportsUsed: 0,
      lastResult: this.phase === LayeredPhase.RESULT ? this.lastResult : null,
    };
  }
}

module.exports = { LayeredGame, LayeredPhase, LAYERED_DEFAULTS, LayerStatus };
