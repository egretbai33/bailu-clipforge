import { createHash } from "crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { getUploadsDir } from "@/lib/paths";
import { StudioContractError, type StudioProjectInput } from "./contract";

export class BailuProjectInputError extends StudioContractError {
  constructor() { super(); this.name = "BailuProjectInputError"; }
}

function invalid(): never { throw new BailuProjectInputError(); }

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`).join(",")}}`;
}

export function projectInputRevision(input: StudioProjectInput): string {
  return createHash("sha256").update(stableJson({
    media: {
      content_sha256: input.media.content_sha256,
      mime_type: input.media.mime_type,
      size_bytes: input.media.size_bytes,
    },
    script: input.script,
  })).digest("hex");
}

function verifyBytes(input: StudioProjectInput): Buffer {
  const bytes = Buffer.from(input.media.content_base64, "base64");
  if (bytes.length !== input.media.size_bytes || bytes.toString("base64") !== input.media.content_base64
    || createHash("sha256").update(bytes).digest("hex") !== input.media.content_sha256) invalid();
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  if ((input.media.mime_type === "image/png" && !png) || (input.media.mime_type === "image/jpeg" && !jpeg)) invalid();
  return bytes;
}

export function materializeProjectInput(
  sqlite: Database.Database,
  externalProjectId: string,
  title: string,
  input: StudioProjectInput,
): { revision: string; filePath: string } {
  const bytes = verifyBytes(input);
  const revision = projectInputRevision(input);
  const extension = input.media.mime_type === "image/png" ? "png" : "jpg";
  const root = getUploadsDir();
  mkdirSync(root, { recursive: true });
  const projectDir = path.join(root, "bailu", externalProjectId);
  mkdirSync(projectDir, { recursive: true });
  const realRoot = realpathSync(root);
  const realProject = realpathSync(projectDir);
  const rel = path.relative(realRoot, realProject);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) invalid();
  const filePath = path.join(realProject, `${input.media.content_sha256}.${extension}`);
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath);
    if (existing.length !== bytes.length || createHash("sha256").update(existing).digest("hex") !== input.media.content_sha256) invalid();
  } else {
    writeFileSync(filePath, bytes, { flag: "wx" });
    chmodSync(filePath, 0o444);
  }
  const stats = statSync(filePath);
  if (!stats.isFile() || stats.nlink !== 1 || stats.size !== bytes.length) invalid();
  // The existing compositor deliberately resolves only its own /api/files/
  // references back under APP_DATA_DIR/uploads. Keep the real absolute path
  // private and persist that internal reference in project/editing rows.
  const internalFileRef = `/api/files/bailu/${externalProjectId}/${input.media.content_sha256}.${extension}`;

  const now = Math.floor(Date.now() / 1000);
  // ClipForge IDs are global primary keys, so the same canonical source may
  // legitimately seed more than one project without colliding.
  const assetId = `bailu-asset-${externalProjectId}-${input.media.content_sha256.slice(0, 16)}`;
  const scriptId = `bailu-script-${externalProjectId}-${revision.slice(0, 16)}`;
  const shot = {
    shotId: 0,
    type: "product_reveal",
    duration: input.script.shot.duration_seconds,
    description: input.script.shot.description,
    camera: input.script.shot.camera,
    visualSource: "product_image",
    transition: "direct_concat",
    voiceover: input.script.shot.voiceover,
    motion: input.script.shot.camera,
  };
  sqlite.prepare(`INSERT INTO projects(id,name,status,content_type,product_name,product_images,video_mode,source_type,created_at,updated_at)
    VALUES(?,?,'assets','product',?,?,'product_closeup','manual',?,?)`).run(
    externalProjectId, title, title, JSON.stringify([internalFileRef]), now, now,
  );
  sqlite.prepare(`INSERT INTO assets(id,project_id,shot_id,type,file_path,provider,model,status,created_at)
    VALUES(?,?,0,'product_image',?,'bailu-main','canonical-artifact-version','done',?)`).run(assetId, externalProjectId, internalFileRef, now);
  sqlite.prepare(`INSERT INTO scripts(id,project_id,version,style_type,title,total_duration,shots,selected,created_at)
    VALUES(?,?,1,'custom',?,?,?,1,?)`).run(
    scriptId, externalProjectId, input.script.title, input.script.shot.duration_seconds, JSON.stringify([shot]), now,
  );
  return { revision, filePath };
}
