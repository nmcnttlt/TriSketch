'use strict';
// ============================================================================
// sequential-game.js — Chế độ 2: VẼ NỐI TIẾP (Exquisite Corpse / tảng băng trôi)
//
// Luật:
//  • Mỗi người vẽ đúng 1 "phần" (section) theo thứ tự ngẫu nhiên, mỗi người 5–15 phút.
//  • Người vẽ phần k chỉ thấy MỘT DẢI HẸP (stripRatio ≈ 18% chiều cao) ở đáy phần k−1,
//    hiện ở mép trên canvas của mình; phần còn lại của bức vẽ trước bị giấu.
//  • Hết giờ hoặc bấm "Xong" → phần đó bị khoá, chuyển lượt sau một nhịp ngắn.
//  • Khi mọi phần xong, server gửi toàn bộ nét vẽ của từng phần để client ghép thành
//    MỘT bức tranh dài (và cho phép tải PNG).
//
// Engine này cài cùng "hợp đồng" (duck typing) với GarticGame để RoomManager dùng chung
// mà không phải sửa logic chế độ 1: players, phase, start, tick, addPlayer, removePlayer,
// markDisconnected/Reconnected, renamePlayer, sendChat, nét vẽ, snapshotFor, returnToLobby...
//
// Server là nguồn sự thật: chỉ người vẽ của lượt hiện tại mới ghi được nét; người đang
// chờ KHÔNG nhận nét vẽ nào và người vẽ chỉ nhận đúng dải đáy đã cắt của phần trước.
// ============================================================================

const { Phase, sanitizeStroke } = require('./gartic-game');
const { pickTopic } = require('./drawing-vocab');

const SEQ_DEFAULTS = Object.freeze({
  drawTime: 120,         // giây / người (host chọn 5–15 phút, bước 2 phút)
  handoffTime: 3,        // giây nghỉ giữa hai người để chuyển lượt
  stripRatio: 0.18,      // 15–20% chiều cao canvas
  minPlayers: 3,
  maxPlayers: 10,
  maxChatLength: 200,
  maxChatHistory: 120,
  maxStrokes: 3000,
  maxStrokePoints: 4000,
  maxSectionPoints: 60000, // trần tổng số điểm của một phần → giới hạn kích thước gói kết quả
});

/** Tỉ lệ rộng / cao của canvas mỗi phần — khớp bảng vẽ (iframe) đang dùng 4:3. */
const CANVAS_ASPECT = 4 / 3;

const SectionStatus = Object.freeze({
  PENDING: 'pending',   // chưa tới lượt
  DRAWING: 'drawing',   // đang vẽ
  DONE: 'done',         // đã khoá
  SKIPPED: 'skipped',   // mất kết nối / rời phòng trước lượt của mình
});

const round4 = (n) => Math.round(n * 10000) / 10000;

function shuffle(arr, rng) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------------------------------------------------------------------------
// Cắt dải đáy — chỉ phần nét nằm trong dải mới được rời khỏi server.
// ---------------------------------------------------------------------------
/**
 * Cắt một nét thành các đoạn nằm trong vùng y >= bandStart (nội suy tại biên).
 * Trả về mảng nét mới (id có hậu tố) — có thể rỗng nếu nét nằm hoàn toàn phía trên.
 */
function clipStrokeToBand(stroke, bandStart) {
  const pieces = [];
  let run = [];
  const pts = stroke.points;
  const flush = () => {
    if (run.length) {
      pieces.push({ ...stroke, id: `${stroke.id}~${pieces.length}`, points: run });
      run = [];
    }
  };
  const crossing = (a, b) => {
    const t = (bandStart - a.y) / (b.y - a.y);
    return { x: round4(a.x + (b.x - a.x) * t), y: round4(bandStart) };
  };
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (p.y >= bandStart) {
      if (!run.length && i > 0 && pts[i - 1].y < bandStart) run.push(crossing(pts[i - 1], p));
      run.push({ x: round4(p.x), y: round4(p.y) });
    } else if (run.length) {
      run.push(crossing(pts[i - 1], p));
      flush();
    }
  }
  flush();
  return pieces;
}

