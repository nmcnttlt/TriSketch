'use strict';
// socket-server.js — Nối RoomManager (logic game) với Socket.IO.
// Server là nguồn sự thật duy nhất: client không tự quyết định quyền vẽ, đáp án hay điểm số.

const { RoomManager, buildTutorial, ROOM_LIMITS } = require('./gartic-room');
const { WORDS } = require('./words');
const { REPORT_REASONS } = require('./gartic-game');

const ERROR_TEXT = {
  INVALID_NAME: 'Bạn hãy nhập tên trước nhé!',
  INVALID_ID: 'Mã phòng phải gồm đúng 6 chữ số.',
  INVALID_TIME: 'Thời gian vẽ không hợp lệ (Vẽ & Đoán: 1–6 phút; Vẽ nối tiếp và Vẽ chồng lớp: 5–15 phút mỗi người, bước 2 phút).',
  INVALID_PLAYER_LIMIT: 'Số người phải từ 3 đến 10 (và không nhỏ hơn số người đang trong phòng).',
  INVALID_DIFFICULTY: 'Độ khó không hợp lệ (chỉ có Thường hoặc Khó).',
  INVALID_MODE: 'Chế độ chơi không hợp lệ.',
  MODE_NOT_READY: 'Chế độ này đang được phát triển nên chưa thể bắt đầu trận. Bạn có thể quay lại và chọn chế độ khác.',
  MODE_LOCKED: 'Không thể đổi chế độ chơi của phòng đã tạo.',
  NOT_SUPPORTED: 'Chế độ chơi này không hỗ trợ thao tác đó.',
  NOT_YOUR_TURN: 'Chưa đến lượt vẽ của bạn.',
  ALREADY_IN_ROOM: 'Bạn đang ở trong một phòng rồi.',
  ROOM_NOT_FOUND: 'Không tìm thấy phòng này.',
  ROOM_FULL: 'Phòng đã đủ người.',
  ROOM_IN_PROGRESS: 'Phòng đã bắt đầu chơi, không thể vào lúc này.',
  NAME_TAKEN: 'Tên này đã có người dùng, hãy chọn tên khác.',
  NOT_IN_ROOM: 'Bạn chưa ở trong phòng nào.',
  NOT_HOST: 'Chỉ chủ phòng mới làm được việc này.',
  NOT_ENOUGH_PLAYERS: 'Cần ít nhất 3 người để bắt đầu.',
  TOO_MANY_PLAYERS: 'Phòng đã vượt quá số người tối đa.',
  ALREADY_STARTED: 'Trận đấu đã bắt đầu rồi.',
  NOT_AT_RESULTS: 'Chưa ở màn hình tổng kết.',
  NOT_ENOUGH_STAYS: 'Cần ít nhất 3 người xác nhận ở lại phòng để mở ván mới (bạn đã được tính +1).',
  NOT_REPLAY_PHASE: 'Hiện không ở pha xem lại.',
  CANNOT_START: 'Không thể bắt đầu trận đấu.',
  SESSION_NOT_FOUND: 'Không tìm thấy phiên chơi để khôi phục.',
  NOT_IN_GAME: 'Chỉ có thể tố cáo trong lúc chơi.',
  INVALID_TARGET: 'Người bị tố cáo không hợp lệ.',
  INVALID_REASON: 'Lý do tố cáo không hợp lệ.',
  REPORT_LIMIT: 'Phòng đã dùng hết số lượt tố cáo của trận này.',
  VOTE_ACTIVE: 'Đang có một cuộc bình chọn khác.',
  ALREADY_REPORTED_THIS_TURN: 'Mỗi người chỉ được tố cáo 1 lần trong một lượt.',
  NOT_ENOUGH_VOTERS: 'Không đủ người để bình chọn.',
  NO_VOTE: 'Cuộc bình chọn không còn tồn tại.',
  NOT_ELIGIBLE: 'Bạn không được bỏ phiếu trong cuộc bình chọn này.',
  ALREADY_VOTED: 'Bạn đã bỏ phiếu rồi.',
  NO_PLAYER: 'Không tìm thấy người chơi.',
  NOT_GUESSING_PHASE: 'Chưa đến lúc đoán.',
  IS_DRAWER: 'Bạn là người vẽ, không thể đoán.',
  ALREADY_SOLVED: 'Bạn đã đoán đúng rồi.',
  COOLDOWN: 'Bạn vừa đoán sai, chờ một chút rồi thử lại.',
  INVALID_TEXT: 'Nội dung không hợp lệ.',
};
const errorOf = (code) => ({ ok: false, ma: code, thongBao: ERROR_TEXT[code] || 'Có lỗi xảy ra.' });

