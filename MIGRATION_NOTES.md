# Ghi chú hợp nhất từ ZIP gốc

Phiên bản hợp nhất này chọn `TAOWEB_websocket/TAOWEB` làm nền tảng vì nó có giao diện phòng chờ, luồng Socket.IO và bộ máy trò chơi phía server.

Đã thực hiện:
- Gộp `GIAODIEN.html`, `KHAIBAO.html`, `LOGIC.html` thành `public/index.html` + `public/client.js` + `public/styles.css`.
- Chuyển công cụ vẽ mới nhất từ `drawing-tool-source/drawing-tool` vào `public/drawing/`.
- Giữ một bản duy nhất của `gartic-game.js`, `gartic-room.js`, `socket-server.js`, `words.js`.
- Dùng một package root duy nhất với Express + Socket.IO. Không giữ bản server `ws` trong `nodecode/` để tránh hai giao thức realtime song song.
- Không mang theo `node_modules/`, thư mục `.git` lồng, hoặc các bản sao cũ `LOGIC-GAME`, `TAOWEB_XONG`, `TAOWEB_websocket`.
- Thêm URL mời `/join/123456`, health endpoint `/health`, `.gitignore`, README và unit tests.

## Cập nhật sau hợp nhất

- Mã phòng nâng lên **6 chữ số**; giới hạn phòng **3–10 người**, thời gian vẽ **1–6 phút**.
- Thứ tự vẽ ngẫu nhiên, mỗi người đúng một lượt; đồng hạng khi bằng điểm.
- Đồng bộ nét vẽ trực tiếp trong lúc kéo chuột; thêm undo/redo và xoá canvas.
- Tách ô đoán từ khoá khỏi chat; đoán sai khoá ô đoán 10 giây.
- Gợi ý mỗi 20 giây, tối đa `floor(số chữ / 2)` chữ cái; che từ khoá trong chat bằng `*`.
- Thêm tố cáo + bình chọn 20 giây, giới hạn lượt tố cáo theo phòng, phạt 15%/25%/40%, lần thứ 4 bị loại.
- Giữ chỗ 30 giây khi mất kết nối, khôi phục phiên và trạng thái trận; chuyển host sau khi rời hẳn.
- Giao diện mới có theme sáng/tối, modal hướng dẫn, modal tố cáo/bình chọn và bố cục responsive.

## Cập nhật sửa lỗi (lượt 2)

- **Lỗi phiên ở màn hình tổng kết**: dọn `playerRoom` quá sớm ở pha `GAME_END` làm mất quyền khôi phục trong 30 giây và để lại "người chơi bóng ma" chiếm slot/khoá tên → đã bỏ khối dọn dẹp đó, giữ chỗ do `disconnects` xử lý.
- **Danh sách người chơi cũ khi trở về phòng chờ**: sự kiện `room_continued` giờ kèm danh sách sạch, xoá người đã rời khỏi giao diện.
- **Hai tab cùng tài khoản tranh phiên vô hạn**: khi một phiên được khôi phục, tab/socket cũ nhận `phien_da_thay_the`, tự rời về trang chủ và ngừng tự động resume lại.
- **Nét đang vẽ dở phải bị mất điểm dừng khi reconnect**: một nét đang kéo giữa chừng trong snapshot giờ được đăng ký lại (`activateRemoteStroke`) để các điểm tiếp theo không bị bỏ trôi.
- **Tên bị người mất kết nối khoá 30 giây**: người mới được nhận lại tên của người đang giữ chỗ; người cũ tự đổi nhãn (`Tên #2`) kèm thông báo, tên của người đang online vẫn khoá như luật.
- Bỏ dòng trạng thái xanh "đã đoán đúng, có thể chat bình thường…" và mọi dòng gợi ý chữ "Gợi ý m/n, vị trí x…" trong giao diện.

## Tăng tốc đồng bộ

- Chu kỳ tick engine: 250ms → **100ms** (hết giờ, mở lượt, kết thúc lượt, giải quyết bình chọn tức thời hơn).
- Đồng hồ phát cho client: 1000ms → **250ms** (đếm ngược mượt và tự hiệu chỉnh sớm hơn).
- Client render đếm ngược/ô đoán: 200ms → **100ms**; mạng chỉ dùng WebSocket (bỏ fallback polling).
- Lấy mẫu nét vẽ mịn hơn: ngưỡng điểm liều 0.75px → **0.4px**, nét truyền trực tiếp từng pointermove.

## Tăng tốc khôi phục tài khoản

- Server ping dự phòng 5 giây thay vì 25 giây → mất mạng được phát hiện trong ~5–10s (trước là ~25–30s), thời gian giữ chỗ 30 giây thực sự còn nguyên cho việc vào lại.
- Client thử kết nối lại dồn dập: 200ms đầu tiên, tối đa 1s giữa các lần thử → sau khi mạng trở lại, phiên được khôi phục gần như tức thời (bias không còn chờ 1–5 giây giữa các lần thử).

## Sửa lỗi khôi phục/tạo phòng (lượt 3)

