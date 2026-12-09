'use strict';
// Ba chế độ chơi cùng sống trên MỘT server: Vẽ & Đoán (draw-guess), Vẽ nối tiếp (sequential), Vẽ chồng lớp (layered).
// Dùng Socket.IO THẬT (server + client thật). Mục tiêu: chọn chế độ nào cũng chơi được, và các chế độ
// không dẫm lên nhau (sự kiện, nét vẽ, trạng thái phòng, chuyển qua lại giữa các chế độ).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Server } = require('socket.io');
const { io: ioc } = require('socket.io-client');
const { setupGame } = require('../src/socket-server');
const { GameMode, GAME_MODE_VALUES, PLAYABLE_GAME_MODES, TIME_OPTIONS_BY_MODE } = require('../src/game-mode');
const { GarticGame } = require('../src/gartic-game');
const { SequentialGame } = require('../src/sequential-game');
const { LayeredGame } = require('../src/layered-game');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 3000, what = 'condition') => {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(8);
  }
};

async function withServer(body) {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  // handoffTime ngắn để các lượt của chế độ nối tiếp chuyển nhanh (chồng lớp không có pha nghỉ); đồng hồ phát 250ms không cần cho test.
  const runtime = setupGame(io, { engineConfig: { handoffTime: 0.2 }, tickMs: 15, clockMs: 100000 });
  await new Promise(r => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const clients = [];
  const connect = (name) => new Promise((resolve) => {
    const s = ioc(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
    s.name = name; s.log = [];
    s.onAny((ev, payload) => s.log.push({ ev, payload }));
    s.on('connect', () => resolve(s));
    clients.push(s);
  });
  try { await body({ connect, manager: runtime.manager }); } finally {
    clients.forEach(c => c.disconnect());
    runtime.close();
    await new Promise(r => io.close(r));
  }
}

// Ack có hạn chót: server không trả lời (lỗi / ném ngoại lệ trong handler) thì test báo lỗi ngay thay vì treo.
const ack = (s, ev, data) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(new Error(`không có ack cho ${ev}`)), 2000);
  const done = (r) => { clearTimeout(t); res(r); };
  if (data === undefined) s.emit(ev, done); else s.emit(ev, data, done);
});
const evs = (s, name) => s.log.filter(x => x.ev === name).map(x => x.payload);
const draws = (s) => s.log.filter(x => x.ev.startsWith('draw:'));

/** Sự kiện bắt đầu lượt của từng chế độ + cách đọc vai trò người vẽ trong payload. */
const TURN_EVENT = {
  [GameMode.DRAW_GUESS]: { ev: 'chuyen_luot_ve', drawerRole: 'nguoi_ve' },
  [GameMode.SEQUENTIAL]: { ev: 'seq:turn_started', drawerRole: 'drawer' },
  [GameMode.LAYERED]: { ev: 'layered:turn_started', drawerRole: 'drawer' },
};

/** Tạo phòng `mode` với `n` người, bắt đầu trận, đợi mọi người nhận sự kiện lượt đầu. */
async function startRoom(ctx, mode, prefix, n = 3) {
  const host = await ctx.connect(`${prefix}1`);
  const created = await ack(host, 'tao_phong', { tenNguoiChon: host.name, thoiGianPhut: mode === 'draw-guess' ? 1 : 5, soNguoiToiDa: 6, gameMode: mode });
  assert.equal(created.ok, true, created.thongBao);
  assert.equal(created.phong.gameMode, mode);
  const all = [host];
  for (let i = 2; i <= n; i += 1) {
    const c = await ctx.connect(`${prefix}${i}`);
    const r = await ack(c, 'tham_gia_phong', { idPhong: created.phong.idPhong, tenNguoiChon: c.name });
    assert.equal(r.ok, true, r.thongBao);
    assert.equal(r.phong.gameMode, mode, 'người vào sau tự nhận đúng chế độ của phòng');
    all.push(c);
  }
  const started = await ack(host, 'bat_dau_tran_dau');
  assert.equal(started.ok, true, started.thongBao);
  const { ev } = TURN_EVENT[mode];
  await until(() => all.every(c => evs(c, ev).length >= 1), 3000, `${ev} cho cả phòng ${mode}`);
  return { mode, roomId: created.phong.idPhong, all, host };
}

