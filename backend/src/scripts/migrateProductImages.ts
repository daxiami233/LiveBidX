import { mkdirSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";
import { Buffer } from "node:buffer";
import { prisma } from "../config/prisma.js";

const uploadRoot = join(process.cwd(), "backend", "uploads", "products");
const systemUploadDir = join(process.cwd(), "backend", "uploads", "system");
const defaultImagePath = join(systemUploadDir, "default-product.svg");
const defaultImageSvg = [
  "<svg xmlns='http://www.w3.org/2000/svg' width='600' height='600' viewBox='0 0 600 600'>",
  "<rect width='600' height='600' fill='#eef3fa'/>",
  "<path d='M180 360l86-94 68 70 42-46 44 70H180z' fill='#c4d0e0'/>",
  "<circle cx='390' cy='210' r='36' fill='#d8e0ec'/>",
  "</svg>"
].join("");

function ensureStorage() {
  mkdirSync(uploadRoot, { recursive: true });
  mkdirSync(systemUploadDir, { recursive: true });
  try {
    writeFileSync(defaultImagePath, defaultImageSvg, { flag: "wx" });
  } catch {}
}

function extensionFromDataUrl(imageUrl: string) {
  if (imageUrl.startsWith("data:image/png")) return ".png";
  if (imageUrl.startsWith("data:image/webp")) return ".webp";
  return ".jpg";
}

async function main() {
  ensureStorage();
  const products = await prisma.product.findMany({
    where: { imageUrl: { startsWith: "data:image/" } },
    select: { id: true, title: true, imageUrl: true }
  });

  for (const product of products) {
    const commaIndex = product.imageUrl.indexOf(",");
    if (commaIndex < 0) continue;
    const meta = product.imageUrl.slice(0, commaIndex);
    const payload = product.imageUrl.slice(commaIndex + 1);
    const buffer = Buffer.from(payload, meta.includes(";base64") ? "base64" : "utf8");
    const ext = extensionFromDataUrl(product.imageUrl);
    const filename = `${product.id}${ext}`;
    const filePath = join(uploadRoot, filename);
    writeFileSync(filePath, buffer);
    await prisma.product.update({
      where: { id: product.id },
      data: { imageUrl: `/uploads/products/${filename}` }
    });
    console.log(`migrated ${product.id} ${product.title}`);
  }

  const blobProducts = await prisma.product.findMany({
    where: { imageUrl: { startsWith: "blob:" } },
    select: { id: true, title: true }
  });

  for (const product of blobProducts) {
    await prisma.product.update({
      where: { id: product.id },
      data: { imageUrl: "/uploads/system/default-product.svg" }
    });
    console.log(`reset ${product.id} ${product.title}`);
  }

  console.log(`done: data=${products.length}, blob=${blobProducts.length}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
