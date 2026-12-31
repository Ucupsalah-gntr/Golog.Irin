import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { systemRouter } from "./_core/systemRouter.ts";
import { adminProcedure, protectedProcedure, publicProcedure, router } from "./_core/trpc.ts";
import { canTransitionRequestStatus, validateApprovedQuantity, validateApprovalStatus } from "../shared/request-rules.ts";
import { canReuseRequestDayLock, canReuseRequesterDayRoomLock, getJakartaDateKey, isRequestDateWithinWindow } from "../shared/request-day-lock.ts";
import { calculateStockDifference } from "../shared/stock-reconciliation.ts";
import type { ImportItemRow } from "../shared/item-import.ts";
import {
  ensureCatalog,
  getDashboardData,
  getDb,
  getReportMovements,
  getMonthlyReportData,
  getRoomDemandPatterns,
  getRoomStockRows,
  auditLogs,
  getStockRows,
  items,
  requestDayLocks,
  requestItems,
  requests,
  rooms,
  stockAdjustments,
  stockMovements,
  userRoomAccess,
  users,
  warehouses,
} from "./db.ts";

const roleGuard = (role: "admin" | "user") => protectedProcedure.use(({ ctx, next }) => {
  if (ctx.user.role !== role && !(role === "user" && ctx.user.role === "admin")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "Anda tidak memiliki akses ke aksi ini." });
  }
  return next();
});
const operatorProcedure = roleGuard("user");

function nowNo(prefix: string) {
  return `${prefix}-${getJakartaDateKey().replaceAll("-", "")}-${Date.now().toString().slice(-5)}`;
}