/** Người vẽ ở lượt thứ `turnNo` (1-based) của phòng. */
function drawerOf(room, turnNo = 1) {
  const { ev, drawerRole } = TURN_EVENT[room.mode];
  return room.all.find(c => evs(c, ev)[turnNo - 1]?.vaiTro === drawerRole);
}

const P = (x, y) => ({ x, y });
const stroke = (id, pts) => ({ id, tool: 'brush', color: '#336699', size: 0.01, points: pts });

// ---------------------------------------------------------------------------
// Đăng ký chế độ
// ---------------------------------------------------------------------------
test('all three modes are registered, playable, and have a draw-time range', () => {
  assert.deepEqual([...GAME_MODE_VALUES].sort(), ['draw-guess', 'layered', 'sequential']);
  for (const m of GAME_MODE_VALUES) {
    assert.ok(PLAYABLE_GAME_MODES.includes(m), `${m} phải chơi được`);
    assert.ok(TIME_OPTIONS_BY_MODE[m].length > 0, `${m} phải có khoảng thời gian`);
  }
});

// ---------------------------------------------------------------------------
// Ba phòng song song
// ---------------------------------------------------------------------------
test('one room per mode run side by side: each gets its own engine, its own turn event, and nobody else\'s', async () => {
  await withServer(async (ctx) => {
    const dg = await startRoom(ctx, GameMode.DRAW_GUESS, 'D');
    const sq = await startRoom(ctx, GameMode.SEQUENTIAL, 'S');
    const ly = await startRoom(ctx, GameMode.LAYERED, 'L');

    const gameOf = (room) => ctx.manager.rooms.get(room.roomId).game;
    assert.ok(gameOf(dg) instanceof GarticGame);
    assert.ok(gameOf(sq) instanceof SequentialGame);
    assert.ok(gameOf(ly) instanceof LayeredGame);
    assert.equal(ctx.manager.rooms.size, 3);

    // Mỗi phòng chỉ nhận sự kiện lượt của CHÍNH chế độ mình.
    const own = { [GameMode.DRAW_GUESS]: 'chuyen_luot_ve', [GameMode.SEQUENTIAL]: 'seq:turn_started', [GameMode.LAYERED]: 'layered:turn_started' };
    for (const room of [dg, sq, ly]) {
      for (const c of room.all) {
        for (const [mode, ev] of Object.entries(own)) {
          if (mode === room.mode) assert.ok(evs(c, ev).length >= 1, `${c.name} phải nhận ${ev}`);
          else assert.equal(evs(c, ev).length, 0, `${c.name} (${room.mode}) không được nhận ${ev}`);
        }
      }
    }
    // Mỗi phòng có đúng 1 người vẽ.
    for (const room of [dg, sq, ly]) {
      const { ev, drawerRole } = TURN_EVENT[room.mode];
      const drawers = room.all.filter(c => evs(c, ev)[0].vaiTro === drawerRole);
      assert.equal(drawers.length, 1, `phòng ${room.mode} phải có đúng 1 người vẽ`);
    }
    // Chế độ 1 giữ nguyên luật: có từ khoá cho người vẽ, không có cơ chế lớp / đoạn.
    assert.ok(evs(drawerOf(dg), 'tu_khoa').length >= 1);
    assert.equal(ly.all.some(c => evs(c, 'tu_khoa').length > 0), false, 'chế độ chồng lớp không có từ khoá');
    assert.equal(sq.all.some(c => evs(c, 'tu_khoa').length > 0), false, 'chế độ nối tiếp không có từ khoá');
  });
});

