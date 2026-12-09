# TriSketch

Game vẽ trực tuyến nhiều người chơi, giao diện tiếng Việt, gồm **3 chế độ**:

| Chế độ | Cách chơi |
| --- | --- |
| 🎨 **Vẽ & Đoán** | Một người vẽ từ khoá, cả phòng đoán để ghi điểm. |
| 🧩 **Vẽ nối tiếp** | Mỗi người vẽ tiếp một phần; chỉ người đầu tiên thấy chủ đề. |
| 🗂️ **Vẽ chồng lớp** | Mỗi người vẽ chồng một lớp; chỉ người đầu tiên thấy chủ đề. |

Server là nguồn sự thật duy nhất: thời gian, lượt vẽ, đáp án, điểm, quyền vẽ và trạng thái phòng đều do server quyết định.

## Công nghệ

- Node.js >= 18
- Express + Socket.IO
- HTML/CSS/JavaScript thuần, Canvas API — không framework, không build step
- Dữ liệu phòng lưu trong bộ nhớ (không cần database)

## Cài đặt & chạy

```bash
npm install
npm start          # production
npm run dev        # tự khởi động lại khi sửa code
```

Mặc định server chạy tại `http://localhost:3000`.

| Biến môi trường | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `PORT` | `3000` | Cổng HTTP/Socket.IO |
| `HOST` | `0.0.0.0` | Địa chỉ bind |
| `PUBLIC_BASE_URL` | `http://localhost:PORT` | Gốc của link mời phòng |
| `CORS_ORIGIN` | tắt | Origin được phép kết nối Socket.IO |

Kiểm tra nhanh: `GET /health`.

## Luồng chơi

### Tạo / vào phòng

- Phòng có mã **6 chữ số**, tối thiểu **3** và tối đa **10** người.
- Link mời: `/join/<mã>` → tự điền mã phòng.
- Nếu đang ở phòng khác, mở link mời sẽ hiện hộp thoại xác nhận chuyển phòng.
- Chế độ chơi được chốt khi tạo phòng và không đổi được.
- Tên hiển thị không được trùng với người đang kết nối.
- Mất kết nối: server giữ chỗ **30 giây** để khôi phục phiên.
- Host rời hẳn: quyền host chuyển cho một người còn lại.

### 🎨 Vẽ & Đoán

- Host chọn **1–6 phút** mỗi lượt (bước 1 phút).
- Hết giờ vẽ: người đoán có thêm **60 giây** bonus.
- Gợi ý mở dần mỗi **20 giây**, tối đa một nửa số chữ cái.
- Đáp án phân biệt dấu tiếng Việt; đoán sai chờ **10 giây**.
- Điểm mỗi lượt tối đa **10**:
  - Người đoán: `10 × (1 − t/T) × (1 − 0.2 × (r−1)/(G−1))`
  - Người vẽ: `(10/G) × Σ(1 − tᵢ/T)`
- Chế độ **Khó**: người đoán chỉ thấy vùng sáng quanh con trỏ người vẽ.
- Tố cáo: giới hạn chung của phòng, bình chọn 20 giây, cần tối thiểu 2 phiếu và 2/3 đồng ý.

### 🧩 Vẽ nối tiếp

- Mỗi người vẽ đúng một phần, thứ tự ngẫu nhiên.
- Thời gian **5–15 phút/người**, bước **2 phút**.
- **Chỉ người vẽ đầu tiên thấy chủ đề.** Người sau chỉ thấy dải đáy tranh của người trước.
- Bấm **Xong** hai lần để khoá phần của mình.
- Người chưa tới lượt không nhận nét vẽ của người đang vẽ.
- Cuối ván ghép thành một bức tranh dài, xem time-lapse và tải PNG.

### 🗂️ Vẽ chồng lớp

- Mỗi người vẽ đúng một lớp, thứ tự ngẫu nhiên.
- Thời gian **5–15 phút/người**, bước **2 phút**.
- **Chỉ người vẽ đầu tiên thấy chủ đề.** Người sau thấy các lớp đã hoàn thành và vẽ chồng lên.
- Quá trình vẽ được giữ kín; chỉ lớp đã nộp mới hiện cho người khác.
- Cuối ván xem time-lapse toàn bộ tranh và tải PNG.

### Kết thúc ván & ở lại phòng

- Mọi người bấm **Ở lại phòng** để xác nhận.
- Host bấm **Ván mới** cũng được tính **+1 xác nhận**.
- Cần đủ **3 xác nhận, tính cả host**:
  - Chưa đủ: phòng vẫn ở màn kết quả.
  - Đủ: tự động về **phòng chờ**, không vào ván mới ngay.
- Host bấm **Bắt đầu** trong phòng chờ để chơi ván mới.
- Áp dụng cho cả 3 chế độ.

## Cấu trúc dự án