- **Snapshot khôi phục sai nhãn**: `snapshotFor` trả người chơi theo nhãn engine (`name/score`) trong khi mọi sự kiện dùng nhãn view (`ten/diem`, `laChuPhong`...). Khôi phục phiên ở tab mới hiện tên `undefined` và mất thanh cài đặt host. Đã thêm `viewSnapshot` chuyển đổi tại `socket-server.js`.
- **Tab cũ bị thay phiên xoá mất phiên của tab mới**: `localStorage` dùng chung theo origin, nên `goHome()` ở tab cũ xoá token mà tab mới vừa khôi phục. Giờ tab bị thay phiên về trang chủ nhưng giữ nguyên phiên (`goHome({ keepSession: true })`).
- **Mã phòng hiện "------" sau khi tạo**: handler tạo/vào phòng chỉ render danh sách mà không gọi `updateRoom()`, nên mã phòng/thời gian/số người chỉ cập nhật khi có sự kiện đổi cài đặt. Giờ gọi `updateRoom(r.phong)` ngay khi nhận phản hồi.

## Bố cục công cụ vẽ

- Công cụ vẽ nằm **bên trái**, canvas **bên phải** (DOM sẵn thứ tự này). Trước đây breakpoint xếp dọc là 900px, nhưng iframe bảng vẽ trong trận chỉ rộng ~820px nên thanh công cụ bị đẩy lên trên canvas. Hạ breakpoint xuống **640px** (chỉ xếp dọc trên điện thoại rất hẹp) và thu sidebar về **220px** để canvas rộng hơn.

## Luật dấu tiếng Việt + hệ thống điểm mới (lượt 4)

- **Đoán đáp án phân biệt dấu**: thêm `normalizeGuess()` (chuẩn hoá NFC, bỏ hoa/thường, bỏ dấu câu và khoảng trắng thừa nhưng **giữ dấu**). Trước đây `normalize()` bỏ dấu nên "cai guong" vẫn đúng với "cái gương" — nay bị tính sai. `normalize()` cũ vẫn dùng cho việc so tên và che từ khoá trong chat (`maskAnswer`), để người chơi vẫn không lách luật che đáp án bằng cách gõ không dấu.
- **Điểm người đoán**: `P = 10 × (1 − t/T) × (1 − 0.2 × (r−1)/(G−1))`, làm tròn 2 chữ thập phân, kẹp 0–10.
- **Điểm người vẽ**: `D = (10/G) × Σ(1 − tᵢ/T)`, làm tròn 2 chữ thập phân, kẹp 0–10.
- `T` lấy theo **cả lượt** (thời gian vẽ + 60s đoán bonus) để đáp án đúng trong fase bonus vẫn có điểm; `G` (số người có quyền đoán) được **chốt ngay đầu lượt** vào `turn.totalGuessers`, `G ≤ 1` thì hệ số hạng bằng 1 để chia không bị 0.
- Điểm lưu dạng số thập phân; `addScore` làm tròn 2 chữ số để tổng không nhiễu do dấu phẩy động. Không ai đoán đúng → người vẽ 0 điểm.
- tutorial (`buildTutorial` + modal trong `public/index.html`) viết lại theo công thức mới và ghi rõ luật phân biệt dấu.

## Dời chữ khỏi giao diện (lượt 4)

- Ô đoán: bỏ vế "Đoán sai không bị trừ điểm", còn "Quan sát hình vẽ và nhập đáp án."
- Bảng vẽ: bỏ dòng "Ctrl+Z Hoàn tác" ở footer và bỏ toàn bộ `footer-right` ("Sẵn sàng vẽ", "Đang vẽ…", "Canvas đã được xóa", "N nét", "612 × 459"). `app.js` không còn tham chiếu các phần tử đó.
- Màn hình tổng kết: làm rỗng `resultNote` ("Đã hoàn thành tất cả lượt vẽ · N lượt đã chơi."), giữ phần tử để bố cục không đổi.

## Chế độ Khó (đèn pin) + âm thanh (lượt 5)

**Chế độ Khó — đèn pin**
- **Server** (`src/gartic-game.js`, `src/gartic-room.js`, `src/socket-server.js`): thêm `Difficulty` (`normal` | `hard`), cấu hình `difficulty` của engine, cài đặt phòng `difficulty` (mặc định `normal`). `validateSettings` từ chối giá trị lạ (`INVALID_DIFFICULTY`) và từ nay **bỏ qua khoá `undefined`** nên đổi riêng độ khó không làm mất thời gian/số người. Chỉ host đổi được, chỉ khi phòng ở `LOBBY`.
- **Phát lại / snapshot**: `viewRoom` thêm `doKho`; `snapshotFor` thêm `difficulty`; `drawing_started` → `chuyen_luot_ve` mang `doKho`. Người vào muộn / khôi phục phiên luôn có đúng chế độ.
- **Socket**: `cap_nhat_cai_dat` chỉ chuyển tiếp những khoá client gửi (trước đây thiếu khoá sẽ thành `NaN` và báo lỗi); `tao_phong` nhận `doKho`.
- **Bảng vẽ (iframe)**: file mới `public/drawing/spotlight.js` (lớp tối + lỗ sáng `destination-out`, làm mượt trong `requestAnimationFrame`, tự dừng khi ổn định) và canvas `#spotlightCanvas` nằm trên cùng, không bắt chuột. `app.js` lộ API `setHardMode`, `isHardMode`, `setSpotlightPosition`, `hideSpotlight`, `getSpotlightState` trên `window.drawingTool`.
- **Trang cha** (`client.js`): đèn pin chỉ bật khi `độ khó = hard` **và** vai trò `nguoi_doan` **và** pha `DRAWING`/`FINAL_GUESS`; `TURN_END` tắt (mờ dần), người vẽ tắt ngay. (Tâm đèn xem mục "Sửa lượt 6" bên dưới.)
- **UI**: bộ chọn Thường/Khó ở trang tạo phòng và trong "Chỉnh cài đặt phòng" (host), nhãn độ khó trong phòng chờ, mục mới trong hướng dẫn.

