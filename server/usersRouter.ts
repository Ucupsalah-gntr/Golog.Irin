import { TRPCError } from "@trpc/server";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { adminProcedure, protectedProcedure, router } from "./_core/trpc.ts";
import { auditLogs, getDb, rooms, userRoomAccess, users } from "./db.ts";

export const usersRouter = router({
  myRooms: protectedProcedure.query(async ({ ctx }) => {
    const db = await getDb();
    if (!db) return [];
    return db.select({ room: rooms }).from(userRoomAccess).innerJoin(rooms, eq(userRoomAccess.roomId, rooms.id)).where(and(eq(userRoomAccess.userId, ctx.user.id), eq(userRoomAccess.active, true), eq(rooms.active, true))).orderBy(rooms.name);
  }),

  assignRooms: adminProcedure.input(z.object({ userId: z.number().int().positive(), roomIds: z.array(z.number().int().positive()).max(50) })).mutation(async ({ input, ctx }) => {
    const db = await getDb();
    if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });
    const uniqueRoomIds = Array.from(new Set(input.roomIds));

    await db.transaction(async (tx) => {
      // Serialize concurrent access changes for this account and capture the
      // complete previous access set inside the same transaction as the update.
      const targetRows = await tx.select({ id: users.id }).from(users)
        .where(eq(users.id, input.userId))
        .limit(1)
        .for("update");
      const target = targetRows[0];
      if (!target) throw new TRPCError({ code: "NOT_FOUND", message: "Akun tidak ditemukan." });

      const previousAccessRows = await tx.select({ roomId: userRoomAccess.roomId })
        .from(userRoomAccess)
        .where(and(
          eq(userRoomAccess.userId, input.userId),
          eq(userRoomAccess.active, true),
        ));
      const previousRoomIds = previousAccessRows.map((row) => row.roomId).sort((a, b) => a - b);

      if (uniqueRoomIds.length) {
        const roomRows = await tx.select({ id: rooms.id }).from(rooms)
          .where(and(
            inArray(rooms.id, uniqueRoomIds),
            eq(rooms.active, true),
          ))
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
