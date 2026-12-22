import type { Db } from "../db/index";
import type { Prisma } from "../../generated/prisma/client";
import type { InventoryChangeType } from "../db/schema";
import type { LocationRepository } from "../repositories/locationRepository";
import { ServiceError } from "@checkin/component-kit";

export function createLocationService({
  locationRepo,
  db,
}: {
  locationRepo: LocationRepository;
  db: Db;
}) {
  return {
    async listLocations(orgId: string) {
      return locationRepo.findManyByOrg(orgId);
    },

    async createLocation(orgId: string, name: string, userId: number, username?: string) {
      const location = await locationRepo.create(orgId, name.trim());
      await db.locationLog.create({
        data: {
          orgId,
          locationId: location.id,
          userId,
          username: username ?? null,
          changedAt: new Date(),
          eventType: "created",
          nameAfter: location.name,
        },
      });
      return location;
    },

    async updateLocation(id: number, orgId: string, name: string, userId: number, username?: string) {
      const existing = await locationRepo.findOne(id, orgId);
      if (!existing) throw new ServiceError(404, "Location not found");
      const updated = await locationRepo.update(id, orgId, name.trim());
      await db.locationLog.create({
        data: {
          orgId,
          locationId: id,
          userId,
          username: username ?? null,
          changedAt: new Date(),
          eventType: "updated",
          nameBefore: existing.name,
          nameAfter: updated.name,
        },
      });
      return updated;
    },

    async deleteLocation(id: number, orgId: string, userId: number, username?: string) {
      await db.$transaction(async (tx) => {
        // Placing an item share-locks its location, so this lock keeps the in-use check true until the delete commits.
        await tx.$queryRaw`SELECT 1 FROM locations WHERE id = ${id} AND org_id = ${orgId} FOR UPDATE`;
        const existing = await tx.location.findFirst({ where: { id, orgId } });
        if (!existing) throw new ServiceError(404, "Location not found");
        const inUse = await tx.orgItem.findFirst({
          where: { orgId, OR: [{ locationId: id }, { backstockLocationId: id }] },
          select: { id: true },
        });
        if (inUse) throw new ServiceError(409, "Location is in use and cannot be deleted");
        await tx.locationLog.create({
          data: {
            orgId,
            locationId: id,
            userId,
            username: username ?? null,
            changedAt: new Date(),
            eventType: "deleted",
            nameBefore: existing.name,
          },
        });
        await tx.location.delete({ where: { id, orgId } });
      });
    },

    async reassignLocation(sourceId: number, targetId: number, orgId: string, userId: number, username?: string) {
      const source = await locationRepo.findOne(sourceId, orgId);
      if (!source) throw new ServiceError(404, "Location not found");
      const target = await locationRepo.findOne(targetId, orgId);
      if (!target) throw new ServiceError(404, "Target location not found");
      if (sourceId === targetId) throw new ServiceError(400, "targetLocationId must differ from source location");

      const now = new Date();
      await db.$transaction(async (tx) => {
        // Locking the rows first makes the log name exactly the rows this move changes.
        const rows = await tx.$queryRaw<{ gtin13: string; location_id: number | null; backstock_location_id: number | null }[]>`
          SELECT gtin13, location_id, backstock_location_id FROM org_items
          WHERE org_id = ${orgId} AND (location_id = ${sourceId} OR backstock_location_id = ${sourceId})
          ORDER BY id FOR UPDATE`;

        const moved: string[] = [];
        const backstockMoved: string[] = [];
        const backstockCleared: string[] = [];
        const entries: Prisma.InventoryLogCreateManyInput[] = [];
        const entry = (gtin13: string, fieldChanged: string, before: number | null, after: number | null, changeType: InventoryChangeType) =>
          entries.push({
            orgId, userId, username: username ?? null, changedAt: now, changeType, gtin13, fieldChanged,
            valueBefore: before === null ? null : String(before), valueAfter: after === null ? null : String(after), receiptId: null,
          });

        for (const row of rows) {
          const location = row.location_id === sourceId ? targetId : row.location_id;
          const movedBackstock = row.backstock_location_id === sourceId ? targetId : row.backstock_location_id;
          const backstock = movedBackstock === location ? null : movedBackstock;
          if (location !== row.location_id) {
            moved.push(row.gtin13);
            entry(row.gtin13, "locationId", row.location_id, location, "manual");
          }
          if (backstock === row.backstock_location_id) continue;
          // An item never keeps the same location as its backstock, so the move clears that backstock as a side effect.
          if (backstock === null) backstockCleared.push(row.gtin13);
          else backstockMoved.push(row.gtin13);
          entry(row.gtin13, "backstockLocationId", row.backstock_location_id, backstock, backstock === null ? "side_effect" : "manual");
        }

        await tx.orgItem.updateMany({ where: { orgId, gtin13: { in: moved } }, data: { locationId: targetId } });
        await tx.orgItem.updateMany({ where: { orgId, gtin13: { in: backstockMoved } }, data: { backstockLocationId: targetId } });
        await tx.orgItem.updateMany({ where: { orgId, gtin13: { in: backstockCleared } }, data: { backstockLocationId: null } });
        await tx.inventoryLog.createMany({ data: entries });

        await tx.locationLog.create({
          data: {
            orgId,
            locationId: sourceId,
            userId,
            username: username ?? null,
            changedAt: now,
            eventType: "reassigned",
            nameBefore: source.name,
            nameAfter: target.name,
          },
        });
      });
    },
  };
}

export type LocationService = ReturnType<typeof createLocationService>;
