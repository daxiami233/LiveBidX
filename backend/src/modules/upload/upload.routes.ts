import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import multer from "multer";
import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { requireRole } from "../../middleware/role.js";
import { asyncHandler } from "../../utils/http.js";

const router = Router();
const uploadRoot = join(process.cwd(), "backend", "uploads");
const productUploadDir = join(uploadRoot, "products");
const systemUploadDir = join(uploadRoot, "system");
const defaultProductImagePath = join(systemUploadDir, "default-product.svg");
const defaultProductImageUrl = "/uploads/system/default-product.svg";

const defaultProductImageSvg = [
  "<svg xmlns='http://www.w3.org/2000/svg' width='600' height='600' viewBox='0 0 600 600'>",
  "<rect width='600' height='600' fill='#eef3fa'/>",
  "<path d='M180 360l86-94 68 70 42-46 44 70H180z' fill='#c4d0e0'/>",
  "<circle cx='390' cy='210' r='36' fill='#d8e0ec'/>",
  "</svg>"
].join("");

function ensureUploadStorage() {
  mkdirSync(productUploadDir, { recursive: true });
  mkdirSync(systemUploadDir, { recursive: true });
  try {
    writeFileSync(defaultProductImagePath, defaultProductImageSvg, { flag: "wx" });
  } catch {
    // 默认占位图已存在就跳过。
  }
}

ensureUploadStorage();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => callback(null, productUploadDir),
    filename: (_req, file, callback) => {
      const ext =
        file.mimetype === "image/png" ? "png" :
        file.mimetype === "image/webp" ? "webp" :
        "jpg";
      callback(null, `${Date.now()}-${randomUUID()}.${ext}`);
    }
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, callback) => {
    if (["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      callback(null, true);
      return;
    }

    callback(new Error("商品图片仅支持 JPG、PNG、WEBP 格式"));
  }
});

router.post(
  "/images",
  requireAuth,
  requireRole("HOST"),
  upload.single("image") as unknown as Parameters<typeof router.post>[1],
  asyncHandler(async (req, res) => {
    if (!req.file) {
      res.status(400).json({ message: "请先选择要上传的图片" });
      return;
    }

    res.status(201).json({
      imageUrl: `/uploads/products/${req.file.filename}`
    });
  })
);

export { defaultProductImageUrl, uploadRoot };
export default router;
