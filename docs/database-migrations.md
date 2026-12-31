# Keamanan migrasi database Golog.Irin

## Status yang diverifikasi pada 31 Desember 2026

Database aktif menggunakan Supabase PostgreSQL. Riwayat migrasi yang tercatat di Supabase berisi tujuh versi:

- `20260918021457` — `initial_golog_irin_postgres_schema`
- `20260918021803` — `lock_down_direct_data_api_access`
- `20260918021812` — `revoke_public_rls_helper_execution`
- `20260919174219` — `add_integrity_foreign_keys`
- `20260930035254` — `request_status_lifecycle_cleanup_v2`
- `20260930165018` — `user_room_access`
- `20261008004457` — `lock_down_user_room_access_direct_api`

Repository belum menyimpan kumpulan SQL Supabase yang merepresentasikan tujuh versi tersebut. Sebaliknya, `drizzle/meta/_journal.json` masih menyatakan dialect `mysql`, berkas SQL lama menggunakan sintaks MySQL, dan snapshot Drizzle tidak lengkap. Karena itu folder `drizzle/` belum dapat dianggap sebagai sumber riwayat migrasi PostgreSQL yang dapat direproduksi.

## Pengaman sementara

Perintah `pnpm db:push` sengaja diblokir melalui `scripts/guard-db-push.mjs`. Pengaman ini mencegah perintah proyek tersebut menjalankan `drizzle-kit generate` dan `drizzle-kit migrate` dengan metadata yang belum konsisten.

Jangan melepas pengaman atau menjalankan langsung `drizzle-kit generate`, `drizzle-kit migrate`, maupun `drizzle-kit push` terhadap database aktif sebelum langkah rekonsiliasi di bawah selesai.

## Syarat membuka kembali alur migrasi

1. Pulihkan SQL asli untuk setiap migrasi PostgreSQL yang tercatat, dari sumber kontrol versi atau backup yang dapat diverifikasi. Jangan membuat SQL historis berdasarkan perkiraan.
2. Simpan SQL tersebut dalam direktori migrasi yang konsisten dan commit ke repository.
3. Cocokkan hasil migrasi dengan skema PostgreSQL live, termasuk constraint, index, policy RLS, function, trigger, sequence, dan tipe data.
4. Bangun ulang snapshot Drizzle PostgreSQL dari skema yang sudah diverifikasi dan pastikan nama constraint/index sesuai database.
5. Uji seluruh alur migrasi pada database staging/clone yang terpisah, termasuk deploy dan rollback yang didukung.
6. Baru setelah hasil review disetujui, rancang ulang script migrasi proyek dan lepaskan pengaman.

Tidak ada perubahan skema database yang dilakukan oleh patch ini.