test('strokes never cross rooms, and only Vẽ & Đoán still shows live strokes (layered keeps the process secret)', async () => {
  await withServer(async (ctx) => {
    const rooms = [
      await startRoom(ctx, GameMode.DRAW_GUESS, 'D'),
      await startRoom(ctx, GameMode.SEQUENTIAL, 'S'),
      await startRoom(ctx, GameMode.LAYERED, 'L'),
    ];
    const ids = { 'draw-guess': 'dg-1', sequential: 'sq-1', layered: 'ly-1' };
    for (const room of rooms) {
      const d = drawerOf(room);
      d.emit('draw:stroke-start', stroke(ids[room.mode], [P(0.1, 0.1)]));
      d.emit('draw:stroke-points', { id: ids[room.mode], points: [P(0.2, 0.2)] });
      d.emit('draw:stroke-end', { id: ids[room.mode] });
    }
    await sleep(250);
    const everyone = rooms.flatMap(r => r.all);
    for (const room of rooms) {
      const drawer = drawerOf(room);
      for (const c of room.all) {
        const starts = draws(c).filter(x => x.ev === 'draw:stroke-start').map(x => x.payload.id);
        if (c === drawer) assert.deepEqual(starts, [], 'người vẽ không nhận lại nét của mình');
        else if (room.mode === GameMode.DRAW_GUESS) assert.deepEqual(starts, ['dg-1'], `${c.name} xem nét trực tiếp trong Vẽ & Đoán`);
        else assert.deepEqual(starts, [], `${c.name}: chế độ ${room.mode} không cho xem quá trình vẽ`);
        // Không ai nhận nét của phòng khác.
        for (const [mode, id] of Object.entries(ids)) if (mode !== room.mode) assert.ok(!starts.includes(id));
      }
    }
    assert.equal(everyone.length, 9);
  });
});

test('a layered game can run to its result screen while the other two rooms keep playing, untouched', async () => {
  await withServer(async (ctx) => {
    const dg = await startRoom(ctx, GameMode.DRAW_GUESS, 'D');
    const sq = await startRoom(ctx, GameMode.SEQUENTIAL, 'S');
    const ly = await startRoom(ctx, GameMode.LAYERED, 'L');

    // Vẽ chồng lớp: cả 3 người lần lượt vẽ một nét rồi bấm Xong.
    for (let turn = 1; turn <= 3; turn += 1) {
      await until(() => ly.all.every(c => evs(c, 'layered:turn_started').length >= turn), 3000, `layered lượt ${turn}`);
      const d = drawerOf(ly, turn);
      d.emit('draw:stroke-start', stroke(`ly-${turn}`, [P(0.1 * turn, 0.2), P(0.4, 0.5)]));
      d.emit('draw:stroke-end', { id: `ly-${turn}` });
      const r = await ack(d, 'layered:finish');
      assert.equal(r.ok, true, r.thongBao);
    }
    await until(() => ly.all.every(c => evs(c, 'layered:replay_started').length === 1), 3000, 'layered replay');
    for (const c of ly.all) assert.equal((await ack(c, 'layered:replay_done')).ok, true);
    await until(() => ly.all.every(c => evs(c, 'layered:game_ended').length === 1), 3000, 'layered game_ended');
    const result = evs(ly.host, 'layered:game_ended')[0];
    assert.equal(result.layers.length, 3);
    assert.deepEqual(result.layers.map(l => l.strokes.length), [1, 1, 1]);

    // Hai phòng kia vẫn đang chơi lượt 1, không nhận sự kiện kết thúc nào.
    const dgGame = ctx.manager.rooms.get(dg.roomId).game;
    const sqGame = ctx.manager.rooms.get(sq.roomId).game;
    assert.equal(dgGame.phase, 'DRAWING');
    assert.equal(sqGame.phase, 'DRAWING');
    for (const c of [...dg.all, ...sq.all]) {
      assert.equal(evs(c, 'layered:game_ended').length, 0);
      assert.equal(evs(c, 'seq:game_ended').length, 0);
      assert.equal(evs(c, 'ket_thuc_game_dau').length, 0);
    }
    assert.equal(ctx.manager.rooms.get(ly.roomId).game.phase, 'RESULT');

    // Phòng nối tiếp cũng chạy hết được, không ảnh hưởng phòng Vẽ & Đoán đang chơi.
    for (let turn = 1; turn <= 3; turn += 1) {
      await until(() => sq.all.every(c => evs(c, 'seq:turn_started').length >= turn), 3000, `sequential lượt ${turn}`);
      const d = drawerOf(sq, turn);
      d.emit('draw:stroke-start', stroke(`sq-${turn}`, [P(0.2, 0.2), P(0.5, 0.9)]));
      d.emit('draw:stroke-end', { id: `sq-${turn}` });
      assert.equal((await ack(d, 'seq:finish')).ok, true);
    }
    await until(() => sq.all.every(c => evs(c, 'seq:game_ended').length === 1), 3000, 'sequential game_ended');
    assert.equal(dgGame.phase, 'DRAWING', 'Vẽ & Đoán vẫn đang chơi bình thường');
    assert.equal(dg.all.some(c => evs(c, 'seq:game_ended').length || evs(c, 'layered:game_ended').length), false);
  });
});