**Âm thanh**
- File mới `public/sound.js`: `window.SoundFX` (`play`, `toggleMute`, `isMuted`, `setMuted`, `onChange`...), nốt sinh bằng Web Audio, không dùng file âm thanh. Tắt/bật tiếng lưu ở `localStorage` (`dcts.muted`), nút 🔊/🔇 trên thanh trên cùng.
- Server thêm hai tín hiệu nhẹ `nguoi_choi_vao` / `nguoi_choi_roi` để client phát âm vào/rời phòng (người vừa vào không nhận vì chưa join room socket).
- Âm gắn vào: bắt đầu lượt, đoán đúng (mình / người khác), gợi ý, hết giờ vẽ → bonus, kết thúc lượt, vào/rời phòng, bật chế độ Khó, và các nút quan trọng.

**Kiểm thử**
- Thêm `tests/difficulty.test.js` (23 test). Tổng 59 test, toàn bộ đạt; 36 test cũ không đổi.
- Chạy thử trên Chromium thật với 3 người chơi: người vẽ thấy canvas đầy đủ, người đoán thấy tối + vùng sáng theo con trỏ, đèn pin giữ ở `FINAL_GUESS`, tắt ở `TURN_END`, tải lại trang vẫn đúng chế độ, giả lập cảm ứng dùng bán kính 120 px.

## Sửa lượt 6: đèn pin theo con trỏ người vẽ + tối đen kín

- **Hiểu sai ban đầu**: bản trước cho vùng sáng đi theo chuột của *người đoán*. Yêu cầu đúng là vùng sáng đi theo **con trỏ của người vẽ**, người đoán chỉ nhìn. Đã đổi hẳn: bỏ theo dõi Pointer Events của người đoán trên `.canvas-wrap` (và `touch-action: none`, chặn `contextmenu`, bán kính cảm ứng 120px cho người đoán).
- **Server relay mới**: `GarticGame.setCursor` + `RoomManager.setCursor` + socket `draw:cursor` (C→S, toạ độ 0..1 hoặc `null`) và relay `draw:cursor` (S→C, không gửi lại người vẽ). Server chỉ nhận từ người vẽ của lượt, ở `DRAWING`/`FINAL_GUESS`, kiểm tra khoảng giá trị, giới hạn ~50 gói/giây. Vị trí cuối nằm trong `snapshotFor().cursor` để khôi phục phiên đúng chỗ.
- **Phía người vẽ**: iframe phát `drawing:cursor` (≈30 gói/giây, `null` khi rời canvas hoặc nhấc ngón tay cảm ứng); ở `FINAL_GUESS` iframe bị khoá chuột nên trang cha theo dõi con trỏ trên khung canvas và dùng `drawingTool.clientToNormalized`.
- **Phía người đoán**: nhận `draw:cursor` → `setSpotlightPosition(x, y, { normalized: true })` hoặc `hideSpotlight()` khi `null`. Lượt mới đặt lại con trỏ về `null`.
- **Lỗi nhỏ đã sửa**: gọi `setSpotlightPosition` khi canvas chưa đo kích thước (khôi phục phiên lúc trang còn ẩn) làm mất vị trí → giờ iframe nhớ lại và áp dụng sau lần đo đầu tiên.
- **Độ tối**: ngoài vùng sáng giờ là **đen kín 100%** (trước đó 96% rồi 98.5%, nét vẽ vẫn lộ mờ). Đo trên Chromium thật: độ sáng trung bình canvas người đoán ≈ 0.07/255 khi không có vùng sáng.
- Chạy thử 3 người chơi trên Chromium thật: người vẽ rê tới (0.25, 0.5) → vùng sáng của người đoán nằm đúng (199, 298) px; rê tới (0.75, 0.5) → (597, 298); chuột của người đoán không tác dụng; người vẽ rời canvas → tối lại; `FINAL_GUESS` vẫn theo; tải lại trang khôi phục đúng vị trí.

## Hai chế độ chơi + menu chính (lượt 7)

