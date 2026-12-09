# E2E trên trình duyệt di động (tuỳ chọn)

Không nằm trong `npm test` (cần Playwright + Chromium). Mỗi script tự dựng server, mở 3–4 "điện thoại" (390×844, cảm ứng)
và chơi một ván Vẽ chồng lớp thật:

    npm i -D playwright && npx playwright install chromium
    node tests/e2e/layout-touch.js      # bố cục, vẽ bằng chạm thật, nút >= 44px, xác nhận xoá
    node tests/e2e/disconnect-host.js   # người vẽ rớt mạng + khôi phục, người xem gian lận, chuyển host, < 3 người
    node tests/e2e/viewer-banner.js     # người xem thấy "X mất kết nối"
    node tests/e2e/memory.js            # canvas lớn được trả bộ nhớ khi rời / về phòng chờ
    node tests/e2e/three-modes.js       # chơi liên tiếp cả 3 chế độ trong cùng một phiên trình duyệt (chuột thật)