// ---------------------------------------------------------------------------
// Thao tác của chế độ này không được tác động chế độ khác
// ---------------------------------------------------------------------------
test('mode-specific actions are refused in the wrong mode and change nothing', async () => {
  await withServer(async (ctx) => {
    const dg = await startRoom(ctx, GameMode.DRAW_GUESS, 'D');
    const sq = await startRoom(ctx, GameMode.SEQUENTIAL, 'S');
    const ly = await startRoom(ctx, GameMode.LAYERED, 'L');
    const dgGame = ctx.manager.rooms.get(dg.roomId).game;
    const lyGame = ctx.manager.rooms.get(ly.roomId).game;

    // Vẽ & Đoán và Vẽ nối tiếp không có pha xem lại / bấm Xong kiểu chồng lớp.
    for (const room of [dg, sq]) {
      for (const c of room.all) {
        const replay = await ack(c, 'layered:replay_done');
        assert.equal(replay.ok, false);
        assert.equal(replay.ma, 'NOT_SUPPORTED', `${room.mode}: layered:replay_done`);
      }
    }
    const fin = await ack(dg.all[0], 'layered:finish');
    assert.equal(fin.ok, false);
    assert.equal(fin.ma, 'NOT_SUPPORTED');
    assert.equal(dgGame.phase, 'DRAWING');

    // Chồng lớp không có đoán từ khoá / tố cáo.
    const viewer = ly.all.find(c => c !== drawerOf(ly));
    const guess = await ack(viewer, 'doan_tu_khoa', { noiDung: 'con mèo' });
    assert.equal(guess.ok, false);
    assert.equal(guess.ma, 'NOT_GUESSING_PHASE');
    const report = await ack(viewer, 'tao_to_cao', { targetId: 'x', lyDo: 'y' });
    assert.equal(report.ok, false);
    assert.equal(lyGame.phase, 'DRAWING');

    // Người xem ở chế độ chồng lớp bấm Xong không kết thúc được lượt của người vẽ.
    const notMine = await ack(viewer, 'layered:finish');
    assert.equal(notMine.ok, false);
    assert.equal(notMine.ma, 'NOT_YOUR_TURN');
    assert.equal(lyGame.currentIndex, 0);
  });
});