**Kiến trúc**
- `src/game-mode.js` (mới): `GameMode` (`draw-guess` | `sequential`), `TIME_OPTIONS_BY_MODE`.
- `src/sequential-game.js` (mới): engine chế độ Vẽ nối tiếp, cài **cùng hợp đồng (duck typing)** với `GarticGame` (`players`, `phase`, `start`, `tick`, `addPlayer`, `removePlayer`, `markDisconnected/Reconnected`, `renamePlayer`, `sendChat`, nét vẽ, `snapshotFor`, `returnToLobby`...) nên `RoomManager` dùng chung mà **không sửa `gartic-game.js`**. Dùng lại `Phase`, `sanitizeStroke` từ engine chế độ 1.
- `src/gartic-room.js`: `validateSettings` thêm `gameMode` (`INVALID_MODE`) và khoảng thời gian theo chế độ; `Room.gameMode`; `roomInfo().gameMode`; `buildGame()` chọn engine theo chế độ; `updateSettings` từ chối đổi chế độ (`MODE_LOCKED`); `finishTurn()` mới. Độ khó (đèn pin) bị ép về `normal` ở Vẽ nối tiếp.
- `src/socket-server.js`: `viewRoom().gameMode` (có trong ack `tham_gia_phong` / `tao_phong`); `viewPlayer` thêm `thuTu`, `trangThaiVe`; `tao_phong` nhận `gameMode`; sự kiện mới `seq:turn_started` (gửi riêng từng người theo vai trò), `seq:turn_ended`, `seq:game_ended`; `seq:finish`. Các sự kiện `draw:*` nay đi qua `toViewers()`: payload có `audience` thì chỉ gửi cho danh sách đó (chế độ 2), không có thì như cũ (cả phòng trừ người vẽ — chế độ 1).
- Lỗi mới: `INVALID_MODE`, `MODE_LOCKED`, `NOT_SUPPORTED`, `NOT_YOUR_TURN`; thông báo `INVALID_TIME` nêu khoảng của cả hai chế độ.

**Client**
- `index.html`: thêm `pageMenu` (2 nút lớn Bắt đầu / Vào phòng), `pageMode` (2 thẻ chế độ), `page1` được dùng lại làm màn hình **Vào phòng** (bỏ nút "Tạo phòng" cũ), trang tạo phòng có ô tên + nhãn chế độ, hai trang mới cho chế độ 2 (`manHinhNoiTiep`, `manHinhKetQuaNoiTiep`) và mục hướng dẫn mới.
- `client.js`: máy trạng thái màn hình `state.screen` (`menu → mode-select → join/create → lobby → playing → result`) gắn vào `document.body.dataset.screen`; `applyGameMode()` đổi phòng chờ theo chế độ của phòng; `congCuVe()` chọn iframe theo chế độ (chế độ 1 dùng `#khungVe`, chế độ 2 dùng `#khungVeNoiTiep`); chat trong trận và hàng đợi nét vẽ tách theo chế độ; `applySnapshot` chuyển phần "đang chơi / kết quả" của phòng nối tiếp cho `SeqMode`; tên người chơi được nhớ trong `localStorage` (`dcts.name`); xuất `window.DCTS` cho module khác. Chế độ 1 giữ nguyên mọi handler.
- `sequential.js` (mới): toàn bộ client chế độ 2 — vai trò drawer/watcher/waiting, đồng hồ, nút Xong (bấm 2 lần), thứ tự vẽ, khôi phục phiên, ghép tranh và tải PNG.
- `drawing/app.js`: API mới `setSequentialStrip({ratio, from, strokes})` (hiện dải đáy chỉ xem ở mép trên, cắt nét của người chơi dưới đường phân cách), `hasSequentialStrip()`, `setSequentialNextHint(ratio)`. Nếu không gọi các hàm này, bảng vẽ chạy y như cũ (chế độ 1).
- `styles.css`: menu, thẻ chế độ, màn hình chơi/kết quả chế độ 2, responsive (≤720px một cột), tôn trọng `prefers-reduced-motion`; thanh trên cùng ẩn chữ thương hiệu ở màn hình ≤430px để các nút không bị xuống dòng. Theme sáng/tối dùng chung biến màu sẵn có.

**Quyết định thiết kế đáng chú ý**
- Người **chưa tới lượt** không nhận nét vẽ hay dải đáy (server lọc), người **đã vẽ xong** được xem trực tiếp: giữ bất ngờ nhưng vẫn "đồng bộ thời gian thực" như yêu cầu.
- Dải đáy gửi cho người vẽ là các nét **đã cắt** theo biên dải, không phải toàn bộ bức vẽ trước.
- Ghép tranh dựng từ **vector** ở client (không dùng ảnh chụp) → chất lượng đầy đủ, không phụ thuộc kích thước màn hình của từng người.
- Nút **Tải PNG** chỉ nằm trên màn hình kết quả của chế độ nối tiếp.

**Kiểm thử**
- Thêm `tests/sequential.test.js` (14) và `tests/sequential-client.test.js` (5). Tổng **78 test**, toàn bộ đạt; 59 test cũ không đổi.
- Chạy thử trên Chromium thật với 3 người: menu → chọn chế độ → tạo phòng → hai người vào bằng mã (tự nhận đúng chế độ, không qua màn hình chọn chế độ) → chơi đủ 3 phần → bức tranh ghép 1200×2376 px tải về được, đường nét liên tục qua các mối nối; tải lại trang giữa lượt khôi phục đúng. Chế độ Vẽ & Đoán chạy lại qua menu mới: vai trò, từ khoá, chat, đèn pin, chấm điểm đều như cũ. Không có lỗi JS; không tràn ngang trên màn hình 390px.

## Đăng ký chế độ thứ ba "Vẽ chồng lớp" (lượt 8) — chỉ đăng ký + giao diện chọn

