# Render Studio

Situs statis untuk merender project Remotion menjadi MP4 memakai **GitHub Actions di akun GitHub milik pengunjung sendiri**. Tidak ada server perantara. Situs hanya mengendalikan pekerjaan lewat GitHub API, menyimpan token di `localStorage` browser, lalu membaca hasil dari repo mesin milik pengguna.

## Isi folder

```text
index.html              halaman utama dengan pratinjau video
css/style.css           gaya visual responsif
js/app.js               logika sisi browser
fonts/                  font self hosted
assets/                 video pratinjau home
vercel.json             konfigurasi cache untuk Vercel
engine/workflow.yml     template workflow GitHub Actions
engine/render.mjs       pipeline unzip, bundle, render, push hasil
engine/failsafe.mjs     penulis status akhir saat job dibatalkan atau gagal
engine/package.json     dependensi mesin render
engine/package-lock.json lockfile versi tetap
```

Folder `engine/` wajib ikut dipublikasikan. Situs mengambil isinya lewat alamat yang sama saat membuat branch job. `node_modules/` tidak perlu diunggah dan tidak dipakai oleh situs.

## Cara publish

1. Unggah isi folder ini ke root repository GitHub bukan isi folder induknya. Yang perlu ada di root situs: `index.html`, `css/`, `js/`, `fonts/`, `engine/`.
2. Di repository, buka **Settings → Pages**, pilih **Deploy from a branch**, branch `main`, folder `/ (root)`, lalu simpan.
3. Buka alamat `https://<nama-akun>.github.io/<nama-repo>/`.

Situs ini sudah dipublikasikan di `https://bayuaje12.github.io/render-studio/` dari branch `main` repo `Bayuaje12/render-studio`. File `.nojekyll` disertakan agar GitHub Pages tidak memproses file dengan Jekyll.

Situs ini murni statis. Tidak perlu server Node, environment variable, atau build step.

### Deploy ke Vercel

1. Di Vercel, pilih **Add New → Project**, lalu import repository yang berisi folder ini.
2. Set **Framework Preset** ke **Other**, **Root Directory** ke folder tempat `index.html` berada, dan **Build Command** kosong.
3. Klik **Deploy**. `vercel.json` sudah mengatur cache untuk `assets/` dan `fonts/`.
4. Dari CLI: jalankan `vercel` di folder ini, lalu `vercel --prod` untuk produksi.

Dibangun oleh **BY BAYU**.

## Token GitHub

Saat pertama dibuka, situs mewajibkan personal access token. Token diperiksa langsung ke `api.github.com`, lalu disimpan di `localStorage` browser dengan kunci `rs.session.v1`. Tombol **Keluar** atau **Ganti token** menghapusnya.

Pilih salah satu:

- **Classic token:** buat di `https://github.com/settings/tokens/new?scopes=repo,workflow`. Centang scope `repo` dan `workflow`.
- **Fine-grained token:** buat di `https://github.com/settings/personal-access-tokens/new`. Beri akses ke repositori mesin (atau semua repo), izinkan **Contents**, **Actions**, dan **Workflows** dengan akses read/write, serta **Metadata** dengan akses read. Tambahkan **Administration** read/write pada semua repo jika ingin situs membuat repo mesin secara otomatis.

Tanpa izin Administration, buat repo kosong bernama `render-engine` terlebih dahulu. Nama repo bisa diubah lewat tombol **Setelan**. Situs akan memakai repo privat bernama itu, membuatnya otomatis bila token mengizinkan, lalu memasang `workflow.yml` di branch utama bila token punya izin Workflows.

Jika izin Workflows tidak diberikan, unduh `engine/workflow.yml` lewat tombol di Setelan dan pasang manual sebagai `.github/workflows/render.yml` di branch utama repo mesin. Setiap branch job juga membawa file workflow ini.

## Cara pakai

1. Sambungkan GitHub dengan PAT.
2. Pilih atau tarik ZIP project Remotion ke panel **Render baru**. Batas 50 MB.
3. Tambahkan audio opsional (maksimal 25 MB). Kosongkan untuk memakai audio bawaan ZIP.
4. Pilih resolusi 540p, 720p, 1080p, atau 1440p. Angka itu adalah sisi terpendek video, rasio aslinya tetap.
5. Klik **Mulai render**. Situs membuat cabang `job-<waktu>-<acak>` berisi project, mesin render, `meta.json`, dan `status.json`, lalu menjalankan workflow dengan `workflow_dispatch`.
6. Panel **Monitor** menampilkan tahapan dan progres dari `status.json` yang diperbarui pekerja GitHub Actions setiap beberapa detik. Tautan log dan tombol batal muncul setelah run GitHub ditemukan.
7. Saat selesai, video bisa diputar dan diunduh. Riwayat di bawah halaman menampilkan semua cabang `job-` beserta statusnya. Tombol **Hapus** menghapus cabang job setelah konfirmasi dua langkah.