async function dbSafeFindTodayRoomLock(userId: number) {
  const db = await getDb();
  if (!db) return null;
  const rows = await db
    .select({ roomId: requestDayLocks.roomId })
    .from(requestDayLocks)
    .where(and(
      eq(requestDayLocks.requesterId, userId),
      eq(requestDayLocks.requestDate, getJakartaDateKey()),
    ))
    .orderBy(desc(requestDayLocks.id))
    .limit(1);
  return rows[0] ?? null;
}
async function getAuthorizedRoomIds(userId: number) {
  const db = await getDb();
  if (!db) return [];
  const rows = await db
    .select({ roomId: userRoomAccess.roomId })
    .from(userRoomAccess)
    .innerJoin(rooms, eq(userRoomAccess.roomId, rooms.id))
    .where(and(
      eq(userRoomAccess.userId, userId),
      eq(userRoomAccess.active, true),
      eq(rooms.active, true),
    ));
  return rows.map((row) => row.roomId);
}

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: protectedProcedure.query(({ ctx }) => ctx.user),
    logout: publicProcedure.mutation(() => ({ success: true } as const)),
  }),
  catalog: router({
    all: protectedProcedure.query(async () => {
      await ensureCatalog();
      const db = await getDb();
      if (!db) return { rooms: [], warehouses: [], items: [] };

      const activeRooms = await db
        .select()
        .from(rooms)
        .where(eq(rooms.active, true))
        .orderBy(rooms.name);

      const activeWarehouses = await db
        .select()
        .from(warehouses)
        .where(eq(warehouses.active, true))
        .orderBy(warehouses.name);

      const activeItems = await db
        .select()
        .from(items)
        .where(eq(items.active, true))
        .orderBy(items.name);

      const warehouseStock = await getStockRows();
      const warehouseStockByItem = new Map(
        warehouseStock.map((row) => [row.itemId, Number(row.movementQty)]),
      );

      return {
        rooms: activeRooms,
        warehouses: activeWarehouses,
        items: activeItems.map((item) => ({
          ...item,
          warehouseStockQty: warehouseStockByItem.get(item.id) ?? 0,
        })),
      };
    }),
    createItem: adminProcedure.input(z.object({
      sku: z.string().trim().min(1).max(64).transform((value) => value.toUpperCase()),
      name: z.string().trim().min(2).max(180),
      unit: z.string().trim().min(1).max(32),
      category: z.string().trim().max(100).optional(),
      sourceWarehouseId: z.number().int().positive().nullable().optional(),
      minStock: z.number().int().min(0).default(0),
    })).mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });

      return db.transaction(async (tx) => {
        // Serialize concurrent creates for the same normalized SKU. Locking a
        // matching row alone cannot protect the "no row exists" case.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${input.sku.toLowerCase()}, 0))`);

        // SKU uniqueness is case-insensitive for inventory purposes, even though
        // the historical PostgreSQL unique index is case-sensitive.
        const duplicateSku = await tx.select({ id: items.id, sku: items.sku }).from(items)
          .where(sql`lower(${items.sku}) = ${input.sku.toLowerCase()}`)
          .limit(1)
          .for("update");
        if (duplicateSku[0]) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `SKU "${input.sku}" sudah ada pada master barang sebagai "${duplicateSku[0].sku}". Gunakan SKU baru atau perbarui item yang ada.`,
          });
        }

        const sourceWarehouseId = input.sourceWarehouseId ?? null;
        if (sourceWarehouseId !== null) {
          const sourceRows = await tx.select({ id: warehouses.id }).from(warehouses)
            .where(and(
              eq(warehouses.id, sourceWarehouseId),
              eq(warehouses.active, true),
              eq(warehouses.kind, "source"),
            )).limit(1);
          if (!sourceRows[0]) throw new TRPCError({ code: "BAD_REQUEST", message: "Pilih gudang sumber yang aktif; Gudang Logistik IR bukan gudang sumber barang." });
        }

        const values = { ...input, sourceWarehouseId, category: input.category || null };
        const inserted = await tx.insert(items).values(values).returning({ id: items.id });
        const id = inserted[0]?.id;
        if (!id) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Barang gagal disimpan." });

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "create",
          entityType: "item",
          entityId: id,
          beforeData: null,
          afterData: values,
          notes: "Master barang dibuat",
        });
        return { id };
      });
    }),
    importItems: adminProcedure.input(z.object({
      rows: z.array(z.object({
        rowNumber: z.number().int().positive(),
        sku: z.string().trim().min(1).max(64),
        name: z.string().trim().min(2).max(180),
        unit: z.string().trim().min(1).max(32),
        category: z.string().trim().max(100).optional(),
        sourceWarehouseCode: z.string().trim().max(32).optional(),
        minStock: z.number().int().min(0),
        initialStockQty: z.number().int().min(0).default(0),
      })).min(1).max(5000),
    })).mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });

      // Normalize on the server too: UI validation is helpful feedback, not a trust boundary.
      const normalizedRows: ImportItemRow[] = input.rows.map((row) => ({
        ...row,
        sku: row.sku.trim().toUpperCase(),
        name: row.name.trim(),
        unit: row.unit.trim(),
        category: row.category?.trim() || undefined,
        sourceWarehouseCode: row.sourceWarehouseCode?.trim().toUpperCase() || undefined,
        initialStockQty: row.initialStockQty ?? 0,
      }));

      const rowBySku = new Map<string, number>();
      for (const row of normalizedRows) {
        if (!row.sku) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `SKU wajib diisi pada baris ${row.rowNumber}.` });
        }
        const previousRow = rowBySku.get(row.sku);
        if (previousRow !== undefined) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `SKU duplikat "${row.sku}" pada baris ${previousRow} dan ${row.rowNumber}. Perbaiki file lalu impor kembali.`,
          });
        }
        rowBySku.set(row.sku, row.rowNumber);
      }

      const activeWarehouses = await db.select().from(warehouses).where(eq(warehouses.active, true));
      const warehouseDetailsByCode = new Map(activeWarehouses.map((warehouse) => [warehouse.code.toUpperCase(), warehouse]));
      const warehouseByCode = new Map(activeWarehouses.map((warehouse) => [warehouse.code.toUpperCase(), warehouse.id]));
      const unknownWarehouses = Array.from(new Set(
        normalizedRows
          .map((row) => row.sourceWarehouseCode)
          .filter((code): code is string => Boolean(code && !warehouseByCode.has(code))),
      ));
      if (unknownWarehouses.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Kode gudang tidak ditemukan atau tidak aktif: ${unknownWarehouses.join(", ")}.` });
      }
      const missingOpeningWarehouse = normalizedRows.find((row) => row.initialStockQty > 0 && !row.sourceWarehouseCode);
      if (missingOpeningWarehouse) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Kolom Gudang sumber wajib diisi untuk Stok Awal pada baris ${missingOpeningWarehouse.rowNumber} (SKU ${missingOpeningWarehouse.sku}).` });
      }
      const invalidSourceWarehouse = normalizedRows.find((row) =>
        row.sourceWarehouseCode && warehouseDetailsByCode.get(row.sourceWarehouseCode)?.kind !== "source"
      );
      if (invalidSourceWarehouse) {
        throw new TRPCError({ code: "BAD_REQUEST", message: `Kode gudang sumber pada baris ${invalidSourceWarehouse.rowNumber} harus menunjuk ke gudang sumber aktif, bukan Gudang Logistik IR.` });
      }

      let created = 0;
      let updated = 0;
      let stockInitialized = 0;
      let initialStockQtyTotal = 0;
      await db.transaction(async (tx) => {
        for (const row of normalizedRows) {
          // Match case-insensitively to avoid creating FAR-001 beside an older far-001.
          const existing = await tx
            .select({ id: items.id, active: items.active, sku: items.sku, sourceWarehouseId: items.sourceWarehouseId })
            .from(items)
            .where(sql`lower(${items.sku}) = ${row.sku.toLowerCase()}`)
            .limit(2)
            .for("update");

          if (existing.length > 1) {
            throw new TRPCError({
              code: "CONFLICT",
              message: `SKU "${row.sku}" memiliki lebih dari satu varian huruf besar/kecil di master barang. Selesaikan duplikasi tersebut sebelum impor.`,
            });
          }
          if (existing[0] && !existing[0].active) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `SKU "${row.sku}" sudah tidak aktif. Impor dihentikan agar barang nonaktif tidak tampak berhasil diperbarui tetapi tetap tersembunyi.`,
            });
          }
          if (existing[0] && row.initialStockQty > 0) {
            const priorMovements = await tx
              .select({ id: stockMovements.id })
              .from(stockMovements)
              .where(eq(stockMovements.itemId, existing[0].id))
              .limit(1);
            if (priorMovements.length > 0) {
              throw new TRPCError({
                code: "CONFLICT",
                message: `Stok Awal untuk SKU "${row.sku}" tidak ditambahkan karena barang sudah memiliki riwayat mutasi. Kosongkan kolom Stok Awal untuk SKU ini lalu impor ulang, atau catat penambahan lewat menu Barang Masuk.`,
              });
            }
          }

          // A blank source warehouse preserves the mapping of an existing SKU;
          // newly created SKUs without a mapping remain unassigned.
          const sourceWarehouseId = row.sourceWarehouseCode
            ? warehouseByCode.get(row.sourceWarehouseCode) ?? null
            : existing[0]?.sourceWarehouseId ?? null;
          const values = {
            sku: row.sku,
            name: row.name,
            unit: row.unit,
            category: row.category || null,
            sourceWarehouseId,
            minStock: row.minStock,
          };
          let itemId: number;
          if (existing[0]) {
            await tx.update(items).set(values).where(eq(items.id, existing[0].id));
            itemId = existing[0].id;
            updated++;
          } else {
            const inserted = await tx.insert(items).values(values).returning({ id: items.id });
            if (!inserted[0]?.id) {
              throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Barang SKU "${row.sku}" gagal disimpan.` });
            }
            itemId = inserted[0].id;
            created++;
          }

          if (row.initialStockQty > 0) {
            await tx.insert(stockMovements).values({
              itemId,
              movementType: "in",
              quantity: row.initialStockQty,
              sourceWarehouseId: sourceWarehouseId ?? undefined,
              roomId: null,
              createdBy: ctx.user.id,
              occurredAt: new Date(),
              notes: `Stok awal impor · ${row.sourceWarehouseCode} · SKU ${row.sku}`,
            });
            stockInitialized++;
            initialStockQtyTotal += row.initialStockQty;
          }
        }
        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "import",
          entityType: "items",
          entityId: null,
          beforeData: null,
          afterData: {
            rowCount: normalizedRows.length,
            created,
            updated,
            stockInitialized,
            initialStockQtyTotal,
          },
          notes: "Impor master barang beserta saldo stok awal",
        });
      });
      return { created, updated, total: normalizedRows.length, stockInitialized, initialStockQtyTotal };
    }),
  }),
  dashboard: router({
    summary: protectedProcedure.input(
      z.object({ roomId: z.number().int().positive().nullable().optional() }).optional(),
    ).query(async ({ input, ctx }) => {
      if (ctx.user.role === "admin") {
        return getDashboardData("admin", null, ctx.user.id);
      }

      const authorizedRoomIds = await getAuthorizedRoomIds(ctx.user.id);
      let roomId = input?.roomId ?? ctx.user.roomId ?? null;
      if (roomId === null && authorizedRoomIds.length === 1) roomId = authorizedRoomIds[0];
      if (roomId === null) {
        const todayLock = await dbSafeFindTodayRoomLock(ctx.user.id);
        if (todayLock?.roomId && authorizedRoomIds.includes(todayLock.roomId)) roomId = todayLock.roomId;
      }
      if (roomId !== null && !authorizedRoomIds.includes(roomId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Ruangan aktif tidak termasuk akses akun Anda." });
      }

      return getDashboardData("user", roomId, ctx.user.id);
    }),
    stockLocations: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });
      const activeRooms = await db
        .select({ id: rooms.id, name: rooms.name, code: rooms.code })
        .from(rooms)
        .where(eq(rooms.active, true))
        .orderBy(rooms.name);

      if (ctx.user.role === "admin") {
        return [
          { key: "warehouse", roomId: null, name: "Gudang Pusat", code: null },
          ...activeRooms.map((room) => ({ key: `room-${room.id}`, roomId: room.id, name: room.name, code: room.code })),
        ];
      }

      const authorizedRoomIds = await getAuthorizedRoomIds(ctx.user.id);
      return activeRooms
        .filter((room) => authorizedRoomIds.includes(room.id))
        .map((room) => ({ key: `room-${room.id}`, roomId: room.id, name: room.name, code: room.code }));
    }),
    stockHistory: protectedProcedure.input(
      z.object({
        roomId: z.number().int().positive().nullable(),
        startDate: z.string().regex(/^\\d{4}-\\d{2}-\\d{2}$/),
      }),
    ).query(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });

      if (ctx.user.role === "admin") {
        if (input.roomId !== null) {
          const activeRoom = await db
            .select({ id: rooms.id })
            .from(rooms)
            .where(and(eq(rooms.id, input.roomId), eq(rooms.active, true)))
            .limit(1);
          if (!activeRoom[0]) throw new TRPCError({ code: "BAD_REQUEST", message: "Ruangan tidak ditemukan atau tidak aktif." });
        }
      } else {
        const authorizedRoomIds = await getAuthorizedRoomIds(ctx.user.id);
        if (input.roomId === null || !authorizedRoomIds.includes(input.roomId)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Ruangan tidak termasuk akses akun Anda." });
        }
      }

      const start = new Date(`${input.startDate}T00:00:00.000Z`);
      if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== input.startDate) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Tanggal awal tidak valid." });
      }

      const dateKeys = Array.from({ length: 7 }, (_, index) => {
        const date = new Date(start);
        date.setUTCDate(date.getUTCDate() + index);
        return date.toISOString().slice(0, 10);
      });
      const todayKey = getJakartaDateKey();
      if (dateKeys[6] > todayKey) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Rentang tanggal tidak boleh melewati hari ini." });
      }

      const addDay = (dateKey: string) => {
        const date = new Date(`${dateKey}T00:00:00.000Z`);
        date.setUTCDate(date.getUTCDate() + 1);
        return date.toISOString().slice(0, 10);
      };
      const cutoffs = dateKeys.map((dateKey) =>
        dateKey === todayKey ? new Date() : new Date(`${addDay(dateKey)}T00:00:00.000+07:00`),
      );
      const locationFilter = input.roomId === null
        ? isNull(stockMovements.roomId)
        : eq(stockMovements.roomId, input.roomId);

      const historyRows = await db
        .select({
          itemId: stockMovements.itemId,
          day0: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[0]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
          day1: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[1]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
          day2: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[2]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
          day3: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[3]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
          day4: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[4]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
          day5: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[5]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
          day6: sql<number>\`COALESCE(SUM(CASE WHEN \${stockMovements.occurredAt} < \${cutoffs[6]} THEN \${stockMovements.quantity} ELSE 0 END), 0)\`,
        })
        .from(stockMovements)
        .where(and(locationFilter, lt(stockMovements.occurredAt, cutoffs[6])))
        .groupBy(stockMovements.itemId);

      const currentRows = input.roomId === null
        ? await getStockRows()
        : await getRoomStockRows(input.roomId);
      const historyByItem = new Map(historyRows.map((row) => [row.itemId, row]));

      return {
        dates: dateKeys.map((date) => ({ date, isToday: date === todayKey })),
        lastUpdatedAt: new Date().toISOString(),
        rows: currentRows.map((row) => {
          const history = historyByItem.get(row.itemId);
          return {
            ...row,
            balances: [
              Number(history?.day0 ?? 0),
              Number(history?.day1 ?? 0),
              Number(history?.day2 ?? 0),
              Number(history?.day3 ?? 0),
              Number(history?.day4 ?? 0),
              Number(history?.day5 ?? 0),
              Number(history?.day6 ?? 0),
            ],
          };
        }),
      };
    }),
  }),
  analytics: router({
    roomDemand: adminProcedure.input(
      z.object({ days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30) }),
    ).query(({ input }) => getRoomDemandPatterns(input.days)),
  }),
  inbound: router({
    create: adminProcedure.input(z.object({ itemId: z.number().int(), quantity: z.number().int().positive(), sourceWarehouseId: z.number().int(), occurredAt: z.coerce.date().optional(), notes: z.string().max(500).optional() })).mutation(async ({ input, ctx }) => {
      const db = await getDb(); if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });
      return db.transaction(async (tx) => {
        const itemRows = await tx
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.id, input.itemId), eq(items.active, true)))
          .limit(1)
          .for("update");
        if (!itemRows[0]) throw new TRPCError({ code: "BAD_REQUEST", message: "Barang tidak ditemukan atau sudah tidak aktif." });

        const warehouseRows = await tx
          .select({ id: warehouses.id, kind: warehouses.kind })
          .from(warehouses)
          .where(and(
            eq(warehouses.id, input.sourceWarehouseId),
            eq(warehouses.active, true),
            eq(warehouses.kind, "source"),
          ))
          .limit(1);
        if (!warehouseRows[0]) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Pilih gudang sumber yang aktif. Gudang Logistik IR tidak dapat dipakai sebagai gudang asal barang masuk.",
          });
        }

        const result = await tx.insert(stockMovements).values({
          ...input,
          movementType: "in",
          createdBy: ctx.user.id,
          occurredAt: input.occurredAt ?? new Date(),
        }).returning({ id: stockMovements.id });
        const id = result[0]?.id;
        if (!id) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Barang masuk gagal disimpan." });

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "create",
          entityType: "stock_movement",
          entityId: id,
          beforeData: null,
          afterData: input,
          notes: "Barang masuk dicatat",
        });
        return { id };
      });
    }),
  }),
  requests: router({
    locks: protectedProcedure.input(z.object({ requestDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })).query(async ({ input, ctx }) => {
      const db = await getDb(); if (!db) return [];
      const requestDate = input.requestDate;
      return db
        .select({
          roomId: requestDayLocks.roomId,
          requestDate: requestDayLocks.requestDate,
          requesterId: requestDayLocks.requesterId,
          requesterName: users.name,
          isMine: sql<boolean>`(${requestDayLocks.requesterId} = ${ctx.user.id})`,
        })
        .from(requestDayLocks)
        .leftJoin(rooms, eq(requestDayLocks.roomId, rooms.id))
        .leftJoin(users, eq(requestDayLocks.requesterId, users.id))
        .where(and(eq(requestDayLocks.requestDate, requestDate), eq(rooms.active, true)))
        .orderBy(requestDayLocks.roomId);
    }),
    todayLocks: protectedProcedure.query(async ({ ctx }) => {
      const requestDate = getJakartaDateKey();
      const db = await getDb(); if (!db) return [];
      return db.select({ roomId: requestDayLocks.roomId, requestDate: requestDayLocks.requestDate, requesterId: requestDayLocks.requesterId, requesterName: users.name, isMine: sql<boolean>`(${requestDayLocks.requesterId} = ${ctx.user.id})` })
        .from(requestDayLocks).leftJoin(rooms, eq(requestDayLocks.roomId, rooms.id)).leftJoin(users, eq(requestDayLocks.requesterId, users.id))
        .where(and(eq(requestDayLocks.requestDate, requestDate), eq(rooms.active, true))).orderBy(requestDayLocks.roomId);
    }),
    list: protectedProcedure.input(z.object({ status: z.string().optional(), roomId: z.number().optional() }).optional()).query(async ({ input, ctx }) => {
      const db = await getDb(); if (!db) return [];
      const filters = [];
      if (input?.status) filters.push(eq(requests.status, input.status as any));

      // Petugas tetap melihat riwayat request yang dibuat oleh akunnya sendiri.
      // Tidak ada lagi pembatasan request berdasarkan users.roomId karena petugas
      // dapat berganti ruangan secara dinamis setiap hari.
      if (ctx.user.role !== "admin") {
        filters.push(eq(requests.createdBy, ctx.user.id));
      } else if (input?.roomId) {
        filters.push(eq(requests.roomId, input.roomId));
      }

      const rows = await db.select({ request: requests, room: rooms }).from(requests).leftJoin(rooms, eq(requests.roomId, rooms.id)).where(filters.length ? and(...filters) : undefined).orderBy(desc(requests.createdAt)).limit(100);
      const result = [];
      for (const row of rows) {
        const lines = await db.select({ line: requestItems, item: items }).from(requestItems).leftJoin(items, eq(requestItems.itemId, items.id)).where(eq(requestItems.requestId, row.request.id));
        result.push({ ...row, lines });
      }
      return result;
    }),
    create: operatorProcedure.input(z.object({ roomId: z.number().int().positive(), requestDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), priority: z.enum(["normal", "mendesak", "darurat"]), notes: z.string().max(1000).optional(), lines: z.array(z.object({ itemId: z.number().int(), requestedQty: z.number().int().positive() })).min(1) })).mutation(async ({ input, ctx }) => {
      const db = await getDb(); if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });

      const roomRows = await db.select({ id: rooms.id }).from(rooms).where(and(eq(rooms.id, input.roomId), eq(rooms.active, true))).limit(1);
      if (!roomRows[0]) throw new TRPCError({ code: "BAD_REQUEST", message: "Ruangan tidak ditemukan atau sedang tidak aktif." });
      if (ctx.user.role !== "admin") {
        const authorizedRoomIds = await getAuthorizedRoomIds(ctx.user.id);
        if (!authorizedRoomIds.includes(input.roomId)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Anda tidak memiliki akses ke ruangan ini." });
        }
      }

      const itemIds = input.lines.map((line) => line.itemId);
      if (new Set(itemIds).size !== itemIds.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Barang yang sama tidak boleh dimasukkan dua kali dalam satu permintaan." });
      }

      const activeItems = await db
        .select({ id: items.id, sourceWarehouseId: items.sourceWarehouseId })
        .from(items)
        .where(and(eq(items.active, true), inArray(items.id, itemIds)));
      if (activeItems.length !== itemIds.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Salah satu barang tidak ditemukan atau sudah tidak aktif." });
      }

      if (activeItems.some((item) => item.sourceWarehouseId === null)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Ada barang yang belum dipetakan ke gudang sumber. Minta admin melengkapi gudang sumber barang tersebut.",
        });
      }
      const sourceWarehouseId = activeItems[0]?.sourceWarehouseId;
      if (sourceWarehouseId === null || sourceWarehouseId === undefined || activeItems.some((item) => item.sourceWarehouseId !== sourceWarehouseId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Satu permintaan hanya boleh berisi barang dari satu gudang sumber. Pisahkan permintaan berdasarkan gudang.",
        });
      }
      const sourceWarehouseRows = await db
        .select({ id: warehouses.id })
        .from(warehouses)
        .where(and(
          eq(warehouses.id, sourceWarehouseId),
          eq(warehouses.active, true),
          eq(warehouses.kind, "source"),
        ))
        .limit(1);
      if (!sourceWarehouseRows[0]) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Gudang sumber barang tidak ditemukan atau sudah tidak aktif.",
        });
      }

      const requestDate = input.requestDate;
      if (!isRequestDateWithinWindow(requestDate)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Tanggal kebutuhan harus hari ini sampai maksimal 7 hari ke depan." });
      }
      const now = new Date();
      const roomId = input.roomId;
      const requestAuditInput = { ...input, roomId, requestDate, sourceWarehouseId };

      const result = await db.transaction(async (tx) => {
        // Serialize requests from the same account for the same date. This prevents
        // concurrent tabs from assigning one operator to two rooms.
        const requesterRows = await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, ctx.user.id))
          .limit(1)
          .for("update");
        if (!requesterRows[0]) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Akun petugas tidak ditemukan." });
        }

        const requesterLocks = await tx
          .select({ roomId: requestDayLocks.roomId })
          .from(requestDayLocks)
          .where(and(
            eq(requestDayLocks.requesterId, ctx.user.id),
            eq(requestDayLocks.requestDate, requestDate),
          ))
          .orderBy(requestDayLocks.id)
          .limit(1);
        const requesterLock = requesterLocks[0];
        if (!canReuseRequesterDayRoomLock(requesterLock ? Number(requesterLock.roomId) : null, roomId)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Akun Anda sudah mengajukan permintaan untuk ruangan lain pada tanggal ini. Pengajuan berikutnya hanya boleh untuk ruangan yang sama.",
          });
        }

        // The first requester of a room/day becomes the PIC for that room/day.
        // The same PIC may make follow-up requests, but another PIC cannot take over.
        await tx.insert(requestDayLocks)
          .values({ roomId, requestDate, requesterId: ctx.user.id })
          .onConflictDoNothing({
            target: [requestDayLocks.roomId, requestDayLocks.requestDate],
          });

        const lockRows = await tx
          .select()
          .from(requestDayLocks)
          .where(and(eq(requestDayLocks.roomId, roomId), eq(requestDayLocks.requestDate, requestDate)))
          .limit(1);
        const lock = lockRows[0];

        if (!lock) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "PIC request ruangan tidak dapat ditentukan." });
        }

        if (!canReuseRequestDayLock(Number(lock.requesterId), Number(ctx.user.id))) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Ruangan ini sudah memiliki PIC pada tanggal kebutuhan tersebut. PIC tersebut yang dapat membuat request susulan.",
          });
        }

        const requestNo = nowNo("REQ");
        const inserted = await tx.insert(requests).values({
          requestNo,
          roomId,
          createdBy: ctx.user.id,
          requestDate,
          priority: input.priority,
          notes: input.notes,
          status: "submitted",
          submittedAt: now,
        }).returning({ id: requests.id });
        const requestId = inserted[0]?.id;
        if (!requestId) {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Nomor permintaan gagal dibuat." });
        }

        await tx.insert(requestItems).values(
          input.lines.map((line) => ({ requestId, itemId: line.itemId, requestedQty: line.requestedQty }))
        );

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "create",
          entityType: "request",
          entityId: requestId,
          beforeData: null,
          afterData: requestAuditInput,
          notes: `Permintaan ${requestNo} diajukan`,
        });

        return { requestId, requestNo };
      });

      return result;
    }),
    verify: adminProcedure.input(z.object({
      requestId: z.number().int(),
      status: z.enum(["approved", "partial", "rejected"]),
      lines: z.array(z.object({
        lineId: z.number().int(),
        approvedQty: z.number().int().min(0),
      })).optional(),
    })).mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Database belum tersedia.",
        });
      }

      if (input.status !== "rejected" && (!input.lines || input.lines.length === 0)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Jumlah persetujuan harus diisi untuk permintaan yang disetujui.",
        });
      }

      await ensureCatalog();

      const result = await db.transaction(async (tx) => {
        const requestRows = await tx
          .select()
          .from(requests)
          .where(eq(requests.id, input.requestId))
          .limit(1)
          .for("update");

        const request = requestRows[0];
        if (!request) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Permintaan tidak ditemukan.",
          });
        }

        if (!canTransitionRequestStatus(request.status, input.status)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Status ${request.status} tidak dapat diubah menjadi ${input.status}.`,
          });
        }

        const currentLines = await tx
          .select()
          .from(requestItems)
          .where(eq(requestItems.requestId, input.requestId));

        if (input.status === "rejected") {
          await tx
            .update(requests)
            .set({ status: "rejected", verifiedAt: new Date() })
            .where(eq(requests.id, input.requestId));

          await tx.insert(auditLogs).values({
            actorId: ctx.user.id,
            action: "verify",
            entityType: "request",
            entityId: input.requestId,
            beforeData: request,
            afterData: { status: "rejected", lines: [], transferred: [] },
            notes: "Permintaan ditolak kepala gudang",
          });

          return {
            request,
            status: "rejected" as const,
            lines: [],
            transferred: [],
          };
        }

        if (!input.lines || input.lines.length !== currentLines.length) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Semua item pada permintaan harus diverifikasi.",
          });
        }

        const linesById = new Map(currentLines.map((line) => [line.id, line]));
        const seenLineIds = new Set<number>();
        const approvalByLineId = new Map<number, number>();

        for (const line of input.lines) {
          if (seenLineIds.has(line.lineId)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Item verifikasi duplikat.",
            });
          }
          seenLineIds.add(line.lineId);

          const currentLine = linesById.get(line.lineId);
          if (!currentLine) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Item verifikasi tidak termasuk dalam permintaan ini.",
            });
          }

          try {
            validateApprovedQuantity(currentLine.requestedQty, line.approvedQty);
          } catch {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Jumlah disetujui untuk item ${currentLine.itemId} tidak boleh melebihi jumlah yang diminta.`,
            });
          }

          approvalByLineId.set(line.lineId, line.approvedQty);
        }

        const centralWarehouseRows = await tx
          .select({ id: warehouses.id, name: warehouses.name })
          .from(warehouses)
          .where(and(
            eq(warehouses.kind, "logistics"),
            eq(warehouses.active, true),
          ))
          .limit(1);

        const centralWarehouse = centralWarehouseRows[0];
        if (!centralWarehouse) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Gudang pusat belum dikonfigurasi.",
          });
        }

        try {
          validateApprovalStatus(
            input.status,
            currentLines.map((line) => ({
              requestedQty: line.requestedQty,
              approvedQty: approvalByLineId.get(line.id) ?? 0,
            })),
          );
        } catch (error) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error instanceof Error ? error.message : "Jumlah persetujuan tidak valid.",
          });
        }

        const sortedLines = [...currentLines].sort((a, b) => a.itemId - b.itemId);
        const transferred: Array<{ itemId: number; quantity: number }> = [];

        for (const currentLine of sortedLines) {
          const approvedQty = approvalByLineId.get(currentLine.id) ?? 0;

          const lockedItemRows = await tx
            .select({ id: items.id, name: items.name })
            .from(items)
            .where(and(
              eq(items.id, currentLine.itemId),
              eq(items.active, true),
            ))
            .limit(1)
            .for("update");

          const lockedItem = lockedItemRows[0];
          if (!lockedItem) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Barang ${currentLine.itemId} tidak ditemukan atau sudah tidak aktif.`,
            });
          }

          const warehouseStockRows = await tx
            .select({
              qty: sql<number>`COALESCE(SUM(${stockMovements.quantity}), 0)`,
            })
            .from(stockMovements)
            .where(and(
              eq(stockMovements.itemId, currentLine.itemId),
              isNull(stockMovements.roomId),
            ));

          const available = Number(warehouseStockRows[0]?.qty ?? 0);

          if (approvedQty > available) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Stok Gudang Pusat untuk ${lockedItem.name} tidak cukup. Tersedia ${available}, disetujui ${approvedQty}.`,
            });
          }

          await tx
            .update(requestItems)
            .set({
              approvedQty,
              deliveredQty: approvedQty,
            })
            .where(and(
              eq(requestItems.id, currentLine.id),
              eq(requestItems.requestId, input.requestId),
            ));

          if (approvedQty > 0) {
            await tx.insert(stockMovements).values({
              itemId: currentLine.itemId,
              movementType: "out",
              quantity: -approvedQty,
              sourceWarehouseId: centralWarehouse.id,
              roomId: null,
              requestId: request.id,
              createdBy: ctx.user.id,
              notes: `Distribusi otomatis dari ${centralWarehouse.name} untuk ${request.requestNo}`,
            });

            await tx.insert(stockMovements).values({
              itemId: currentLine.itemId,
              movementType: "in",
              quantity: approvedQty,
              sourceWarehouseId: centralWarehouse.id,
              roomId: request.roomId,
              requestId: request.id,
              createdBy: ctx.user.id,
              notes: `Masuk otomatis ke ruangan dari ${request.requestNo}`,
            });

            transferred.push({
              itemId: currentLine.itemId,
              quantity: approvedQty,
            });
          }
        }

        const totalApproved = transferred.reduce((sum, line) => sum + line.quantity, 0);
        if (totalApproved <= 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Jumlah yang disetujui harus lebih dari 0.",
          });
        }

        const nextStatus = input.status === "partial" ? "partial" : "approved";
        await tx
          .update(requests)
          .set({ status: nextStatus, verifiedAt: new Date() })
          .where(eq(requests.id, input.requestId));

        const verifiedResult = {
          request,
          status: nextStatus,
          lines: currentLines.map((line) => ({
            lineId: line.id,
            approvedQty: approvalByLineId.get(line.id) ?? 0,
          })),
          transferred,
        };

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "verify",
          entityType: "request",
          entityId: input.requestId,
          beforeData: request,
          afterData: {
            status: verifiedResult.status,
            lines: verifiedResult.lines,
            transferred: verifiedResult.transferred,
          },
          notes: "Permintaan disetujui dan stok Gudang Pusat dipindahkan otomatis ke ruangan",
        });

        return verifiedResult;
      });

      return {
        success: true,
        status: result.status,
        transferred: result.transferred,
      };
    }),
  }),
  adjustments: router({
    list: adminProcedure.query(async () => {
      const db = await getDb(); if (!db) return [];
      return db.select({ adjustment: stockAdjustments, item: items, room: rooms }).from(stockAdjustments).leftJoin(items, eq(stockAdjustments.itemId, items.id)).leftJoin(rooms, eq(stockAdjustments.roomId, rooms.id)).orderBy(desc(stockAdjustments.createdAt)).limit(100);
    }),
    applyAdjustment: adminProcedure.input(z.object({ itemId: z.number().int(), roomId: z.number().int().nullable().optional(), adjustmentType: z.enum(["add", "subtract"]), quantity: z.number().int().positive(), physicalQty: z.number().int().min(0), reasonType: z.enum(["forgotten_entry", "holiday_pickup", "damaged", "expired", "emergency", "stocktake", "other"]), reason: z.string().min(10), incidentDate: z.coerce.date() })).mutation(async ({ input, ctx }) => {
      const db = await getDb(); if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database belum tersedia." });

      // Read the balance only after locking the item row. All stock writers
      // must use the same item lock so a physical-count adjustment cannot race
      // with an inbound or request approval for the same SKU.
      return db.transaction(async (tx) => {
        const itemRows = await tx
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.id, input.itemId), eq(items.active, true)))
          .limit(1)
          .for("update");
        if (!itemRows[0]) throw new TRPCError({ code: "BAD_REQUEST", message: "Barang tidak ditemukan atau sudah tidak aktif." });

        if (input.roomId !== null && input.roomId !== undefined) {
          const roomRows = await tx
            .select({ id: rooms.id })
            .from(rooms)
            .where(and(eq(rooms.id, input.roomId), eq(rooms.active, true)))
            .limit(1);
          if (!roomRows[0]) throw new TRPCError({ code: "BAD_REQUEST", message: "Ruangan tidak ditemukan atau sedang tidak aktif." });
        }

        if (input.reasonType === "stocktake" && input.roomId !== null && input.roomId !== undefined) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Stock opname Golog.Irin hanya berlaku untuk Gudang Pusat.",
          });
        }

        const locationFilter = input.roomId === null || input.roomId === undefined
          ? isNull(stockMovements.roomId)
          : eq(stockMovements.roomId, input.roomId);
        const stockRows = await tx
          .select({ qty: sql<number>`COALESCE(SUM(${stockMovements.quantity}), 0)` })
          .from(stockMovements)
          .where(and(eq(stockMovements.itemId, input.itemId), locationFilter));
        const systemQty = Number(stockRows[0]?.qty ?? 0);

        let difference: number;
        try {
          difference = calculateStockDifference(systemQty, input.physicalQty);
        } catch {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Jumlah stok sistem/fisik tidak valid." });
        }

        if (difference === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Stok fisik sama dengan stok sistem. Tidak ada penyesuaian yang perlu diterapkan." });
        }

        const adjustmentType = difference > 0 ? "add" : "subtract";
        const quantity = Math.abs(difference);
        const adjustmentNo = nowNo("ADJ");
        const inserted = await tx.insert(stockAdjustments).values({
          ...input,
          adjustmentType,
          quantity,
          adjustmentNo,
          systemQty,
          status: "applied",
          createdBy: ctx.user.id,
          verifiedBy: ctx.user.id,
          appliedAt: new Date(),
        }).returning({ id: stockAdjustments.id });
        const adjustmentId = inserted[0]?.id;
        if (!adjustmentId) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Penyesuaian stok gagal disimpan." });

        await tx.insert(stockMovements).values({
          itemId: input.itemId,
          movementType: "adjustment",
          quantity: difference,
          roomId: input.roomId,
          adjustmentId,
          createdBy: ctx.user.id,
          notes: input.reason,
          occurredAt: input.incidentDate,
        });

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "apply",
          entityType: "stock_adjustment",
          entityId: adjustmentId,
          beforeData: { systemQty },
          afterData: {
            ...input,
            adjustmentNo,
            adjustmentType,
            quantity,
            difference,
            finalQty: input.physicalQty,
            status: "applied",
            verifiedBy: ctx.user.id,
          },
          notes: "Rekonsiliasi stok berdasarkan hasil fisik",
        });

        return { adjustmentId, adjustmentNo, systemQty, physicalQty: input.physicalQty, difference, finalQty: input.physicalQty };
      });
    }),
    applyBulkStocktake: adminProcedure.input(z.object({
      lines: z.array(z.object({
        itemId: z.number().int().positive(),
        physicalQty: z.number().int().min(0),
      })).min(1).max(5000),
      reason: z.string().min(10).max(1000),
      incidentDate: z.coerce.date(),
    })).mutation(async ({ input, ctx }) => {
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Database belum tersedia.",
        });
      }

      const uniqueItemIds = new Set(input.lines.map((line) => line.itemId));
      if (uniqueItemIds.size !== input.lines.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Barang yang sama tidak boleh muncul dua kali dalam satu stock opname.",
        });
      }

      const applied = await db.transaction(async (tx) => {
        const results: Array<{
          adjustmentId: number;
          adjustmentNo: string;
          itemId: number;
          systemQty: number;
          physicalQty: number;
          difference: number;
        }> = [];

        // Lock item rows in a stable order to reduce deadlock risk when stocktakes overlap.
        for (const line of [...input.lines].sort((a, b) => a.itemId - b.itemId)) {
          const itemRows = await tx
            .select({ id: items.id, name: items.name })
            .from(items)
            .where(and(eq(items.id, line.itemId), eq(items.active, true)))
            .limit(1)
            .for("update");

          const item = itemRows[0];
          if (!item) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Barang dengan ID ${line.itemId} tidak ditemukan atau sudah tidak aktif.`,
            });
          }

          const stockRows = await tx
            .select({
              quantity: sql<number>`COALESCE(SUM(${stockMovements.quantity}), 0)`,
            })
            .from(stockMovements)
            .where(and(
              eq(stockMovements.itemId, line.itemId),
              isNull(stockMovements.roomId),
            ));

          const systemQty = Number(stockRows[0]?.quantity ?? 0);
          const difference = calculateStockDifference(systemQty, line.physicalQty);

          if (difference === 0) {
            continue;
          }

          const adjustmentType = difference > 0 ? "add" : "subtract";
          const quantity = Math.abs(difference);
          const adjustmentNo = nowNo("ADJ");

          const inserted = await tx
            .insert(stockAdjustments)
            .values({
              itemId: line.itemId,
              roomId: null,
              adjustmentType,
              quantity,
              systemQty,
              physicalQty: line.physicalQty,
              reasonType: "stocktake",
              reason: input.reason,
              incidentDate: input.incidentDate,
              adjustmentNo,
              status: "applied",
              createdBy: ctx.user.id,
              verifiedBy: ctx.user.id,
              appliedAt: new Date(),
            })
            .returning({ id: stockAdjustments.id });

          const adjustmentId = inserted[0]?.id;
          if (!adjustmentId) {
            throw new TRPCError({
              code: "INTERNAL_SERVER_ERROR",
              message: `Penyesuaian ${item.name} gagal disimpan.`,
            });
          }

          await tx.insert(stockMovements).values({
            itemId: line.itemId,
            movementType: "adjustment",
            quantity: difference,
            roomId: null,
            adjustmentId,
            createdBy: ctx.user.id,
            notes: input.reason,
            occurredAt: input.incidentDate,
          });

          results.push({
            adjustmentId,
            adjustmentNo,
            itemId: line.itemId,
            systemQty,
            physicalQty: line.physicalQty,
            difference,
          });
        }

        await tx.insert(auditLogs).values({
          actorId: ctx.user.id,
          action: "bulk_apply",
          entityType: "stocktake",
          entityId: null,
          beforeData: { itemCount: input.lines.length },
          afterData: {
            itemCount: input.lines.length,
            adjusted: results.length,
            noDifference: input.lines.length - results.length,
            adjustments: results,
          },
          notes: "Stock opname gudang pusat diproses sekaligus",
        });

        return results;
      });

      const increase = applied
        .filter((row) => row.difference > 0)
        .reduce((sum, row) => sum + row.difference, 0);
      const decrease = applied
        .filter((row) => row.difference < 0)
        .reduce((sum, row) => sum + Math.abs(row.difference), 0);

      return {
        checked: input.lines.length,
        adjusted: applied.length,
        noDifference: input.lines.length - applied.length,
        increase,
        decrease,
        adjustments: applied,
      };
    }),
  }),
  reports: router({
    movements: adminProcedure.input(
      z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }).optional(),
    ).query(({ input }) => getReportMovements(input?.from, input?.to)),
    monthly: adminProcedure.input(
      z.object({ month: z.string().regex(/^\d{4}-\d{2}$/) }),
    ).query(async ({ input }) => {
      try {
        return await getMonthlyReportData(input.month);
      } catch (error) {
        console.error("[Reports] monthly report failed:", error);
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Laporan bulanan gagal disiapkan. Silakan coba lagi.",
        });
      }
    }),
  }),
});

export type AppRouter = typeof appRouter;
