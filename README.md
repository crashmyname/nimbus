# Storage API (Express + SQLite)

REST API sederhana untuk menyimpan file, mirip konsep bucket/object di S3 atau R2.

## Menjalankan

```bash
npm install
cp .env.example .env        # lalu isi API_KEYS
export $(grep -v '^#' .env | xargs)
npm start
```

Butuh Node.js 22.13 atau lebih baru (memakai SQLite bawaan Node, tanpa kompilasi native).

## Endpoint

Semua endpoint (kecuali `/health`) wajib header `x-api-key: <key>` atau `Authorization: Bearer <key>`.

| Method | Path | Fungsi |
|---|---|---|
| PUT | `/buckets/:bucket` | Buat bucket |
| GET | `/buckets` | Daftar bucket |
| DELETE | `/buckets/:bucket` | Hapus bucket (harus kosong) |
| PUT | `/buckets/:bucket/objects/<key>` | Upload (body = isi file, di-stream) |
| GET / HEAD | `/buckets/:bucket/objects/<key>` | Download (mendukung Range, `?download=1` untuk unduh paksa) |
| DELETE | `/buckets/:bucket/objects/<key>` | Hapus file |
| GET | `/buckets/:bucket/objects?prefix=&limit=&after=` | List file (paginasi pakai `after`) |

`<key>` boleh berisi slash, misalnya `foto/2026/avatar.png`.

## Contoh

```bash
KEY=ganti-dengan-key-rahasia
API=http://localhost:3000

curl -X PUT -H "x-api-key: $KEY" $API/buckets/uploads

curl -X PUT -H "x-api-key: $KEY" -H "Content-Type: image/png" \
  --data-binary @avatar.png $API/buckets/uploads/objects/foto/avatar.png

curl -H "x-api-key: $KEY" "$API/buckets/uploads/objects?prefix=foto/"

curl -H "x-api-key: $KEY" -o out.png $API/buckets/uploads/objects/foto/avatar.png
```

Dari JavaScript (Node 18+ / browser / React Native):

```js
await fetch(`${API}/buckets/uploads/objects/foto/avatar.png`, {
  method: 'PUT',
  headers: { 'x-api-key': KEY, 'Content-Type': file.type },
  body: file,
});
```

## Struktur penyimpanan

- File fisik: `data/files/<2 huruf pertama id>/<uuid>`. Nama asli tidak dipakai di disk, jadi aman dari path traversal.
- Metadata (key, ukuran, content-type, sha256 sebagai ETag): `data/meta.db` (SQLite).
- Upload ditulis ke `data/tmp` dulu, baru dipindah setelah selesai, sehingga upload yang terputus tidak meninggalkan file setengah jadi.
- Layer penyimpanan ada di objek `storage` di `server.js`, mudah diganti nanti (misalnya ke S3/R2 asli).

## Catatan produksi

- Pasang di belakang HTTPS (Nginx/Caddy), jangan expose HTTP biasa.
- Jangan taruh API key di aplikasi frontend publik. Biarkan backend Anda yang memegang key.
- Backup folder `data/` secara rutin (satu server = tidak ada replikasi).
- Belum ada: presigned URL, multipart upload untuk file sangat besar, per-user permission, dan multi-key dengan hak akses berbeda.

## Banyak aplikasi + Dashboard

Buka `http://localhost:3000/` untuk dashboard. Login awal: `admin` / `admin123` (dashboard menampilkan peringatan sampai password diganti di tab **Akun**).

- **Satu app = satu API key = bucket miliknya sendiri.** Buat app di tab Apps, salin key-nya (hanya tampil sekali), pakai di aplikasi tersebut.
- Key sebuah app hanya bisa melihat dan mengakses bucket miliknya. Bucket app lain dianggap tidak ada (404), jadi file tidak akan nyasar atau tertukar.
- Bucket yang dibuat oleh app otomatis jadi miliknya. Admin bisa membuat bucket untuk app tertentu dari dashboard (atau `PUT /buckets/<nama>?app=<id>`).
- Ganti key kapan saja dari dashboard kalau bocor (key lama langsung mati).
- `API_KEYS` di `.env` bersifat opsional dan berfungsi sebagai master key.

### Saran struktur folder

Nama bucket: `<app>-<tujuan>`, misalnya `toko-online-produk`, `toko-online-invoice`.
Di dalam bucket, pakai prefix sebagai folder: `<jenis>/<tahun>/<bulan>/<id>.<ext>`, misalnya `produk/2026/11/sku-123.jpg`.
Simpan `key` hasil upload di database aplikasi Anda supaya mudah dicari lagi.
List per folder: `GET /buckets/:bucket/objects?prefix=produk/2026/&delimiter=/`.

## Link sementara dan bucket publik

- `POST /buckets/:bucket/sign` dengan body `{"key": "...", "expires": 600}` mengembalikan `url` yang bisa langsung dipasang di `<img>` atau `<a>` tanpa API key. Link berlaku sesuai `expires` (detik, maksimal 7 hari) lalu mati sendiri.
- Bucket publik (diatur admin lewat tombol **Jadikan publik** di dashboard) bisa diakses tanpa key lewat `/p/<bucket>/<key>`.
- Set `PUBLIC_URL` kalau alamat yang dibuka browser berbeda dengan alamat yang dipakai backend Anda.
- Untuk dashboard lama: jalankan `node patch-dashboard.mjs public/index.html` sekali.