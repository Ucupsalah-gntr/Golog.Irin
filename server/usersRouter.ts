import { createClient } from "@supabase/supabase-js";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "./_core/trpc.ts";
import { ENV } from "./_core/env.ts";
import { auditLogs, getDb, rooms, userRoomAccess, users } from "./db.ts";

const createPetugasInput = z.object({
  name: z.string().trim().min(2, "Nama minimal 2 karakter.").max(120),
  username: z.string().trim().toLowerCase().min(3).max(64)
    .regex(/^[a-z0-9._-]+$/, "Username hanya boleh berisi huruf kecil, angka, titik, garis bawah, dan strip."),
  email: z.string().trim().email("Format email tidak valid.").max(320).transform((value) => value.toLowerCase()),
  password: z.string().min(10, "Kata sandi minimal 10 karakter.").max(128),
  roomIds: z.array(z.number().int().positive()).min(1, "Pilih minimal satu ruangan.").max(50),
});

export const usersRouter = router({
  myRooms: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    return db.select({ room: rooms }).from(userRoomAccess).innerJoin(rooms, eq(userRoomAccess.roomId, rooms.id)).where(and(eq(userRoomAccess.userId, ctx.user.id), eq(userRoomAccess.active, true), eq(rooms.active, true))).orderBy(rooms.name);
  }),

  createPetugas: adminProcedure.input(createPetugasInput).mutation(async ({ input, ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });
    if (!ENV.supabaseUrl || !ENV.supabaseSecretKey) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "Pembuatan akun belum dikonfigurasi. Admin perlu mengisi SUPABASE_SECRET_KEY atau SUPABASE_SERVICE_ROLE_KEY pada environment server Vercel.",
      });
    }

    const username = input.username;
    const email = input.email;
    const roomIds = Array.from(new Set(input.roomIds));

    const [usernameRows, emailRows] = await Promise.all([
      db.select({ id: users.id }).from(users)
        .where(sql`lower(${users.username}) = ${username}`).limit(1),
      db.select({ id: users.id }).from(users)
        .where(sql`lower(${users.email}) = ${email}`).limit(1),
    ]);
    if (usernameRows.length) throw new TRPCError({ code: "CONFLICT", message: "Username sudah digunakan." });
    if (emailRows.length) throw new TRPCError({ code: "CONFLICT", message: "Email sudah terdaftar pada akun Golog.Irin." });

    const supabaseAdmin = createClient(ENV.supabaseUrl, ENV.supabaseSecretKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    });

    const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
      email,
      password: input.password,
      email_confirm: true,
      user_metadata: { username, name: input.name, role: "user" },
      app_metadata: { role: "user" },
    });

    if (authError || !authData.user) {
      console.error("[Users] Supabase Auth account creation failed:", authError?.message);
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: authError?.message?.toLowerCase().includes("already")
          ? "Email sudah terdaftar di Supabase Auth."
          : "Akun login gagal dibuat. Periksa email dan kebijakan kata sandi Supabase.",
      });
    }

    try {
      const created = await db.transaction(async (tx) => {
        const activeRoomRows = await tx.select({ id: rooms.id }).from(rooms)
          .where(and(inArray(rooms.id, roomIds), eq(rooms.active, true)))
          .for("update");
        const activeRoomIds = new Set(activeRoomRows.map((room) => room.id));
        if (roomIds.some((roomId) => !activeRoomIds.has(roomId))) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Ada ruangan yang tidak ditemukan atau tidak aktif." });
        }

        const insertedRows = await tx.insert(users).values({
          username,
          name: input.name,
          email,
          authUserId: authData.user.id,
          role: "user",
          roomId: roomIds[0] ?? null,
          updatedAt: new Date(),
        }).returning({ id: users.id, name: users.name, username: users.username, email: users.email });

        const profile = insertedRows[0];
        if (!profile) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Profil Petugas gagal disimpan." });

        await tx.insert(userRoomAccess).values(roomIds.map((roomId) => ({
          userId: profile.id,
          roomId,
          active: true,
          updatedAt: new Date(),
        })));

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "create_petugas",
          entityType: "user",
          entityId: profile.id,
          beforeData: null,
          afterData: {
            username: profile.username,
            email: profile.email,
            role: "user",
            roomIds: [...roomIds].sort((a, b) => a - b),
            authUserId: authData.user.id,
          },
          notes: "Akun Petugas dibuat oleh Admin",
        });

        return profile;
      });

      const { error: metadataError } = await supabaseAdmin.auth.admin.updateUserById(authData.user.id, {
        user_metadata: { username, name: input.name, role: "user", app_user_id: created.id, user_id: created.id },
      });
      if (metadataError) {
        // The database profile remains authoritative; this metadata only keeps
        // legacy client-side identity helpers in sync.
        console.warn("[Users] Could not sync convenience Auth metadata:", metadataError.message);
      }

      return { success: true as const, user: created, roomIds };
    } catch (error) {
      // Auth and the application database are separate systems. If the local
      // transaction fails, remove the just-created Auth identity to avoid an
      // orphaned login that has no Golog.Irin profile.
      const { error: cleanupError } = await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
      if (cleanupError) {
        console.error("[Users] Failed to clean up orphaned Supabase Auth user:", cleanupError.message);
      }
      throw error;
    }
  }),

  assignRooms: adminProcedure.input(z.object({ userId: z.number().int().positive(), roomIds: z.array(z.number().int().positive()).max(50) })).mutation(async ({ input, ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });
    const uniqueRoomIds = Array.from(new Set(input.roomIds));

    await db.transaction(async (tx) => {
      const targetRows = await tx.select({ id: users.id }).from(users)
        .where(eq(users.id, input.userId))
        .limit(1)
        .for("update");
      const target = targetRows[0];
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Akun tidak ditemukan." });

      const previousAccessRows = await tx.select({ roomId: userRoomAccess.roomId })
        .from(userRoomAccess)
        .where(and(eq(userRoomAccess.userId, input.userId), eq(userRoomAccess.active, true)));
      const previousRoomIds = previousAccessRows.map((row) => row.roomId).sort((a, b) => a - b);

      if (uniqueRoomIds.length) {
        const roomRows = await tx.select({ id: rooms.id }).from(rooms)
          .where(and(inArray(rooms.id, uniqueRoomIds), eq(rooms.active, true)))
          .for("update");
        const activeRoomIds = new Set(roomRows.map((room) => room.id));
        if (uniqueRoomIds.some((roomId) => !activeRoomIds.has(roomId))) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Ada ruangan yang tidak ditemukan atau tidak aktif." });
        }
      }

      await tx.update(userRoomAccess).set({ active: false, updatedAt: new Date() })
        .where(eq(userRoomAccess.userId, input.userId));
      for (const roomId of uniqueRoomIds) {
        await tx.insert(userRoomAccess).values({
          userId: input.userId,
          roomId,
          active: true,
          updatedAt: new Date(),
        }).onConflictDoUpdate({
          target: [userRoomAccess.userId, userRoomAccess.roomId],
          set: { active: true, updatedAt: new Date() },
        });
      }
      await tx.update(users).set({ roomId: uniqueRoomIds[0] ?? null, updatedAt: new Date() })
        .where(eq(users.id, input.userId));
      await tx.insert(auditLogs).values({
        actorId: ctx.user.id,
        action: "assign_rooms",
        entityType: "user",
        entityId: target.id,
        beforeData: { roomIds: previousRoomIds },
        afterData: { roomIds: [...uniqueRoomIds].sort((a, b) => a - b) },
        notes: "Akses ruangan akun diperbarui",
      });
    });
    return { success: true, userId: input.userId, roomIds: uniqueRoomIds } as const;
  }),

  list: adminProcedure.query(async () => {
    const db = await getDb();
    if (!db) return [];

    return db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
        role: users.role,
        roomId: users.roomId,
        room: rooms,
        roomIds: sql<number[]>`COALESCE(ARRAY_AGG(${userRoomAccess.roomId}) FILTER (WHERE ${userRoomAccess.active} = true), ARRAY[]::integer[])`,
      })
      .from(users)
      .leftJoin(rooms, eq(users.roomId, rooms.id))
      .leftJoin(userRoomAccess, eq(userRoomAccess.userId, users.id))
      .groupBy(users.id, rooms.id)
      .orderBy(users.name, users.email);
  }),
});