```text
.
├── server.js                 # khởi động Express + Socket.IO
├── src/
│   ├── socket-server.js      # cầu nối Socket.IO ↔ RoomManager
│   ├── gartic-room.js        # phòng, host, vào/rời, giữ chỗ, chuyển phòng
│   ├── game-mode.js          # danh sách chế độ & thời gian hợp lệ
│   ├── gartic-game.js        # engine Vẽ & Đoán
│   ├── sequential-game.js    # engine Vẽ nối tiếp
│   ├── layered-game.js       # engine Vẽ chồng lớp
│   ├── drawing-vocab.js      # chủ đề cho 2 chế độ vẽ nối tiếp/chồng lớp
│   └── words.js              # kho từ khoá Vẽ & Đoán
├── public/
│   ├── index.html            # toàn bộ màn hình + modal
│   ├── client.js             # điều hướng, phòng, Vẽ & Đoán
│   ├── sequential.js         # UI/logic Vẽ nối tiếp
│   ├── layered.js            # UI/logic Vẽ chồng lớp
│   ├── sound.js              # hiệu ứng âm thanh
│   ├── styles.css            # giao diện responsive
│   └── drawing/              # iframe bảng vẽ dùng chung
└── tests/                    # unit + socket integration + e2e tuỳ chọn
```

## Hợp đồng mạng (tóm tắt)

### Client → Server

| Nhóm | Sự kiện |
| --- | --- |
| Phòng & phiên | `tao_phong`, `tham_gia_phong`, `chuyen_phong`, `khoi_phuc_phien`, `roi_phong`, `xin_ma_phong` |
| Host | `cap_nhat_cai_dat`, `bat_dau_tran_dau`, `yeu_cau_choi_tiep` / `yeu_cau_van_moi` |
| Vẽ & Đoán | `doan_tu_khoa`, `tin_nhan_chat`, `tao_to_cao`, `bo_phieu_to_cao` |
| Nét vẽ | `draw:stroke-start`, `draw:stroke-points`, `draw:stroke-end`, `draw:undo`, `draw:redo`, `draw:clear`, `draw:cursor` |
| Vẽ nối tiếp / chồng lớp | `seq:finish`, `layered:finish`, `layered:replay_done` |

### Server → Client

| Nhóm | Sự kiện |
| --- | --- |
| Trạng thái phòng | `phong_cap_nhat`, `cap_nhat_danh_sach_nguoi_choi`, `ve_phong_cho`, `chu_phong_moi`, `xoa_lich_su_chat`, `nguoi_choi_vao`, `nguoi_choi_roi`, `nguoi_choi_o_lai` |
| Vẽ & Đoán | `chuyen_luot_ve`, `tu_khoa`, `goi_y_tu_khoa`, `doan_dung`, `doan_sai`, `doan_cuoi`, `ket_thuc_luot`, `ket_thuc_game_dau` |
| Vẽ nối tiếp | `seq:turn_started`, `seq:turn_ended`, `seq:game_ended` |
| Vẽ chồng lớp | `layered:turn_started`, `layered:turn_ended`, `layered:replay_started`, `layered:game_ended`, `layered:stroke_rejected` |
| Nét vẽ | `draw:stroke-start`, `draw:stroke-points`, `draw:stroke-end`, `draw:undo`, `draw:redo`, `draw:clear`, `draw:cursor` |
| Riêng tư / phiên | `khoi_phuc_thanh_cong`, `phien_da_thay_the`, `bi_loai`, `loi_he_thong` |

Payload gửi xuống client dùng nhãn tiếng Việt: `ten`, `diem`, `laChuPhong`, `idPhong`, `chuDe`, `vaiTro`…

## Kiểm thử

```bash
npm test
```

Bộ test hiện có **234 test**, bao gồm:

- luật chơi, tính điểm, gợi ý, tố cáo;
- phòng, host, giữ chỗ 30 giây, chuyển phòng, xác nhận ở lại;
- cả 3 engine và sự kiện Socket.IO;
- chủ đề bí mật chỉ người vẽ đầu tiên thấy;
- đồng bộ nét vẽ, replay, bảo mật phiên;
- kiểm tra tĩnh UI: id duy nhất, script tồn tại, thời gian khớp server.

### E2E trình duyệt (tuỳ chọn)

Cần Playwright + Chromium:

```bash
npm i -D playwright
npx playwright install chromium
node tests/e2e/three-modes.js
node tests/e2e/disconnect-host.js
node tests/e2e/layout-touch.js
```

## Ghi chú vận hành

- Mọi trạng thái phòng nằm trong bộ nhớ process; khởi động lại server sẽ mất phòng.
- Phù hợp demo, học tập và nhóm nhỏ.
- Nếu triển khai thật cần thêm: HTTPS/reverse proxy, persistence, giới hạn tần suất toàn cục, giám sát và chính sách lưu trữ.
- Token khôi phục phiên nằm trong `localStorage`; không chia sẻ token.
- Không có build step: chỉnh file trong `public/` rồi tải lại trang.