// ---------------------------------------------------------------------------
// Một người chơi đổi qua lại giữa các chế độ
// ---------------------------------------------------------------------------
test('one player can leave a room and create rooms in each of the other modes, each with a fresh state', async () => {
  await withServer(async (ctx) => {
    const s = await ctx.connect('Alice');
    const order = [GameMode.LAYERED, GameMode.SEQUENTIAL, GameMode.DRAW_GUESS, GameMode.LAYERED];
    const engines = { 'draw-guess': GarticGame, sequential: SequentialGame, layered: LayeredGame };
    const seen = new Set();
    for (const mode of order) {
      const created = await ack(s, 'tao_phong', { tenNguoiChon: 'Alice', thoiGianPhut: mode === 'draw-guess' ? 2 : 5, soNguoiToiDa: 5, gameMode: mode });
      assert.equal(created.ok, true, created.thongBao);
      assert.equal(created.phong.gameMode, mode);
      assert.equal(created.phong.soNguoiHienTai, 1, 'phòng mới không mang người chơi cũ');
      assert.ok(ctx.manager.rooms.get(created.phong.idPhong).game instanceof engines[mode]);
      seen.add(created.phong.idPhong);

      // Đang ở trong phòng thì không tạo thêm phòng ở chế độ khác được.
      const again = await ack(s, 'tao_phong', { tenNguoiChon: 'Alice', thoiGianPhut: 2, soNguoiToiDa: 5, gameMode: 'draw-guess' });
      assert.equal(again.ok, false);
      assert.equal(again.ma, 'ALREADY_IN_ROOM');

      assert.equal((await ack(s, 'roi_phong')).ok, true);
    }
    assert.equal(seen.size, order.length, 'mỗi lần tạo là một phòng riêng');
    assert.equal(ctx.manager.rooms.size, 0, 'phòng rỗng được dọn, không rò rỉ');
  });
});

test('the room mode is locked even for the host, in every mode', async () => {
  await withServer(async (ctx) => {
    for (const mode of GAME_MODE_VALUES) {
      const host = await ctx.connect(`H-${mode}`);
      const created = await ack(host, 'tao_phong', { tenNguoiChon: host.name, thoiGianPhut: mode === 'draw-guess' ? 2 : 5, soNguoiToiDa: 5, gameMode: mode });
      assert.equal(created.ok, true);
      for (const other of GAME_MODE_VALUES.filter(m => m !== mode)) {
        const r = await ack(host, 'cap_nhat_cai_dat', { gameMode: other });
        assert.equal(r.ok, false);
        assert.equal(r.ma, 'MODE_LOCKED', `${mode} → ${other}`);
      }
      assert.equal(ctx.manager.rooms.get(created.phong.idPhong).gameMode, mode);
      await ack(host, 'roi_phong');
    }
  });
});

