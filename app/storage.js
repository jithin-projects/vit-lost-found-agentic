// S3 for photos (or local disk fallback when BUCKET_NAME is not configured).
// Amplify's S3 integration sets BUCKET_NAME and BUCKET_REGION, and EC2 setup copies that.
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_PHOTOS_DIR = path.join(__dirname, ".local-data", "photos");

const Bucket = process.env.BUCKET_NAME;
const s3 = Bucket ? new S3Client({ region: process.env.BUCKET_REGION || process.env.AWS_REGION || "us-east-1" }) : null;

function localPhotoPath(key) {
  const safeName = path.basename(String(key || "").replace(/\\/g, "/"));
  return path.join(LOCAL_PHOTOS_DIR, safeName);
}

export async function putPhoto(key, body, contentType) {
  if (s3) {
    return s3.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType }));
  }
  const filePath = localPhotoPath(key);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, body);
  fs.writeFileSync(`${filePath}.meta.json`, JSON.stringify({ contentType: contentType || "image/jpeg" }));
}

export async function getPhoto(key) {
  if (s3) {
    return s3.send(new GetObjectCommand({ Bucket, Key: key }));
  }
  const filePath = localPhotoPath(key);
  const buf = fs.readFileSync(filePath);
  let ContentType = "image/jpeg";
  try {
    const meta = JSON.parse(fs.readFileSync(`${filePath}.meta.json`, "utf8"));
    ContentType = meta.contentType || ContentType;
  } catch { /* default image/jpeg */ }
  return { ContentType, Body: Readable.from(buf) };
}
