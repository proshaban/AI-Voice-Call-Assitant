import type { Client, Prisma } from "@prisma/client";
import { prisma } from "./prisma.js";

/**
 * The client with this phone number, created when there is none. Safe when two
 * requests ask for the same new number at once (Prisma's upsert is not).
 */
export async function clientByPhone(
  phone: string,
  name?: string | null,
  db: Prisma.TransactionClient = prisma,
): Promise<Client> {
  await db.client.createMany({ data: [{ phone, name }], skipDuplicates: true });
  return db.client.findUniqueOrThrow({ where: { phone } });
}