- `src/game-mode.js`: thêm `GameMode.LAYERED = 'layered'`, `PLAYABLE_GAME_MODES` (chế độ đã có lối chơi: hai chế độ cũ), khoảng thời gian tạm thời `1–5` phút cho `layered`.
- `src/gartic-room.js`: độ khó chỉ giữ ở `draw-guess` (các chế độ khác ép `normal`); `startGame()` trả `MODE_NOT_READY` nếu chế độ không nằm trong `PLAYABLE_GAME_MODES`; phòng `layered` tạm dùng `GarticGame` làm vỏ phòng chờ (chưa có engine riêng). `room.gameMode` vẫn là nguồn sự thật và đi theo `roomInfo` → `viewRoom` → ack/`phong_cap_nhat`/snapshot như hai chế độ kia.
- `src/socket-server.js`: thông báo lỗi `MODE_NOT_READY` bằng tiếng Việt.
- `public/index.html`: thẻ thứ ba "🗂️ Vẽ chồng lớp" (nhãn "Sắp ra mắt") ở màn hình chọn chế độ.
- `public/client.js`: `GAME_MODES.LAYERED`, `MODE_INFO.layered`, `normalizeGameMode()` thay cho các phép so sánh hai nhánh (giữ đúng `layered` khi khôi phục phiên), `PLAYABLE_MODES` để khoá nút Bắt đầu ở phòng chờ kèm ghi chú.
- `public/styles.css`: lưới thẻ chế độ tự co (`auto-fit`) để vừa 3 thẻ ở desktop và 1 cột ở điện thoại.
- **Không** có logic chơi nào của `layered`. Hai chế độ cũ không đổi: 78 test cũ vẫn đạt; thêm `tests/layered-mode.test.js` (7) → tổng **85 test**; chạy lại trọn luồng Vẽ & Đoán và Vẽ nối tiếp trên Chromium thật đều như trước.

Không chỉnh sửa file gốc trong ZIP bạn gửi; đây là một thư mục kết quả riêng để bạn kiểm tra trước khi thay thế dự án cũ.

## Chế độ 3 "Vẽ chồng lớp" — bộ khung server (lượt 9)

- `src/layered-game.js` (mới): `LayeredGame` + `LayeredPhase` (`LOBBY → DRAWING → HANDOFF → REPLAY → RESULT`), thứ tự người vẽ xáo trộn (`order`), `currentIndex`, `layers: [{ playerId, playerName, strokes }]`, `storeLayer()`, `finishTurn()`, `tick()`, chat, giữ chỗ / rời phòng, `snapshotFor()`. Cùng "hợp đồng" duck typing với hai engine kia.
- `src/gartic-room.js`: `buildGame()` tạo `LayeredGame` cho `layered`; thêm `atResults(game)` để `continueRoom` / chuyển host hiểu cả `GAME_END` (chế độ 1–2) lẫn `RESULT` (chế độ 3).
- `src/game-mode.js`: `layered` đã nằm trong `PLAYABLE_GAME_MODES` → server bắt đầu được trận.
- `src/socket-server.js`: sự kiện `layered:turn_started`, `layered:role`, `layered:handoff`, `layered:replay_started`, `layered:game_ended`; socket `layered:finish`; đồng hồ `dong_ho` chạy cả ở `HANDOFF` / `REPLAY`.
- **Chưa làm (cố ý)**: đồng bộ nét vẽ (các hàm nét là stub trả `false`), thấy lớp trước, phát lại thật (`REPLAY` hiện chỉ đếm `replayTime` giây), màn hình client. Nút Bắt đầu ở client vẫn khoá (`PLAYABLE_MODES` trong `public/client.js`) cho tới khi có giao diện.
- Test: `tests/layered-game.test.js` (14 test mới), `tests/layered-mode.test.js` cập nhật 2 test (layered nay bắt đầu được). Tổng **100 test**, đều đạt.

## Chế độ 3 — lưu lớp & chuyển canvas giữa các lượt (lượt 10)

- `src/layered-game.js`: người vẽ ghi nét vào **bản nháp** (`draft`); hết lượt (Xong / hết giờ / rời phòng / thiếu người) toàn bộ nét được gộp thành **một lớp** `{ playerId, playerName, strokes }` và nối vào `layers` theo thứ tự lượt. Lớp đã lưu là bất biến (undo / redo / xoá chỉ đụng tới nháp). Nét đang kéo dở được chốt vào lớp.
- Chỉ người vẽ của lượt hiện tại (pha `DRAWING`) ghi được nét; người khác, pha `HANDOFF` / `REPLAY` đều bị từ chối. Nét của người vẽ được chuyển trực tiếp cho người xem (`draw:*`, loại người vẽ theo `from`).
- Kiểm nét: dùng lại `sanitizeStroke` (màu, cỡ, toạ độ 0..1, tool), làm tròn 4 chữ số, id phải **duy nhất trên toàn canvas** (trùng thì từ chối), trần số nét / điểm mỗi nét / điểm mỗi lớp (`maxStrokes`, `maxStrokePoints`, `maxLayerPoints`). `storeLayer()` chạy lại sanitize một lần nữa và lưu bản sao.
- Đầu mỗi lượt `layered:turn_started` gửi riêng từng người `{ vaiTro, layers: [toàn bộ lớp đã xong], ... }`. Sự kiện `layered:role` được gộp vào `vaiTro` và không còn nữa. Snapshot khôi phục phiên có `layered.layers` + `layered.strokes` (nháp) + `layered.liveStroke`.
- Thay đổi so với lượt 9: nét của các lớp **không còn bị giấu tới REPLAY** — mọi người thấy canvas đầy đủ ở mỗi lượt.
- Test: `tests/layered-game.test.js` mở rộng (28 test). Tổng **111 test**, đều đạt.

