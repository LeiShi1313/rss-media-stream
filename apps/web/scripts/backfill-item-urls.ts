import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { PrismaClient } from "@prisma/client";
import { config as loadDotenv } from "dotenv";
import { backfillItemUrls } from "../src/server/modules/items/itemUrlBackfill.js";

const { values } = parseArgs({
  options: {
    apply: { type: "boolean", default: false },
    "batch-size": { type: "string" },
    "feed-id": { type: "string" },
    limit: { type: "string" }
  }
});

loadDotenv({ path: [".env", fileURLToPath(new URL("../../../.env", import.meta.url))], quiet: true });
const prisma = new PrismaClient();
try {
  const result = await backfillItemUrls(prisma, {
    apply: values.apply,
    batchSize: values["batch-size"] === undefined ? undefined : Number(values["batch-size"]),
    feedId: values["feed-id"],
    limit: values.limit === undefined ? undefined : Number(values.limit),
    onProgress: event => console.log(JSON.stringify(event))
  });
  console.log(JSON.stringify(result));
} catch (error) {
  // Database diagnostics may include data from the batch.
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  console.error(JSON.stringify({ event: "failed", code: typeof code === "string" ? code : undefined }));
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