// Snapshot từ engine dùng nhãn tiếng Anh (name/score...) — phải đổi về nhãn view
// giống các sự kiện, nếu không client khôi phục phiên sẽ hiển thị "undefined".
const viewSnapshot = (snap) => {
  if (!snap) return snap;
  const out = { ...snap, players: Array.isArray(snap.players) ? viewPlayers(snap.players) : snap.players };
  // Chủ đề từ vựng (chế độ Vẽ nối tiếp / Vẽ chồng lớp): đổi về nhãn view giống các sự kiện.
  if (snap.topic !== undefined) out.chuDe = viewTopic(snap.topic);
  if (snap.lastResult && snap.lastResult.topic !== undefined) out.lastResult = { ...snap.lastResult, chuDe: viewTopic(snap.lastResult.topic) };
  return out;
};

// ----- View model gửi cho client -----
const viewPlayer = (p) => ({
  id: p.id, ten: p.name, diem: p.score,
  laChuPhong: p.isHost, laNguoiVe: p.isDrawer, daDoanDung: p.solved, daVe: p.hasDrawn,
  ngatKetNoi: !p.connected, daRoi: p.left,
  viPham: p.violations, daToCaoLuotNay: p.reportedThisTurn,
  // Chỉ có ở chế độ Vẽ nối tiếp: thứ tự (1-based) và trạng thái phần vẽ (pending|drawing|done|skipped).
  thuTu: p.seqOrder ?? null, trangThaiVe: p.seqStatus ?? null,
});
const viewPlayers = (list) => list.map(viewPlayer);
// Chủ đề từ vựng của chế độ Vẽ nối tiếp / Vẽ chồng lớp (công khai cho cả phòng); null nếu không có.
const viewTopic = (t) => (t ? { tu: t.word, nhom: t.category, goiY: Array.isArray(t.hints) ? t.hints : [] } : null);
const viewRoom = (r) => ({
  idPhong: r.id, chuPhongId: r.hostId, thoiGianPhut: r.drawMinutes,
  soNguoiToiDa: r.maxPlayers, soNguoiToiThieu: r.minPlayers, soNguoiHienTai: r.playerCount,
  doKho: r.difficulty, // 'normal' | 'hard' — chế độ đèn pin cho người đoán
  gameMode: r.gameMode, // 'draw-guess' | 'sequential' | 'layered' — cố định từ lúc tạo phòng
  gioiHanToCao: r.reportLimit, soToCaoDaDung: r.reportsUsed,
});