## Chế độ 3 — đồng bộ nét vẽ thời gian thực (lượt 11)

- Dùng lại nguyên giao thức Vẽ & Đoán, không thêm sự kiện mới: `draw:stroke-start` / `draw:stroke-points` / `draw:stroke-end` / `draw:undo` / `draw:redo` / `draw:clear`. Server chỉ nhận từ người vẽ của lượt (pha `DRAWING`) và phát cho mọi người khác trong phòng; người vẽ không nhận lại nét của mình, người ngoài phòng không nhận gì.
- Người xem gửi bất kỳ sự kiện nét nào đều bị bỏ (không phát lại, không chèn điểm vào nét của người vẽ). `layered:finish` từ người xem trả `NOT_YOUR_TURN`.
- Hết lượt: nét đang kéo dở được chốt (`draw:stroke-end` tới người xem) **trước** `layered:handoff`, rồi lớp được lưu và đưa vào `layered:turn_started` của lượt sau. Nét đến muộn từ người vẽ cũ bị bỏ.
- Khác biệt duy nhất so với chế độ 1: `draw:clear` ở chế độ 3 mang `{ scope: 'draft' }` — client chỉ xoá nét của lượt đang vẽ, không xoá các lớp đã hoàn thành. Chế độ 1–2 vẫn không có payload.
- `tests/layered-sync.test.js` (6 test) chạy Socket.IO server + client thật. Tổng **117 test**, đều đạt (chạy 3 lần liên tiếp, ổn định).

## Chế độ 3 — client Vẽ chồng lớp (lượt 12)

**Client** (`public/layered.js`, mới — cùng khuôn với `sequential.js`, dùng chung `window.DCTS`)
- Vai trò trong một lượt, lấy từ `layered:turn_started.vaiTro` + trạng thái của mình trong `order`: **người vẽ** (thấy mọi lớp trước, vẽ chồng lên, nút ✅ Xong bấm 2 lần → `layered:finish`), **chưa tới lượt** (xem trực tiếp, hiện số thứ tự của mình), **đã vẽ xong** (xem trực tiếp các lớp sau).
- Nét vẽ dùng lại giao thức `draw:*` của chế độ 1: người vẽ gửi, `client.js` áp nét của người khác lên iframe của chế độ 3 (`khungVeLop`). `draw:clear` mang `{ scope: 'draft' }` → `clear()` chỉ xoá lớp đang vẽ.
- **HANDOFF**: biểu ngữ đếm ngược ("Tiếp theo: BẠN (2s)"), khoá bảng vẽ của người vừa nộp; cột "Các lớp đã xong" cập nhật ngay từ `order`. Đầu lượt kế tiếp, `layered:turn_started.layers` đặt lại nền bằng bản chính thức của server.
- **REPLAY** (từ lượt 13 do client phát, xem mục "Chế độ 3 — hoàn thiện" bên dưới): client tự hiện lần lượt từng lớp (`setLayeredBase(layers.slice(0, k))`, tối thiểu 350 ms/lớp, bỏ qua animation khi `prefers-reduced-motion`).
- **RESULT**: xếp chồng toàn bộ lớp vào một canvas 1200×900 (mỗi lớp một bitmap riêng), danh sách lớp từ dưới lên, **Tải PNG**, Tiếp tục / Rời.
- Khôi phục phiên: `applySnapshot` dựng lại nền (`layered.layers`), nháp (`strokes` + `liveStroke`), đồng hồ, vai trò; ở `REPLAY` / `RESULT` dựng đúng màn hình tương ứng.

**Bảng vẽ iframe** (`public/drawing/app.js`): API mới `setLayeredBase(layers|null)`, `hasLayeredBase()`, `getLayeredBaseCount()`. Các lớp nền được ghép sẵn vào một bitmap; nét của người đang vẽ nằm trên cùng. **Tẩy** ở chế độ này dùng `destination-out` trên bitmap của riêng lớp, vì tẩy gốc là nét trắng đục sẽ phủ trắng cả các lớp bên dưới. Xem trước nét tẩy là vệt xám mờ; tẩy thật áp khi nhả chuột (người xem: ghép lại mỗi khung hình). Không gọi `setLayeredBase` thì bảng vẽ chạy y như cũ (chế độ 1–2 không đổi).

**`client.js` / HTML / CSS**: hai màn hình mới `manHinhLop`, `manHinhKetQuaLop` (đăng ký trong `PAGES` / `SCREEN_OF`), chọn iframe + khung chat theo `gameMode === 'layered'`, route snapshot sang `LayeredMode.applySnapshot`, `PLAYABLE_MODES` thêm `layered` (nút Bắt đầu mở khoá), bỏ nhãn "Sắp ra mắt" ở thẻ chế độ, hàng đợi nét của iframe chế độ 1 chỉ đổ khi đang ở chế độ 1. Tái dùng lớp CSS `seq-*`; thêm vài lớp `ly-*`.

