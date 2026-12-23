# Christmas Raid Boss 🎄

Web app cho event raid boss Giáng sinh (**Cây thông Noel 50.000.000 HP**), chạy trên Node.js + PostgreSQL (dễ deploy miễn phí lên Render.com).

## Tính năng
- **Người chơi (`/`)**: thanh HP boss cập nhật định kỳ, đếm ngược hạn sự kiện, form gửi kết quả (Discord, tên game, chọn Arcaea/Phigros, ảnh chụp), tra cứu lượt đánh theo mã submit, bảng xếp hạng.
- **Chống spam & gian lận**: mỗi tài khoản Discord chờ **5 phút** giữa 2 lần submit; ảnh trùng (SHA-256) bị từ chối tự động; hết hạn (`23:59 25/12/2026` giờ VN) hoặc HP về 0 thì đóng form.
- **Công thức dame**:
  - Arcaea: `floor(Score / 10)`
  - Phigros: `Accuracy × 1.000.000` (tính số nguyên theo phần vạn × 100)
  - Dame hợp lệ `> 0`; dame `> 1.000.000` quy về `1.000.000`.
- **Rơi EXP**: mỗi lượt duyệt quay 1 lần hệ số `0.01` (1%), `0.001` (9%), `0.0001` (30%), `0.00001` (60%). `EXP = floor(dame_áp_dụng × hệ số)`. Đòn kết liễu dùng HP còn lại.
- **Admin (`/admin`, Basic Auth)**: duyệt/từ chối hàng chờ, xem phóng to ảnh, nhập điểm và xem trước dame, xuất Excel (`.xlsx`) 3 sheet `LuotDame`, `VatPham`, `NguoiChoi`.

## Deploy lên Render.com (miễn phí)
1. Vào [dashboard.render.com](https://dashboard.render.com) → **New +** → **Blueprint**.
2. Chọn repo này → bấm **Apply**. Render tự tạo Web Service + PostgreSQL miễn phí theo `render.yaml`.
3. Vào service `christmas-raid-boss` → **Environment** → xem hoặc đổi `ADMIN_PASSWORD` (và chỉnh `EVENT_END`, `BOSS_HP`, `COOLDOWN_SECONDS` nếu cần).
4. Mở URL Render:
   - Người chơi: `https://<app>.onrender.com/`
   - Admin: `https://<app>.onrender.com/admin` (đăng nhập bằng `ADMIN_USER` / `ADMIN_PASSWORD`).

## Chạy local
```bash
npm install
DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres ADMIN_PASSWORD=secret npm start
```

## Chạy test
```bash
DATABASE_URL=postgres://postgres:pw@localhost:5432/postgres npm test
```