function makeEmitter(io, clock = Date.now) {
  const remaining = (deadline) => Math.max(0, deadline - clock());
  const sys = (roomId, text, kenh = 'game') =>
    io.to(roomId).emit('tin_nhan_tu_server', { loai: 'he_thong', noiDungChat: text, kenh });
  const sendPlayers = (roomId, list) => io.to(roomId).emit('cap_nhat_danh_sach_nguoi_choi', viewPlayers(list));
  const fmt = (n) => (n > 0 ? `+${n}` : `${n}`);
  // Chế độ 1: gửi cả phòng trừ người vẽ. Chế độ nối tiếp: payload mang `audience` (danh sách id)
  // — người chưa tới lượt KHÔNG nhận nét vẽ nào, nên bức tranh không bị lộ trước khi hoàn thành.
  const toViewers = (roomId, p, event, payload) => {
    if (Array.isArray(p.audience)) {
      for (const id of p.audience) if (id !== p.from) io.to(id).emit(event, payload);
    } else {
      io.to(roomId).except(p.from).emit(event, payload);
    }
  };

  return function emit(roomId, event, p, to) {
    switch (event) {
      case 'player_joined':
        sendPlayers(roomId, p.players);
        sys(roomId, `👋 ${p.name} đã vào phòng.`, 'lobby');
        // Tín hiệu nhẹ để client phát âm thanh (người vừa vào chưa join room socket nên không nhận).
        io.to(roomId).emit('nguoi_choi_vao', { id: p.id, ten: p.name });
        break;
      case 'player_left':
        sendPlayers(roomId, p.players);
        sys(roomId, `🚪 ${p.name} đã rời phòng.${p.scoreZero ? ' Điểm của người này được tính là 0.' : ''}`, p.kenh || 'game');
        io.to(roomId).emit('nguoi_choi_roi', { id: p.id, ten: p.name });
        break;
      case 'player_connection':
        sendPlayers(roomId, p.players);
        sys(roomId, p.connected
          ? `🔄 ${p.name} đã kết nối lại.`
          : `📡 ${p.name} mất kết nối — giữ chỗ ${Math.round(ROOM_LIMITS.RECONNECT_GRACE_MS / 1000)} giây.`, p.kenh || 'game');
        break;
      case 'player_renamed':
        sendPlayers(roomId, p.players);
        sys(roomId, p.note ? `ℹ️ ${p.note}. “${p.oldName}” giờ hiển thị là “${p.name}”.` : `ℹ️ “${p.oldName}” giờ hiển thị là “${p.name}”.`, p.kenh || 'lobby');
        break;
      case 'host_changed':
        sendPlayers(roomId, p.players);
        sys(roomId, `👑 ${p.hostName} là chủ phòng mới.`, p.kenh || 'lobby');
        io.to(roomId).emit('chu_phong_moi', { chuPhongId: p.hostId, ten: p.hostName });
        break;
      case 'game_started':
      case 'scores_updated':
        sendPlayers(roomId, p.players);
        if (event === 'game_started') io.to(roomId).emit('bat_dau_tran', { reportLimit: p.reportLimit });
        break;
      case 'settings_updated':
        io.to(roomId).emit('phong_cap_nhat', viewRoom(p.room));
        break;
      case 'chat_cleared':
        io.to(roomId).emit('xoa_lich_su_chat', { kenh: p.kenh });
        break;

      case 'drawing_started': {
        const drawer = p.players.find(x => x.id === p.drawerId);
        io.to(roomId).emit('draw:clear');
        for (const pl of p.players) {
          if (!pl.connected) continue;
          io.to(pl.id).emit('chuyen_luot_ve', {
            vaiTro: pl.id === p.drawerId ? 'nguoi_ve' : 'nguoi_doan',
            tenNguoiVe: drawer ? drawer.name : '',
            goiY: p.hint,
            luot: p.turnNo,
            conLaiMs: remaining(p.deadline),
            conLaiVeMs: remaining(p.drawDeadline),
            doDaiTu: p.wordLength,
            doKho: p.difficulty, // client dùng để bật/tắt đèn pin cho người đoán
          });
        }
        sendPlayers(roomId, p.players);
        break;
      }
      case 'word_assigned':
        io.to(to).emit('tu_khoa', { tuKhoa: p.word });
        break;
      case 'hint':
        io.to(roomId).emit('goi_y_tu_khoa', {
          goiY: p.hint, viTri: p.viTri, chuCai: p.chuCai, soGoiY: p.soGoiY, toiDaGoiY: p.toiDaGoiY,
        });
        break;
      case 'final_guess_started':
        io.to(roomId).emit('doan_cuoi', { goiY: p.hint, conLaiMs: remaining(p.deadline) });
        sys(roomId, '⏰ Hết giờ vẽ! Canvas đã khoá — mọi người có thêm 60 giây để đoán nốt.');
        break;

      // Đồng bộ nét vẽ trực tiếp trong lúc kéo chuột.
      case 'draw:start':
        toViewers(roomId, p, 'draw:stroke-start', p.stroke);
        break;
      case 'draw:points':
        toViewers(roomId, p, 'draw:stroke-points', { id: p.id, points: p.points });
        break;
      case 'draw:end':
        toViewers(roomId, p, 'draw:stroke-end', { id: p.id });
        break;
      case 'draw:undo':
        toViewers(roomId, p, 'draw:undo', { id: p.id });
        break;
      case 'draw:redo':
        toViewers(roomId, p, 'draw:redo', { stroke: p.stroke });
        break;
      case 'draw:cursor':
        io.to(roomId).except(p.from).emit('draw:cursor', { x: p.x, y: p.y });
        break;
      case 'canvas_cleared':
        // Chế độ 1–2: không payload (xoá cả canvas). Chế độ 3: { scope: 'draft' } — chỉ xoá nháp của lượt.
        toViewers(roomId, p, 'draw:clear', p.scope ? { scope: p.scope } : undefined);
        break;

      // ----- Chế độ 2: Vẽ nối tiếp -----
      case 'seq_turn_started': {
        const viewers = new Set(p.audience);
        for (const pl of p.players) {
          if (!pl.connected) continue;
          const role = pl.id === p.drawerId ? 'drawer' : viewers.has(pl.id) ? 'watcher' : 'waiting';
          io.to(pl.id).emit('seq:turn_started', {
            vaiTro: role,
            index: p.index, total: p.total,
            // Chủ đề là bí mật trong lúc chơi: chỉ người vẽ đầu tiên nhận được.
            chuDe: pl.id === p.topicViewerId ? viewTopic(p.topic) : null,
            drawerId: p.drawerId, drawerName: p.drawerName,
            order: p.order,
            stripRatio: p.stripRatio,
            // Dải đáy chỉ gửi cho người vẽ + người đã vẽ xong; người chờ không nhận gì.
            strip: role === 'waiting' ? null : p.strip,
            conLaiMs: remaining(p.deadline), totalMs: p.totalMs,
          });
        }
        sendPlayers(roomId, p.players);
        sys(roomId, `✏️ Đến lượt ${p.drawerName} vẽ (phần ${p.index + 1}/${p.total}).`);
        break;
      }
      case 'seq_turn_ended': {
        const why = { timeout: 'Hết giờ!', finished: 'Đã bấm Xong.', drawer_left: 'Người vẽ đã rời phòng.' }[p.reason] || '';
        io.to(roomId).emit('seq:turn_ended', {
          index: p.index, lyDo: p.reason, drawerId: p.drawerId, drawerName: p.drawerName,
          nextDrawerId: p.nextDrawerId, nextDrawerName: p.nextDrawerName,
          conLaiMs: p.nextDrawerId ? remaining(p.deadline) : 0, order: p.order,
        });
        sys(roomId, `🔒 Phần của ${p.drawerName} đã khoá. ${why}`.trim());
        sendPlayers(roomId, p.players);
        break;
      }
      case 'seq_game_ended':
        io.to(roomId).emit('seq:game_ended', { lyDo: p.reason, chuDe: viewTopic(p.topic), artwork: p.artwork, contributors: p.contributors });
        sendPlayers(roomId, p.players);
        sys(roomId, '🖼️ Cả nhóm đã vẽ xong — bức tranh hoàn chỉnh đã sẵn sàng!');
        break;

      // ----- Chế độ 3: Vẽ chồng lớp (nét vẽ được giữ kín tới lúc xem lại; phát lại do client, server chờ layered:replay_done) -----
      case 'layered_turn_started':
        // Mỗi người nhận vai trò riêng + TOÀN BỘ canvas đã hoàn thành (các lớp theo thứ tự).
        // Người vẽ chỉ có quyền ghi nét; người còn lại KHÔNG nhận nét nào cho tới pha xem lại (server kiểm tra lại mỗi nét).
        for (const pl of p.players) {
          if (!pl.connected) continue;
          io.to(pl.id).emit('layered:turn_started', {
            vaiTro: pl.id === p.drawerId ? 'drawer' : 'viewer',
            index: p.index, total: p.total,
            // Chủ đề là bí mật trong lúc chơi: chỉ người vẽ đầu tiên nhận được.
            chuDe: pl.id === p.topicViewerId ? viewTopic(p.topic) : null,
            drawerId: p.drawerId, drawerName: p.drawerName,
            order: p.order,
            layers: p.layers,
            conLaiMs: remaining(p.deadline), totalMs: p.totalMs,
          });
        }
        sendPlayers(roomId, p.players);
        sys(roomId, `🗂️ Đến lượt ${p.drawerName} vẽ lớp ${p.index + 1}/${p.total}.`);
        break;
      case 'layered_turn_ended': {
        // Chỉ là thông báo "lớp đã lưu" — KHÔNG có pha nghỉ: layered:turn_started / layered:replay_started tới ngay sau đó.
        const why = { timeout: 'Hết giờ!', finished: 'Đã bấm Xong.', drawer_left: 'Người vẽ đã rời phòng.' }[p.reason] || '';
        io.to(roomId).emit('layered:turn_ended', {
          index: p.index, lyDo: p.reason, drawerId: p.drawerId, drawerName: p.drawerName,
          soLop: p.layerCount, order: p.order,
        });
        sys(roomId, `🔒 Lớp của ${p.drawerName} đã được lưu. ${why}`.trim());
        sendPlayers(roomId, p.players);
        break;
      }
      case 'layered_replay_started':
        io.to(roomId).emit('layered:replay_started', {
          // Chưa lộ chủ đề ở pha xem lại; màn kết quả mới công bố cho cả phòng.
          chuDe: null,
          layers: p.layers, order: p.order, conLaiMs: remaining(p.deadline), totalMs: p.totalMs,
        });
        sendPlayers(roomId, p.players);
        sys(roomId, '▶️ Tất cả các lớp đã vẽ xong — bắt đầu xem lại!');
        break;
      case 'layered_stroke_rejected':
        // Chỉ người vẽ nhận: nét bị server từ chối (đầy lớp / quá nhanh) để client báo cho họ biết.
        io.to(to).emit('layered:stroke_rejected', { lyDo: p.reason });
        break;
      case 'layered_game_ended':
        io.to(roomId).emit('layered:game_ended', { lyDo: p.reason, chuDe: viewTopic(p.topic), layers: p.layers, contributors: p.contributors, order: p.order });
        sendPlayers(roomId, p.players);
        sys(roomId, '🏁 Trận Vẽ chồng lớp đã kết thúc.');
        break;

      case 'chat':
        io.to(roomId).emit('tin_nhan_tu_server', {
          loai: 'chat', tenNguoiDung: p.name, noiDungChat: p.text, kenh: p.kenh,
        });
        break;
      case 'guess_correct':
        io.to(roomId).emit('doan_dung', {
          id: p.playerId, ten: p.name, diem: p.points, soNguoiDung: p.solvedCount, tongNguoiDoan: p.guessers,
        });
        sys(roomId, `🎉 ${p.name} đã đoán đúng! (${fmt(p.points)} điểm)`);
        sendPlayers(roomId, p.scores);
        break;
      case 'guess_wrong':
        io.to(to).emit('doan_sai', { conLaiMs: remaining(p.cooldownUntil), soLan: p.attempts });
        break;
      case 'guess_rejected':
        io.to(to).emit('doan_bi_chan', { lyDo: p.reason, conLaiMs: p.remainingMs ?? 0 });
        break;

      case 'turn_ended': {
        const gains = p.gains.map(g => `${g.name} ${fmt(g.delta)}`).join(', ') || 'không ai ghi điểm';
        const why = { all_guessed: 'Mọi người đã đoán đúng!', timeout: 'Hết giờ!', drawer_left: 'Người vẽ đã rời phòng.' }[p.reason] || '';
        io.to(roomId).emit('ket_thuc_luot', {
          luot: p.turnNo, tuKhoa: p.word, lyDo: p.reason, diemLuot: p.gains,
          diemNguoiVe: p.drawerPoints, conLaiMs: remaining(p.deadline),
        });
        if (p.word) sys(roomId, `✅ ${why} Từ khoá là “${p.word}”. Điểm lượt: ${gains}.`);
        else sys(roomId, `${why} Lượt bị huỷ.`);
        sendPlayers(roomId, p.scores);
        break;
      }
      case 'game_ended':
        io.to(roomId).emit('ket_thuc_game_dau', {
          lyDo: p.reason,
          cacLuot: p.turns.map(t => ({ luot: t.no, nguoiVe: t.drawerName, tuKhoa: t.word, lyDo: t.reason })),
          bangDiemFinal: p.ranking.map(r => ({
            id: r.id, ten: r.name, diem: r.score, hang: r.rank, diemTheoLuot: r.perTurn,
            ngatKetNoi: !r.connected, daRoi: r.left, viPham: r.violations,
          })),
        });
        break;
      case 'lobby_reset':
        sendPlayers(roomId, p.players);
        break;
      case 'room_continued':
        if (Array.isArray(p.players)) sendPlayers(roomId, p.players);
        io.to(roomId).emit('ve_phong_cho', viewRoom(p.room));
        break;
      case 'player_staying':
        io.to(roomId).emit('nguoi_choi_o_lai', { id: p.playerId, soNguoi: p.stayCount });
        break;
      case 'player_kicked':
        io.to(p.playerId).emit('bi_loai', {
          thongBao: 'Bạn đã bị loại khỏi phòng do nhận đủ số phiếu tố cáo vi phạm.',
        });
        io.in(p.playerId).socketsLeave(roomId);
        io.in(p.playerId).socketsLeave(p.playerId);
        break;

      case 'report_started':
        io.to(roomId).emit('to_cao_bat_dau', { ...p, conLaiMs: remaining(p.deadline) });
        sys(roomId, `🚨 ${p.reporterName} đã tố cáo ${p.targetName} — lý do: ${p.reasonText}. Bình chọn trong 20 giây.`);
        break;
      case 'report_vote_updated':
        io.to(roomId).emit('to_cao_cap_nhat', { ...p, conLaiMs: remaining(p.deadline) });
        break;
      case 'report_result':
        io.to(roomId).emit('to_cao_ket_qua', p);
        if (p.huy) {
          sys(roomId, 'ℹ️ Cuộc bình chọn tố cáo đã kết thúc.');
        } else if (p.success) {
          sys(roomId, p.removed
            ? `⚖️ Tố cáo ${p.targetName} thành công lần ${p.violations} — người chơi bị loại khỏi phòng.`
            : `⚖️ Tố cáo ${p.targetName} thành công — trừ ${p.penalty} điểm (${p.violations} lần vi phạm).`);
        } else {
          sys(roomId, `⚖️ Tố cáo ${p.targetName} không đủ phiếu — không trừ điểm.`);
        }
        if (Array.isArray(p.scores)) sendPlayers(roomId, p.scores);
        break;
      case 'report_error':
        io.to(to).emit('to_cao_loi', { thongBao: ERROR_TEXT[p.reason] || 'Không thể tố cáo.' });
        break;
      default:
        break;
    }
  };
}