## Format ZIP

ZIP boleh membungkus project satu tingkat di dalam folder. Situs dan mesin mencari `package.json` dengan kedalaman paling dangkal, lalu memakai:

- `src/index.ts`, `src/index.tsx`, `src/index.js`, atau `src/index.jsx` yang memanggil `registerRoot()`.
- Folder `public/` untuk `staticFile()` bila ada.
- Komposisi dengan id `Film` bila ada, jika tidak komposisi pertama yang ditemukan.
- Audio dari file yang diunggah, lalu `audio/out/mix.wav`, `voice/voice.wav`, atau `voice/voice.mp3` di dalam project. Mesin menyuntikkan `<Audio>` ke komposisi terpilih, sama seperti perilaku situs renderer aslinya.

Pustaka yang tersedia di mesin: `remotion`, `react`, `react-dom`, `three`, `@remotion/three`, `@remotion/media`, `@react-three/fiber`, `@react-three/postprocessing`, dan `postprocessing`. Versi Remotion dan three dipakai sesuai bundle renderer asli, yaitu Remotion `4.0.539` dan three `0.186.1`.

## Batas dan biaya

- GitHub Actions gratis 2.000 menit per bulan untuk repo privat pada akun personal dan menit tidak terbatas untuk repo publik, sesuai kebijakan GitHub saat pakai.
- Satu job diberi batas 240 menit. Satu frame dibatasi 120 detik.
- GitHub membatasi ukuran satu file sekitar 100 MB. Mesin memberi peringatan bila MP4 melebihi 90 MB. File sangat besar sebaiknya diambil langsung dari branch job.
- ZIP dibatasi 50 MB dan audio 25 MB oleh sisi browser agar unggahan Git Data API masih wajar.
- Render 3D memakai WebGL lunak di runner GitHub dan bisa lebih lama dari render lokal pada mesin dengan GPU.

## Memecahkan masalah

- **Token ditolak (401):** token salah atau sudah dicabut. Buat token baru dari Setelan.
- **Kesalahan 403 soal Workflows atau Actions:** token classic belum mencentang `workflow`, atau token fine-grained belum punya izin Workflows dan Actions read/write.
- **Repo tidak ditemukan (404):** repo belum dibuat atau token tidak diberi akses. Buat repo kosong dengan nama yang sama atau beri akses ke token.
- **Status tidak berubah lama:** buka tautan log workflow di panel Monitor. Tombol **Muat ulang** di Riwayat menyegarkan status dari GitHub. Situs juga memberi peringatan bila status mandek lebih dari 3 menit dan menghentikan job bila mandek lebih dari 15 menit.
- **GitHub Actions: No event triggers defined in `on`:** penyebab utamanya adalah file workflow di cabang job berisi teks `undefined`, bukan YAML. Situs sebelumnya membaca `engine.workflow` padahal isi mesin disimpan dengan kunci `engine['workflow.yml']`. Sekarang kuncinya sudah benar, template divalidasi sebelum diunggah, dan workflow memakai kunci `"on":` yang terkuotasi. Situs juga memperbarui workflow lama di branch utama saat tersambung. Bila masih memakai job lama, hapus cabang `job-` tersebut lalu kirim render baru.
- **Render dibatalkan:** job dihentikan lewat tombol Batal atau batas waktu GitHub. Cabang job tetap tersimpan dan bisa dihapus dari Riwayat.

## Pengembangan lokal

Jalankan server statis apa pun dari folder ini, misalnya:

```bash
python3 -m http.server 8000
```

Lalu buka `http://localhost:8000`. Situs tetap memanggil GitHub API sungguhan. Untuk pengujian dengan server tiruan, halaman dapat menimpa alamat API sebelum `js/app.js` dimuat melalui `window.__RS_API__` dan `window.__RS_RAW__`. Kedua variabel hanya dipakai untuk pengujian dan tidak mengubah alamat produksi.