test('layered "Ván mới" goes to the lobby only after 3 stay confirmations, then host starts', async () => {
  await withServer(async (ctx) => {
    const ly = await startRoom(ctx, GameMode.LAYERED, 'L');
    for (let turn = 1; turn <= 3; turn += 1) {
      await until(() => ly.all.every(c => evs(c, 'layered:turn_started').length >= turn), 3000, `lượt ${turn}`);
      const d = drawerOf(ly, turn);
      d.emit('draw:stroke-start', stroke(`r1-${turn}`, [P(0.3, 0.3), P(0.6, 0.6)]));
      d.emit('draw:stroke-end', { id: `r1-${turn}` });
      assert.equal((await ack(d, 'layered:finish')).ok, true);
    }
    await until(() => ly.all.every(c => evs(c, 'layered:replay_started').length === 1), 3000, 'replay');
    for (const c of ly.all) await ack(c, 'layered:replay_done');
    await until(() => ly.all.every(c => evs(c, 'layered:game_ended').length === 1), 3000, 'kết quả');

    const room = ctx.manager.rooms.get(ly.roomId);
    // Host bấm "Ván mới" một mình: +1 xác nhận nhưng chưa đủ 3 → vẫn ở màn kết quả.
    const solo = await ack(ly.host, 'yeu_cau_choi_tiep');
    assert.equal(solo.ok, false);
    assert.equal(solo.ma, 'NOT_ENOUGH_STAYS');
    assert.equal(room.game.phase, 'RESULT');
    assert.equal(evs(ly.host, 've_phong_cho').length, 0);

    // Người thứ hai xác nhận → tổng 3 (host + 2) → tự về phòng chờ, không cần host bấm lại.
    const others = ly.all.filter(c => c !== ly.host);
    const first = await ack(others[0], 'yeu_cau_choi_tiep');
    assert.equal(first.waiting, true);
    assert.equal(room.game.phase, 'RESULT');
    await ack(others[1], 'yeu_cau_choi_tiep');
    assert.equal(room.game.phase, 'LOBBY');
    await until(() => ly.all.every(c => evs(c, 've_phong_cho').length >= 1), 3000, 'phòng chờ');
    assert.equal(evs(ly.host, 'layered:turn_started').length, 3, 'chưa vào ván mới ngay');

    const started = await ack(ly.host, 'bat_dau_tran_dau');
    assert.equal(started.ok, true, started.thongBao);
    await until(() => ly.all.every(c => evs(c, 'layered:turn_started').length === 4), 3000, 'ván mới');
    const firstTurnOfRound2 = evs(ly.host, 'layered:turn_started')[3];
    assert.deepEqual(firstTurnOfRound2.layers, [], 'ván mới bắt đầu bằng canvas trống');
    assert.equal(firstTurnOfRound2.index, 0);
    assert.equal(room.gameMode, 'layered');
    assert.ok(room.game instanceof LayeredGame);
  });
});

// ---------------------------------------------------------------------------
// Khôi phục phiên: mỗi chế độ khôi phục đúng chế độ của mình
// ---------------------------------------------------------------------------
test('session resume restores the right mode for each of the three rooms', async () => {
  await withServer(async (ctx) => {
    const rooms = [];
    for (const [mode, prefix] of [[GameMode.DRAW_GUESS, 'D'], [GameMode.SEQUENTIAL, 'S'], [GameMode.LAYERED, 'L']]) {
      const host = await ctx.connect(`${prefix}1`);
      const created = await ack(host, 'tao_phong', { tenNguoiChon: host.name, thoiGianPhut: mode === 'draw-guess' ? 1 : 5, soNguoiToiDa: 6, gameMode: mode });
      const others = [];
      for (let i = 2; i <= 3; i += 1) {
        const c = await ctx.connect(`${prefix}${i}`);
        await ack(c, 'tham_gia_phong', { idPhong: created.phong.idPhong, tenNguoiChon: c.name });
        others.push(c);
      }
      await ack(host, 'bat_dau_tran_dau');
      rooms.push({ mode, host, token: created.token });
    }
    await sleep(100);
    for (const { mode, host, token } of rooms) {
      const fresh = await ctx.connect(`${host.name}-again`);
      const r = await ack(fresh, 'khoi_phuc_phien', { token });
      assert.equal(r.ok, true, r.thongBao);
      assert.equal(r.phong.gameMode, mode);
      assert.equal(r.snapshot.phase, 'DRAWING', `${mode}: phiên khôi phục ở giữa trận`);
      // Mỗi chế độ chỉ mang trạng thái riêng của mình trong snapshot, không lẫn sang chế độ khác.
      assert.equal('layered' in r.snapshot, mode === GameMode.LAYERED, `${mode}: phần layered`);
      assert.equal('seq' in r.snapshot, mode === GameMode.SEQUENTIAL, `${mode}: phần seq`);
      // `hint` (gợi ý từ khoá) luôn có ở Vẽ & Đoán; `word` chỉ gửi cho người vẽ nên không dùng để kiểm ở đây.
      assert.equal('hint' in r.snapshot, mode === GameMode.DRAW_GUESS, `${mode}: gợi ý từ khoá chỉ có ở Vẽ & Đoán`);
      if (mode !== GameMode.DRAW_GUESS) assert.equal(r.snapshot.gameMode, mode);
      assert.equal(r.snapshot.players.length, 3, `${mode}: danh sách người chơi đầy đủ, không có 'undefined'`);
      assert.ok(r.snapshot.players.every(p => typeof p.ten === 'string' && p.ten.length), `${mode}: view model có tên`);
    }
  });
});