**Kiểm thử**: `tests/layered-client.test.js` (5 test, canvas giả). Ngoài ra chạy thử trên Chromium thật với iframe bảng vẽ thật và socket giả (51 kiểm tra: vai trò, nét trực tiếp, lớp trước hiện sẵn, tẩy không đục lớp dưới, nút Xong, chuyển lượt, xem lại, kết quả + tải PNG, khôi phục phiên, không lỗi JS; không tràn ngang ở 390px). (Lúc đó môi trường chưa có `express` / `socket.io`; các bài test server và E2E thật được chạy ở lượt hoàn thiện bên dưới.)

## Chế độ 3 — gia cố, replay thật và đóng gói ba chế độ (lượt 13+)

**Replay thật** (`src/layered-game.js`, `public/layered.js`)
- Pha `REPLAY` do **client** phát time-lapse (1x/2x/4x, tạm dừng, bỏ qua). Mỗi người gửi `layered:replay_done`; mọi người còn trực tuyến xong → `RESULT`. Server chỉ giữ trần giờ: `max(5s, ước tính phát lại + 45s)`, tối đa 240s (`estimateReplayMs()`, `replayGraceTime`, `replayMaxTime`). Canvas rỗng giữ tối thiểu 5s. Người mất kết nối không bị chờ; người rời phòng **không** cắt ngang replay của người khác.
- `socket-server.js`: sự kiện `layered:replay_done` (ack, sai chế độ → `NOT_SUPPORTED`, sai pha → `NOT_REPLAY_PHASE`); `RoomManager.playAgain()` (nội bộ/test) + sự kiện `yeu_cau_van_moi` (tương thích; hiện dùng chung luồng xác nhận ở lại, đủ 3 phiếu mới về phòng chờ).

**Gia cố**
- Token phiên tách khỏi `playerId` công khai và bị thu hồi khi rời phòng (trước đây người xem có thể khôi phục phiên bằng id của người vẽ). Lớp đã nộp bị đóng băng sâu; undo/redo theo id nét; id nét duy nhất toàn canvas; token bucket + trần điểm/nét/lớp/lần mở nét; nét bị từ chối chỉ báo cho người vẽ (`layered:stroke_rejected`).
- Người rớt mạng đúng lượt được dời xuống cuối hàng một lần (`requeued`) rồi mới bị bỏ qua; chốt nét đang kéo dở khi mất kết nối; banner cho người xem. Phần giải phóng bộ nhớ: undo hoàn ngân sách điểm, canvas/bitmap dùng lại và trả ngay.
- Điện thoại: canvas lên đầu, iframe ôm nội dung, nút ≥ 44px, gộp gói điểm (~25 lần/giây), xác nhận hai lần khi "Xóa toàn bộ".
- Test: `layered-game` (34), `layered-sync` (6), `layered-hardening` (24), `layered-security` (5), `layered-client` (20).

## Hoàn tất ba chế độ — kiểm tra chạy chung và đóng gói (lượt cuối)

- **Không đổi logic game.** Chỉ cập nhật tài liệu, chú thích lỗi thời (các dòng "bộ khung" trong `layered-game.js`, `game-mode.js`, `gartic-room.js`, `socket-server.js`) và thông báo `INVALID_TIME` (nêu cả Vẽ chồng lớp: 1–5 phút).
- `tests/three-modes.test.js` (12 test, Socket.IO thật): ba phòng song song, cô lập sự kiện và nét vẽ giữa các phòng, thao tác sai chế độ bị từ chối, đổi chế độ giữa các phòng của một người chơi, chế độ bị khoá với cả host, ván mới của layered, khôi phục phiên đúng chế độ, nhất quán thẻ chọn / khoảng thời gian / script / id giữa `index.html`, `client.js` và server. Đã kiểm chứng bằng đột biến có chủ đích (phát `game_ended` cho mọi phòng, relay nét ra mọi phòng, bỏ chốt sai chế độ, xoá thẻ chế độ khỏi UI) — cả bốn đều bị test bắt.
- `tests/e2e/three-modes.js` (Chromium thật, chuột thật, cùng phiên không tải lại trang): layered → sequential → draw-guess → layered. Kết quả: mỗi chế độ đúng màn hình chơi/kết quả, chỉ bảng vẽ của chế độ đang chơi nhận nét, bảng của ván trước của cùng chế độ bắt đầu trống, về menu sạch, không lỗi JS. Lưu ý quan sát được: iframe của chế độ khác **giữ lại nét của ván trước** khi ẩn (vô hại vì bị xoá khi chế độ đó bắt đầu lượt mới).
- Sửa script E2E cũ: `disconnect-host.js` dùng id không còn tồn tại (`lySkipBtn`, `lyReplayBar` → `lyReplaySkip`, `lyReplay`); cả `disconnect-host.js` và `layout-touch.js` thỉnh thoảng hỏng bước vẽ chạm đầu tiên do đo toạ độ ngay khi cuộn → dùng cuộn tức thì + đo lại và chờ số nét ổn định.
- Tổng lúc đó: **190 test** (178 + 12), đều đạt.