function registerSocket(socket, manager) {
  const reply = (ack, data) => { if (typeof ack === 'function') ack(data); };
  const playerIdOf = () => manager.playerOf(socket.id);
  const playersOf = () => {
    const r = manager.roomOfPlayer(playerIdOf());
    return r ? viewPlayers(r.game.publicPlayers()) : [];
  };

  socket.on('xin_ma_phong', (ack) => reply(ack, { ok: true, idPhong: manager.suggestRoomId() }));
  socket.on('xin_luat_choi', (ack) => reply(ack, { ok: true, luat: buildTutorial(manager.defaultConfig()) }));

  socket.on('tao_phong', (data, ack) => {
    data = data || {};
    const r = manager.createRoom(
      socket.id, data.tenNguoiChon,
      { drawMinutes: Number(data.thoiGianPhut), maxPlayers: Number(data.soNguoiToiDa), difficulty: data.doKho, gameMode: data.gameMode },
      data.idGoiY,
    );
    if (!r.ok) return reply(ack, errorOf(r.error));
    socket.join(r.room.id);
    socket.join(r.playerId); // phòng riêng để server gửi vai trò / từ khoá / lỗi đoán
    reply(ack, { ok: true, phong: viewRoom(r.room), nguoiChoi: playersOf(), token: r.token, playerId: r.playerId });
  });

  socket.on('tham_gia_phong', (data, ack) => {
    data = data || {};
    const r = manager.joinRoom(data.idPhong, socket.id, data.tenNguoiChon);
    if (!r.ok) return reply(ack, errorOf(r.error));
    socket.join(r.room.id);
    socket.join(r.playerId);
    reply(ack, { ok: true, phong: viewRoom(r.room), nguoiChoi: playersOf(), token: r.token, playerId: r.playerId });
  });

  // Chuyển thẳng sang phòng khác (link mời) mà không cần rời rồi vào lại thủ công.
  socket.on('chuyen_phong', (data, ack) => {
    data = data || {};
    const oldPlayerId = playerIdOf();
    const oldRoom = manager.roomOfPlayer(oldPlayerId);
    const r = manager.switchRoom(socket.id, data.idPhong, data.tenNguoiChon);
    if (!r.ok) return reply(ack, errorOf(r.error));
    if (!r.sameRoom) {
      if (oldRoom) socket.leave(oldRoom.id);
      if (oldPlayerId) socket.leave(oldPlayerId);
      socket.join(r.room.id);
      socket.join(r.playerId);
    }
    reply(ack, { ok: true, phong: viewRoom(r.room), nguoiChoi: playersOf(), token: r.token, playerId: r.playerId });
  });

  socket.on('khoi_phuc_phien', (data, ack) => {
    data = data || {};
    const r = manager.resumeSession(socket.id, data.token);
    if (!r.ok) return reply(ack, errorOf(r.error));
    // Đóng tab / socket cũ của cùng phiên để tránh hai nơi cùng điều khiển một người chơi.
    // Phải THÔNG BÁO trước khi ngắt, nếu không tab cũ với chế độ tự động kết nối lại
    // sẽ resume lại và "đánh cắp" phiên ngược lại → hai tab tranh nhau vô hạn.
    for (const sid of r.replacedSocketIds || []) {
      const old = socket.nsp.sockets.get(sid);
      if (old && old.id !== socket.id) {
        old.emit('phien_da_thay_the', { thongBao: 'Phiên của bạn vừa được khôi phục ở nơi khác. Tab này sẽ trở về trang chủ.' });
        old.leave(r.room.id);
        old.leave(r.playerId);
        old.disconnect(true);
      }
    }
    socket.join(r.room.id);
    socket.join(r.playerId);
    const snapshot = viewSnapshot(r.snapshot);
    reply(ack, {
      ok: true, phong: viewRoom(r.room), nguoiChoi: playersOf(),
      token: r.token, playerId: r.playerId, snapshot,
    });
    socket.emit('khoi_phuc_thanh_cong', { phong: viewRoom(r.room), snapshot });
  });

  socket.on('cap_nhat_cai_dat', (data, ack) => {
    data = data || {};
    const playerId = playerIdOf();
    // Chỉ gửi những khoá client thực sự đưa lên → có thể đổi riêng độ khó mà không đụng tới các cài đặt khác.
    const input = {};
    if (data.thoiGianPhut !== undefined) input.drawMinutes = Number(data.thoiGianPhut);
    if (data.soNguoiToiDa !== undefined) input.maxPlayers = Number(data.soNguoiToiDa);
    if (data.doKho !== undefined) input.difficulty = data.doKho;
    if (data.gameMode !== undefined) input.gameMode = data.gameMode;
    const r = manager.updateSettings(playerId, input);
    reply(ack, r.ok ? { ok: true, phong: viewRoom(r.room) } : errorOf(r.error));
  });

  // Chat riêng (không phải ô đoán).
  const onChat = (data) => {
    const playerId = playerIdOf();
    if (!playerId) return;
    const r = manager.sendChat(playerId, data && data.noiDungChat);
    if (!r.ok) socket.emit('loi_he_thong', errorOf(r.reason));
  };
  socket.on('tin_nhan_chat', onChat);
  socket.on('tin_nhan_tu_client', onChat); // tương thích client cũ

  // Ô đoán từ khoá riêng.
  socket.on('doan_tu_khoa', (data, ack) => {
    const playerId = playerIdOf();
    if (!playerId) return reply(ack, errorOf('NOT_IN_ROOM'));
    const r = manager.submitGuess(playerId, data && data.noiDung);
    if (!r.ok) {
      if (r.reason === 'COOLDOWN') return reply(ack, { ok: false, ma: r.reason, conLaiMs: r.remainingMs });
      return reply(ack, errorOf(r.reason));
    }
    reply(ack, r);
  });

  socket.on('bat_dau_tran_dau', (ack) => {
    const r = manager.startGame(playerIdOf());
    if (!r.ok) {
      const e = errorOf(r.error);
      socket.emit('loi_he_thong', e);
      return reply(ack, e);
    }
    reply(ack, { ok: true });
  });

  socket.on('draw:stroke-start', (stroke) => { manager.beginStroke(playerIdOf(), stroke); });
  socket.on('draw:stroke-points', (data) => {
    data = data || {};
    manager.appendStrokePoints(playerIdOf(), data.id, data.points);
  });
  socket.on('draw:stroke-end', (data) => { manager.endStroke(playerIdOf(), data && data.id); });
  // Gửi kèm id nét để server hoàn tác / làm lại ĐÚNG nét đó (bỏ qua nếu không khớp) thay vì nét cuối bất kỳ.
  socket.on('draw:undo', (data) => { manager.undoStroke(playerIdOf(), data && typeof data.id === 'string' ? data.id : undefined); });
  socket.on('draw:redo', (data) => {
    const id = data && data.stroke && typeof data.stroke.id === 'string' ? data.stroke.id : undefined;
    manager.redoStroke(playerIdOf(), id);
  });
  socket.on('draw:clear', () => { manager.clearCanvas(playerIdOf()); });
  // Vẽ nối tiếp: người đang vẽ bấm "Xong" để khoá phần của mình sớm (server kiểm tra đúng lượt).
  socket.on('seq:finish', (ack) => {
    const r = manager.finishTurn(playerIdOf());
    reply(ack, r.ok ? { ok: true } : errorOf(r.error));
  });
  // Vẽ chồng lớp: cùng cơ chế "Xong" — server kiểm tra đúng lượt.
  socket.on('layered:finish', (ack) => {
    const r = manager.finishTurn(playerIdOf());
    reply(ack, r.ok ? { ok: true } : errorOf(r.error));
  });
  // Vẽ chồng lớp: người xem báo đã xem xong / bỏ qua phần phát lại (tất cả xong → sang kết quả).
  socket.on('layered:replay_done', (ack) => {
    const r = manager.finishReplay(playerIdOf());
    reply(ack, r.ok ? { ok: true } : errorOf(r.error));
  });
  // Con trỏ người vẽ (đèn pin chế độ Khó). Chỉ người vẽ của lượt hiện tại được chấp nhận.
  socket.on('draw:cursor', (data) => {
    data = data || {};
    manager.setCursor(playerIdOf(), data.x === null ? null : Number(data.x), data.y === null ? null : Number(data.y));
  });

  socket.on('tao_to_cao', (data, ack) => {
    data = data || {};
    const r = manager.createReport(playerIdOf(), data.targetId, data.lyDo);
    if (!r.ok) {
      socket.emit('to_cao_loi', { thongBao: ERROR_TEXT[r.reason] || 'Không thể tố cáo.' });
      return reply(ack, errorOf(r.reason));
    }
    reply(ack, { ok: true, voteId: r.voteId });
  });

  socket.on('bo_phieu_to_cao', (data, ack) => {
    data = data || {};
    const r = manager.voteReport(playerIdOf(), data.reportId, Boolean(data.dongY));
    if (!r.ok) {
      socket.emit('to_cao_loi', { thongBao: ERROR_TEXT[r.reason] || 'Không thể bỏ phiếu.' });
      return reply(ack, errorOf(r.reason));
    }
    reply(ack, { ok: true });
  });

  // "Ở lại phòng" / "Ván mới": cùng một luồng xác nhận. Đủ 3 người (tính cả host)
  // thì phòng về phòng chờ; ván mới chỉ bắt đầu khi host bấm Bắt đầu ở phòng chờ.
  const onStayRequest = (ack) => {
    const r = manager.continueRoom(playerIdOf());
    if (!r.ok) return reply(ack, errorOf(r.error));
    reply(ack, {
      ok: true, host: Boolean(r.host), waiting: Boolean(r.waiting),
      stayCount: r.stayCount, phase: r.phase,
    });
  };
  socket.on('yeu_cau_choi_tiep', onStayRequest);
  // Tương thích client cũ: "Ván mới" cũng chỉ về phòng chờ, không bắt đầu ngay.
  socket.on('yeu_cau_van_moi', onStayRequest);

  socket.on('roi_phong', (ack) => {
    const playerId = playerIdOf();
    const room = manager.roomOfPlayer(playerId);
    const r = manager.leaveRoom(playerId);
    if (room) socket.leave(room.id);
    if (playerId) socket.leave(playerId);
    reply(ack, r.ok ? { ok: true } : errorOf(r.error));
  });

  socket.on('disconnect', () => { manager.handleDisconnect(socket.id); });
}

