const message = [
  "BLOCKED: pnpm db:push dinonaktifkan untuk mencegah perubahan skema yang tidak tervalidasi.",
  "Database aktif Golog.Irin menggunakan Supabase PostgreSQL, sedangkan metadata Drizzle di repository masih memuat jurnal MySQL dan snapshot yang tidak lengkap.",
  "Pulihkan dan cocokkan seluruh SQL migration PostgreSQL dengan riwayat Supabase serta skema live terlebih dahulu.",
  "Jangan menjalankan drizzle-kit generate, drizzle-kit migrate, atau db:push terhadap database aktif sebelum rekonsiliasi selesai.",
].join("\n");

console.error(message);
process.exitCode = 1;