## Chế độ 3 — bỏ pha chuyển lượt, giữ kín quá trình vẽ (lượt sau cùng)

Hai thay đổi hành vi theo yêu cầu: (1) **không còn thời gian chuyển giữa các người vẽ**; (2) **người xem không thấy quá trình vẽ**, chỉ xem time-lapse toàn bộ bức tranh ở cuối ván.

**Server (`src/layered-game.js`, `src/socket-server.js`)**
- Bỏ pha `HANDOFF` và cấu hình `handoffTime`: `endTurn()` nộp lớp rồi gọi thẳng `beginTurn(next)` (hoặc `beginReplay()` nếu hết người). Các pha còn lại: `LOBBY → DRAWING → REPLAY → RESULT`.
- Sự kiện `layered:handoff` được thay bằng `layered:turn_ended` (chỉ báo "lớp đã lưu", kèm `lyDo`: `timeout` | `finished` | `drawer_left`); gói `layered:turn_started` / `layered:replay_started` tới ngay sau đó trong cùng một tick.
- Giữ kín: engine **không còn phát** `draw:start|points|end|undo|redo` và `canvas_cleared` cho ai; nét chỉ được ghi vào bản nháp rồi trở thành một lớp khi nộp. `snapshotFor()` chỉ trả `strokes` / `liveStroke` cho đúng người vẽ (người xem nhận rỗng) nên không thể xem lén bằng cách tải lại trang / khôi phục phiên.
- `removePlayer()`: nếu thiếu người trong lúc `DRAWING` thì `endGame` ngay (không `endTurn` trước, tránh mở lượt kế rồi nộp nhầm một lớp rỗng). Người đang offline đúng lúc tới lượt vẫn được dời xuống cuối hàng một lần (`requeued`), nay áp dụng ngay khi lượt chuyển vì không còn khoảng đệm.

**Client (`public/layered.js`)**
- Bỏ giao diện chuyển lượt (biểu ngữ "Tiếp theo…", nhãn "CHUYỂN LƯỢT"); `onHandoff` → `onTurnEnded` (chốt gói điểm cuối, khoá bảng vẽ người vừa nộp). Người xem thấy lớp đã hoàn thành làm nền, chữ "đang vẽ (được giữ kín)" và hướng dẫn rằng time-lapse sẽ phát ở cuối ván. Tiêu đề danh sách đổi thành "Các lớp (✏️ = đang vẽ)".

**Test**: viết lại các test gắn với hành vi cũ (`layered-game`, `layered-sync`, `layered-security`, `layered-hardening`, `three-modes`) để khẳng định hành vi mới: không có sự kiện vẽ nào tới người xem, nét vẫn được ghi đúng vào lớp (kể cả undo/redo/clear, nét kéo dở khi hết giờ), người xem không chèn/chốt nét hộ người vẽ, snapshot của người xem không chứa nháp, lượt kế bắt đầu ngay (< 1 giây). E2E trình duyệt thật: `three-modes.js` kiểm người xem không thấy nét nào, không có biểu ngữ chuyển lượt, lượt kế bắt đầu ngay; `layout-touch.js` / `disconnect-host.js` đổi từ "người xem thấy nét" sang "người xem không thấy nét".
- Tổng lúc đó: **191 test**, đều đạt.

## Chế độ 3 — time-lapse liền mạch, không hiện tên người vẽ

Yêu cầu: phần time-lapse cuối ván phải liên tục, không bị ngắt để hiện tên người vẽ.

- **Client (`public/layered.js`, `index.html`, `styles.css`)**: gỡ thẻ tên to giữa màn hình (`lyReplayTitle`) và nhãn tên góc trái (`lyReplayTag`) khỏi khung hình phát lại; bỏ hằng `RP.INTRO` (1 giây thẻ tên mỗi lớp) và `RP.LAYER_HOLD` (0,35 giây nghỉ sau mỗi lớp) nên `buildReplayTimeline()` nối thẳng lớp sau vào lớp trước (chỉ còn `END_HOLD` giữ khung hình cuối). Lớp không có nét nào có độ dài 0 và bị lướt qua tức thì (vòng `settle()` đã xử lý sẵn). Âm báo `turnStart` mỗi lần đổi lớp cũng bỏ vì gắn với thẻ tên. Danh sách lớp bên cạnh vẫn đánh dấu lớp đang phát (nằm ngoài khung hình). Nhãn "Lớp x/y" cố định ở tiêu đề bị ẩn trong lúc xem lại vì không còn đúng.
- **Server (`src/layered-game.js`)**: `estimateReplayMs()` không còn cộng 1,35 giây/lớp cho thẻ tên + nghỉ (chỉ là trần giờ dư nên không đổi hành vi).
- **Test**: `layered-client.test.js` cập nhật (23 test): lớp nối liền nhau, nét đầu bắt đầu đúng lúc lớp bắt đầu, lớp rỗng dài 0 và player không kẹt, không còn lớp phủ tên trong HTML/CSS/JS. E2E `three-modes.js` cho phát lại thật (không bấm Bỏ qua): khung hình chỉ có canvas + nút tạm dừng, không mẫu nào chứa tên người chơi, thanh tiến độ chạy.

- Tổng hiện tại: **194 test**, đều đạt.