function setupGame(io, opts = {}) {
  const clock = opts.clock || Date.now;
  const manager = new RoomManager({
    words: opts.words || WORDS,
    emit: makeEmitter(io, clock),
    clock,
    rng: opts.rng || Math.random,
    engineConfig: opts.engineConfig || {},
    baseUrl: opts.baseUrl,
  });
  io.on('connection', (socket) => registerSocket(socket, manager));
  // Tick nhanh hơn → đặt/hết giờ, mở lượt, kết thúc lượt chính xác gần như tức thời.
  const timer = setInterval(() => manager.tick(), opts.tickMs || 100);
  if (timer.unref) timer.unref();

  const TIMED = new Set(['DRAWING', 'FINAL_GUESS', 'TURN_END', 'HANDOFF', 'REPLAY']);
  // Đồng hồ 250ms/lần thay vì 1000ms: đếm ngược trên client mượt và tự hiệu chỉnh sớm hơn.
  const clockTimer = setInterval(() => {
    for (const room of manager.rooms.values()) {
      const g = room.game;
      if (!TIMED.has(g.phase)) continue;
      io.to(room.id).emit('dong_ho', { pha: g.phase, conLaiMs: Math.max(0, g.deadline - clock()) });
    }
  }, opts.clockMs || 250);
  if (clockTimer.unref) clockTimer.unref();

  return { manager, close: () => { clearInterval(timer); clearInterval(clockTimer); } };
}

module.exports = {
  setupGame, makeEmitter, registerSocket, viewPlayer, viewRoom, viewSnapshot, viewTopic, ERROR_TEXT, REPORT_REASONS,
};