/**
 * Các nét của một phần nằm trong dải đáy [1 − ratio, 1].
 * Nới biên thêm nửa bề dày nét để nét dày sát biên không bị mất phần râu.
 * Toạ độ giữ nguyên hệ của phần trước; client tự dịch xuống mép trên canvas của mình.
 */
function bottomStripStrokes(strokes, ratio) {
  const base = 1 - ratio;
  const out = [];
  for (const s of strokes) {
    const margin = (s.size / 2) * CANVAS_ASPECT; // size chuẩn hoá theo chiều rộng → đổi sang đơn vị chiều cao
    out.push(...clipStrokeToBand(s, base - margin));
  }
  return out;
}

// ---------------------------------------------------------------------------
class SequentialGame {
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
    this.cfg = { ...SEQ_DEFAULTS, ...config };
    this.clock = clock;
    this.rng = rng;
    this.getHostId = getHostId;
    this.onPlayerRemoved = onPlayerRemoved;

    this.players = new Map();
    this.phase = Phase.LOBBY;
    this.chats = { lobby: [], game: [] };
    this.strokeSeq = 0;
    // RoomManager đọc hai trường này khi dựng thông tin phòng; chế độ 2 không có tố cáo.
    this.reportLimit = 0;
    this.reportsUsed = 0;
    this.resetGameState();
  }

  resetGameState() {
    this.sections = [];
    this.turnIndex = -1;
    this.deadline = 0;
    this.lastResult = null;
    this.topic = null;            // chủ đề từ vựng của ván: { word, category, hints } — chỉ người vẽ đầu tiên thấy khi chơi
    this.topicViewerId = null;    // người vẽ phần 0 — người duy nhất nhận chủ đề trong lúc chơi
    this.chats.game = [];
    for (const p of this.players.values()) p.score = 0;
  }

  setConfig(partial) {
    if (this.phase !== Phase.LOBBY) return false;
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
    const sec = this.currentSection();
    if (sec && sec.playerId === id && sec.liveStroke) this.finalizeLiveStroke(sec);
    this.emit('player_connection', {
      id, name: p.name, connected: false, kenh: this.chatChannel(), players: this.publicPlayers(),
    }, null);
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

    const sec = this.currentSection();
    if (this.phase === Phase.DRAWING && sec && sec.playerId === id) {
      this.endSection('drawer_left'); // có thể tự kết thúc cả trận
      if (this.phase === Phase.GAME_END) return;
    }
    if (this.activePlayers().length < this.cfg.minPlayers) this.endGame('not_enough_players');
  }

  renamePlayer(id, newName, note = '') {
    const p = this.players.get(id);
    if (!p || p.left) return false;
    const oldName = p.name;
    p.name = String(newName).slice(0, 30) || oldName;
    for (const s of this.sections) if (s.playerId === id) s.name = p.name;
    this.emit('player_renamed', {
      id, oldName, name: p.name, note, kenh: this.chatChannel(), players: this.publicPlayers(),
    }, null);
    return true;
  }

  activePlayers() { return [...this.players.values()].filter(p => !p.left); }
  connectedPlayers() { return [...this.players.values()].filter(p => !p.left && p.connected); }
  inGame() { return this.phase !== Phase.LOBBY && this.phase !== Phase.GAME_END; }
  chatChannel() { return this.inGame() ? 'game' : 'lobby'; }

  publicPlayers() {
    const hostId = this.getHostId();
    const cur = this.phase === Phase.DRAWING ? this.currentSection() : null;
    return [...this.players.values()].map(({ id, name, score, connected, left, violations }) => {
      const idx = this.sections.findIndex(s => s.playerId === id);
      const sec = idx >= 0 ? this.sections[idx] : null;
      return {
        id, name, score, connected, left,
        isHost: id === hostId,
        isDrawer: !!cur && cur.playerId === id,
        solved: false,
        hasDrawn: !!sec && sec.status === SectionStatus.DONE,
        violations,
        reportedThisTurn: false,
        // Riêng chế độ 2: thứ tự (1-based) và trạng thái phần vẽ của người này.
        seqOrder: idx >= 0 ? idx + 1 : null,
        seqStatus: sec ? sec.status : null,
      };
    });
  }

  // ----- Vòng đời trận -----
  start() {
    if (this.phase !== Phase.LOBBY && this.phase !== Phase.GAME_END) return false;
    const active = this.connectedPlayers();
    if (active.length < this.cfg.minPlayers || active.length > this.cfg.maxPlayers) return false;
    // Giữ chỗ người đang mất kết nối trong 30 giây; chỉ xoá người đã rời hẳn.
    for (const [id, p] of this.players) if (p.left) this.players.delete(id);

    this.resetGameState();
    this.chats = { lobby: this.chats.lobby, game: [] };
    const order = shuffle(this.connectedPlayers().map(p => p.id), this.rng);
    this.sections = order.map((playerId, index) => ({
      index,
      playerId,
      name: this.players.get(playerId).name,
      status: SectionStatus.PENDING,
      strokes: [],
      undone: [],
      liveStroke: null,
      points: 0,
      endReason: null,
    }));
    // Chọn chủ đề SAU khi xáo thứ tự để dãy số ngẫu nhiên của thứ tự vẽ không đổi.
    this.topic = pickTopic('sequential', this.rng, this.lastTopicWord, this.topicPool);
    this.lastTopicWord = this.topic ? this.topic.word : null;
    this.topicViewerId = this.sections.length ? this.sections[0].playerId : null;

    this.emit('game_started', { rounds: 1, players: this.publicPlayers(), reportLimit: 0, topic: this.topic }, null);
    this.emit('chat_cleared', { kenh: 'game' }, null);
    this.beginTurn(0);
    return true;
  }

  returnToLobby() {
    if (this.phase !== Phase.GAME_END && this.phase !== Phase.LOBBY) return false;
    // Người đang trong 30 giây giữ chỗ vẫn được giữ lại khi về phòng chờ.
    for (const [id, p] of this.players) if (p.left) this.players.delete(id);
    this.resetGameState();
    this.phase = Phase.LOBBY;
    this.chats = { lobby: [], game: [] };
    this.emit('lobby_reset', { players: this.publicPlayers() }, null);
    this.emit('chat_cleared', { kenh: 'lobby' }, null);
    return true;
  }

  currentSection() { return this.turnIndex >= 0 ? this.sections[this.turnIndex] || null : null; }

  /** Phần kế tiếp còn người chơi trực tuyến; các phần bị bỏ qua được đánh dấu SKIPPED. */
  findNextIndex(from) {
    for (let i = from; i < this.sections.length; i += 1) {
      const s = this.sections[i];
      const p = this.players.get(s.playerId);
      if (p && !p.left && p.connected) return i;
      s.status = SectionStatus.SKIPPED;
    }
    return -1;
  }

  beginTurn(index) {
    const sec = this.sections[index];
    this.turnIndex = index;
    sec.status = SectionStatus.DRAWING;
    this.phase = Phase.DRAWING;
    this.deadline = this.clock() + this.cfg.drawTime * 1000;
    this.emit('seq_turn_started', {
      index,
      topic: this.topic,
      topicViewerId: this.topicViewerId,
      total: this.sections.length,
      drawerId: sec.playerId,
      drawerName: sec.name,
      order: this.orderView(),
      stripRatio: this.cfg.stripRatio,
      strip: this.stripFor(index), // chỉ người vẽ + người đã vẽ xong nhận dải này (emitter lọc)
      deadline: this.deadline,
      totalMs: this.cfg.drawTime * 1000,
      audience: this.audience(),
      players: this.publicPlayers(),
    }, null);
  }

  /** Kết thúc phần hiện tại (hết giờ / bấm Xong / người vẽ rời phòng). */
  endSection(reason) {
    const sec = this.currentSection();
    if (!sec || this.phase !== Phase.DRAWING) return false;
    this.finalizeLiveStroke(sec);
    sec.status = SectionStatus.DONE;
    sec.endReason = reason;

    const next = this.findNextIndex(this.turnIndex + 1);
    if (next === -1) {
      this.emit('seq_turn_ended', this.turnEndedPayload(sec, reason, null), null);
      this.endGame('completed');
      return true;
    }
    this.phase = Phase.TURN_END;
    this.deadline = this.clock() + this.cfg.handoffTime * 1000;
    this.emit('seq_turn_ended', this.turnEndedPayload(sec, reason, this.sections[next]), null);
    return true;
  }

  turnEndedPayload(sec, reason, nextSec) {
    return {
      index: sec.index,
      reason,
      drawerId: sec.playerId,
      drawerName: sec.name,
      nextDrawerId: nextSec ? nextSec.playerId : null,
      nextDrawerName: nextSec ? nextSec.name : null,
      deadline: this.deadline,
      order: this.orderView(),
      players: this.publicPlayers(),
    };
  }

  /** Người vẽ bấm "Xong" — chỉ người đang tới lượt mới được phép. */
  finishTurn(playerId) {
    const sec = this.currentSection();
    if (this.phase !== Phase.DRAWING || !sec || sec.playerId !== playerId) return false;
    return this.endSection('finished');
  }

  endGame(reason) {
    if (this.phase === Phase.GAME_END) return;
    const cur = this.currentSection();
    if (cur) this.finalizeLiveStroke(cur);
    this.phase = Phase.GAME_END;
    this.deadline = 0;
    for (const s of this.sections) if (s.status === SectionStatus.DRAWING) { s.status = SectionStatus.DONE; s.endReason = reason; }

    const drawn = this.sections.filter(s => s.status === SectionStatus.DONE);
    this.lastResult = {
      reason,
      topic: this.topic,
      artwork: {
        stripRatio: this.cfg.stripRatio,
        aspect: CANVAS_ASPECT,
        sections: drawn.map((s, i) => ({ index: i, playerId: s.playerId, name: s.name, strokes: s.strokes })),
      },
      contributors: drawn.map((s, i) => ({ index: i + 1, id: s.playerId, name: s.name })),
    };
    this.emit('seq_game_ended', { ...this.lastResult, players: this.publicPlayers() }, null);
  }

  tick() {
    const now = this.clock();
    if (this.phase === Phase.DRAWING) {
      if (now >= this.deadline) this.endSection('timeout');
    } else if (this.phase === Phase.TURN_END) {
      if (now >= this.deadline) {
        // Tính lại người kế tiếp: có thể ai đó đã rời / mất kết nối trong lúc chuyển lượt.
        const next = this.findNextIndex(this.turnIndex + 1);
        if (next === -1) this.endGame('completed');
        else this.beginTurn(next);
      }
    }
  }

  // ----- Ai được thấy gì -----
  /** 'drawer' | 'watcher' (đã vẽ xong, được xem trực tiếp) | 'waiting' (chưa tới lượt, không thấy gì). */
  roleOf(playerId) {
    if (this.phase !== Phase.DRAWING && this.phase !== Phase.TURN_END) return 'none';
    const idx = this.sections.findIndex(s => s.playerId === playerId);
    if (idx < 0) return 'waiting';
    const sec = this.sections[idx];
    if (this.phase === Phase.DRAWING && idx === this.turnIndex) return 'drawer';
    if (sec.status === SectionStatus.DONE) return 'watcher';
    return 'waiting';
  }

  /** Id những người được nhận nét vẽ trực tiếp của phần hiện tại. */
  audience() {
    return this.sections
      .filter(s => {
        const p = this.players.get(s.playerId);
        const r = this.roleOf(s.playerId);
        return p && !p.left && (r === 'drawer' || r === 'watcher');
      })
      .map(s => s.playerId);
  }

  orderView() {
    return this.sections.map(s => ({ id: s.playerId, name: s.name, status: s.status }));
  }

  /** Dải đáy (đã cắt) của phần liền trước đã vẽ xong; null cho người đầu tiên. */
  stripFor(index) {
    let prev = null;
    for (let j = index - 1; j >= 0; j -= 1) {
      if (this.sections[j].status === SectionStatus.DONE) { prev = this.sections[j]; break; }
    }
    if (!prev) return null;
    return { ratio: this.cfg.stripRatio, from: 1 - this.cfg.stripRatio, strokes: bottomStripStrokes(prev.strokes, this.cfg.stripRatio) };
  }

  // ----- Nét vẽ (chỉ người vẽ của lượt hiện tại, pha DRAWING) -----
  drawerSection(playerId) {
    const sec = this.currentSection();
    return this.phase === Phase.DRAWING && sec && sec.playerId === playerId ? sec : null;
  }

  beginStroke(playerId, raw) {
    const sec = this.drawerSection(playerId);
    if (!sec) return false;
    this.finalizeLiveStroke(sec); // nét cũ chưa kịp 'end' → chốt trước khi mở nét mới
    if (sec.strokes.length >= this.cfg.maxStrokes || sec.points >= this.cfg.maxSectionPoints) return false;
    const s = sanitizeStroke(raw, () => `stroke-${++this.strokeSeq}`);
    if (!s) return false;
    s.points = s.points.map(p => ({ x: round4(p.x), y: round4(p.y) }));
    sec.points += s.points.length;
    sec.liveStroke = s;
    this.emit('draw:start', { stroke: s, from: playerId, audience: this.audience() }, null);
    return true;
  }

  appendStrokePoints(playerId, strokeId, points) {
    const sec = this.drawerSection(playerId);
    if (!sec) return false;
    const live = sec.liveStroke;
    if (!live || live.id !== strokeId || !Array.isArray(points) || points.length === 0) return false;
    const added = [];
    for (const p of points) {
      if (live.points.length >= this.cfg.maxStrokePoints || sec.points >= this.cfg.maxSectionPoints) break;
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      if (p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1) continue;
      const point = { x: round4(p.x), y: round4(p.y) };
      live.points.push(point);
      added.push(point);
      sec.points += 1;
    }
    if (!added.length) return false;
    this.emit('draw:points', { id: live.id, points: added, from: playerId, audience: this.audience() }, null);
    return true;
  }

  endStroke(playerId, strokeId) {
    const sec = this.drawerSection(playerId);
    if (!sec) return false;
    const live = sec.liveStroke;
    if (!live || (strokeId && live.id !== strokeId)) return false;
    sec.liveStroke = null;
    sec.strokes.push(live);
    sec.undone = [];
    this.emit('draw:end', { id: live.id, from: playerId, audience: this.audience() }, null);
    return true;
  }

  finalizeLiveStroke(sec) {
    if (!sec || !sec.liveStroke) return;
    const live = sec.liveStroke;
    sec.liveStroke = null;
    sec.strokes.push(live);
    sec.undone = [];
    this.emit('draw:end', { id: live.id, audience: this.audience() }, null);
  }

  undoStroke(playerId) {
    const sec = this.drawerSection(playerId);
    if (!sec) return false;
    this.finalizeLiveStroke(sec);
    const s = sec.strokes.pop();
    if (!s) return false;
    sec.undone.push(s);
    this.emit('draw:undo', { id: s.id, from: playerId, audience: this.audience() }, null);
    return true;
  }

  redoStroke(playerId) {
    const sec = this.drawerSection(playerId);
    if (!sec) return false;
    const s = sec.undone.pop();
    if (!s || sec.strokes.length >= this.cfg.maxStrokes) return false;
    sec.strokes.push(s);
    this.emit('draw:redo', { stroke: s, from: playerId, audience: this.audience() }, null);
    return true;
  }

  clearCanvas(playerId) {
    const sec = this.drawerSection(playerId);
    if (!sec) return false;
    sec.strokes = [];
    sec.undone = [];
    sec.liveStroke = null;
    sec.points = 0;
    this.emit('canvas_cleared', { from: playerId, audience: this.audience() }, null);
    return true;
  }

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

  // ----- Các thao tác của chế độ 1 mà chế độ này không hỗ trợ -----
  submitGuess() { return { ok: false, reason: 'NOT_GUESSING_PHASE' }; }
  createReport() { return { ok: false, reason: 'NOT_SUPPORTED' }; }
  voteReport() { return { ok: false, reason: 'NOT_SUPPORTED' }; }
  setCursor() { return false; }

  // ----- Khôi phục phiên -----
  snapshotFor(playerId) {
    const me = this.players.get(playerId);
    const sec = this.currentSection();
    const role = this.roleOf(playerId);
    const sees = role === 'drawer' || role === 'watcher';
    const nextIdx = this.phase === Phase.TURN_END ? this.findNextIndexReadonly(this.turnIndex + 1) : -1;
    // Khi chơi chỉ người vẽ đầu tiên thấy chủ đề; tới màn kết quả thì cả phòng cùng thấy đáp án.
    const canSeeTopic = playerId === this.topicViewerId || this.phase === Phase.GAME_END;
    return {
      gameMode: 'sequential',
      phase: this.phase,
      topic: canSeeTopic && (this.inGame() || this.phase === Phase.GAME_END) ? this.topic : null,
      difficulty: 'normal',
      deadline: this.deadline,
      conLaiMs: Math.max(0, this.deadline - this.clock()),
      players: this.publicPlayers(),
      drawerId: this.phase === Phase.DRAWING && sec ? sec.playerId : null,
      turnNo: sec ? sec.index + 1 : 0,
      seq: {
        role,
        index: sec ? sec.index : -1,
        total: this.sections.length,
        stripRatio: this.cfg.stripRatio,
        totalMs: this.cfg.drawTime * 1000,
        order: this.orderView(),
        drawerId: this.phase === Phase.DRAWING && sec ? sec.playerId : null,
        drawerName: sec ? sec.name : '',
        nextDrawerId: nextIdx >= 0 ? this.sections[nextIdx].playerId : null,
        nextDrawerName: nextIdx >= 0 ? this.sections[nextIdx].name : null,
        strip: sees && this.phase === Phase.DRAWING && sec ? this.stripFor(sec.index) : null,
        strokes: sees && sec ? sec.strokes : [],
        liveStroke: sees && sec ? sec.liveStroke : null,
      },
      me: me && {
        score: 0, attempts: 0, solved: false, cooldownUntil: 0, canGuess: false,
        connected: me.connected, left: me.left,
      },
      chats: this.chats[this.inGame() ? 'game' : 'lobby'],
      report: null,
      reportLimit: 0,
      reportsUsed: 0,
      lastResult: this.phase === Phase.GAME_END ? this.lastResult : null,
    };
  }

  /** Như findNextIndex nhưng không sửa trạng thái (dùng khi chỉ đọc cho snapshot). */
  findNextIndexReadonly(from) {
    for (let i = from; i < this.sections.length; i += 1) {
      const p = this.players.get(this.sections[i].playerId);
      if (p && !p.left && p.connected) return i;
    }
    return -1;
  }
}

module.exports = {
  SequentialGame, SEQ_DEFAULTS, SectionStatus, CANVAS_ASPECT,
  clipStrokeToBand, bottomStripStrokes,
};