// ---------------------------------------------------------------------------
// Nhất quán giữa server và giao diện (không cần trình duyệt)
// ---------------------------------------------------------------------------
const PUBLIC = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

test('UI: one selectable card per server mode, and the client time ranges match the server\'s', () => {
  const html = read('index.html');
  const client = read('client.js');
  const cards = [...html.matchAll(/data-mode="([\w-]+)"/g)].map(m => m[1]);
  assert.deepEqual([...new Set(cards)].sort(), [...GAME_MODE_VALUES].sort(), 'mỗi chế độ server phải có đúng một thẻ chọn');
  for (const mode of GAME_MODE_VALUES) {
    const key = mode === 'draw-guess' ? "'draw-guess'" : mode;
    const m = client.match(new RegExp(`${key}: \\{[^}]*?minMinutes: (\\d+), maxMinutes: (\\d+)`, 's'));
    assert.ok(m, `MODE_INFO thiếu ${mode}`);
    const opts = TIME_OPTIONS_BY_MODE[mode];
    assert.equal(Number(m[1]), Math.min(...opts), `${mode}: số phút nhỏ nhất`);
    assert.equal(Number(m[2]), Math.max(...opts), `${mode}: số phút lớn nhất`);
    const st = client.match(new RegExp(`${key}: \\{[^}]*?stepMinutes: (\\d+)`, 's'));
    assert.ok(st, `MODE_INFO thiếu stepMinutes của ${mode}`);
    assert.equal(Number(st[1]), mode === 'draw-guess' ? 1 : 2, `${mode}: bước nhảy phút`);
    assert.equal(new Set(opts).size, opts.length, `${mode}: danh sách phút không trùng`);
  }
  assert.match(client, /PLAYABLE_MODES = \[GAME_MODES\.DRAW_GUESS, GAME_MODES\.SEQUENTIAL, GAME_MODES\.LAYERED\]/);
});

test('UI: every script index.html loads exists, and no public script is left unreferenced', () => {
  const html = read('index.html');
  const srcs = [...html.matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map(m => m[1]).filter(s => !/^(https?:)?\/\//.test(s) && !s.startsWith('/socket.io/'));
  for (const s of srcs) assert.ok(fs.existsSync(path.join(PUBLIC, s.replace(/^\//, ''))), `thiếu file ${s}`);
  const loaded = new Set(srcs.map(s => s.replace(/^\.?\//, '').replace(/\?.*$/, '')));
  for (const f of ['client.js', 'sequential.js', 'layered.js', 'sound.js']) assert.ok(loaded.has(f), `index.html chưa nạp ${f}`);
  // Bảng vẽ iframe nạp script của chính nó.
  const draw = read('drawing/index.html');
  assert.match(draw, /app\.js/);
});

test('UI: each mode has its own playing and result screen, and the ids are unique in index.html', () => {
  const html = read('index.html');
  for (const id of ['manHinhTranDau', 'manHinhKetQua', 'manHinhNoiTiep', 'manHinhKetQuaNoiTiep', 'manHinhLop', 'manHinhKetQuaLop', 'khungVe', 'khungVeNoiTiep', 'khungVeLop']) {
    const n = [...html.matchAll(new RegExp(`id="${id}"`, 'g'))].length;
    assert.equal(n, 1, `id="${id}" phải xuất hiện đúng 1 lần (đang có ${n})`);
  }
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepEqual([...new Set(dup)], [], 'id trùng nhau trong index.html');
});
