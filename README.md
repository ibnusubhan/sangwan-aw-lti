# 🏭 Real-Time Production Line & Andon Monitoring (`sangwan-aw-lti`)

Aplikasi web monitoring produksi dan *Units Per Hour* (UPH) *real-time* untuk lini produksi **AW** dan **LTI** menggunakan **Node.js**, **Express**, **EJS**, dan **PostgreSQL**, lengkap dengan layar TV Andon terpisah, akses QR tablet per lini, serta ekspor laporan Excel.

---

## ✨ Fitur Utama

* **📺 Dedicated Smart TV Andon Displays (`/tv`, `/tv/aw`, `/tv/lti`)**
  * Tampilan layar besar yang dioptimalkan untuk *auto-slide* dan pemantauan *real-time* lini produksi AW dan LTI.
* **📱 QR Code Tablet Access per Production Line**
  * Akses cepat berbasis QR code via tablet untuk operator/leader di 6 lini AW dan 3 lini LTI.
* **📋 Master Part, Daily Plan & OK/NG Actual Input**
  * Pengelolaan master part (pencarian, kapasitas per box, impor & ekspor Excel), input plan harian beserta *remark* dan *edit plan*, serta pencatatan aktual **OK** dan **NG**.
* **⏰ Shift Reset (`07:00` WIB) & `Asia/Jakarta` Timezone Logic**
  * Pengaturan siklus shift harian dengan *auto-reset* pukul 07:00 WIB dan konsistensi zona waktu `Asia/Jakarta`.
* **🔐 Role-Based Access (`SUPER_USER` & `LEADER`) & Excel Reports**
  * Kontrol akses peran pengguna serta ekspor laporan produksi ke Excel beserta *log* aktivitas.

---

## 🛠️ Tech Stack

* **Backend:** Node.js, Express.js
* **Templating & Frontend:** EJS, HTML5, CSS3, JavaScript
* **Database:** PostgreSQL
* **Process & Deployment:** PM2, Windows Server / Local Network

---

## 🚀 Cara Menjalankan di Lokal

### 1. Clone Repositori
```bash
git clone [https://github.com/ibnusubhan/sangwan-aw-lti.git](https://github.com/ibnusubhan/sangwan-aw-lti.git)
cd sangwan-aw-lti


2. Install Dependensi
Bash
npm install
3. Konfigurasi Environment (.env)
Buat file .env berdasarkan konfigurasi lokalmu (koneksi database PostgreSQL, port aplikasi, dan session secret), lalu pastikan .env serta node_modules/ tercantum di .gitignore.

4. Jalankan Aplikasi
Bash
npm start
atau menggunakan PM2:

Bash
pm2 start ecosystem.config.js