// Publisher Panel — Cloudflare Worker entry point.
// Owner + workspace admins (v2): the owner adds their own admin(s); an admin
// logs in with their own email/password and can publish + view history in
// the owner's workspace, but CANNOT see tokens or change channels/settings
// or manage users. Every query is scoped by workspace owner id; adding
// signup later = inserting users.
// Env bindings: DB (D1), ASSETS (Static Assets: public/index.html).
// NO R2: R2 cannot be enabled without a payment card on file and the user
// has none — files are streamed through the Worker and forwarded
// immediately, never stored (see README.md). Secrets: SESSION_SECRET, TOKEN_KEY.
// Cron: scheduled() runs the smart-publish poll once a minute (see smart.ts).

import { decryptToken, encryptToken, hashPassword, importTokenKey, newSalt, signSession, verifySession } from "./lib/crypto";
import { buildPlatformText, type WatchButton } from "./lib/buttons";
import { canonicalAudioName, compressionPlan, eitaaAudioName, parseId3, rebuildId3v23, DEFAULT_TARGET_MB, MAX_UPLOAD_MB } from "./lib/media";
import { downloadTelegramFile, downloadTimeoutMs, isOversizeForTelegramDownload, normalizeChannelPost, type NormalizedPost, type PendingEntry, type TelegramUpdate } from "./lib/smart";
import { deletePlatformMessage, discoverRubikaChannels, editPlatformMessage, editTelegramButtons, isRubikaGuid, saveRubikaAddress, sendMediaGroup, sendToPlatform, testConnection, type MediaKind, type Platform, type SendInput } from "./lib/platforms";
import * as meta from "./lib/meta";
import * as igweb from "./lib/igweb";
import * as iglogin from "./lib/iglogin";

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  MEDIA?: KVNamespace; // public media hosting for Meta + scheduled files + library
  SESSION_SECRET: string;
  TOKEN_KEY: string;
  ADMIN_EMAIL?: string;
  EITAAYAR_API_URL?: string;
}

const PLATFORMS: Platform[] = ["telegram", "bale", "rubika", "eitaa", "instagram", "facebook"];
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8" } });
const uid = () => crypto.randomUUID();

interface AuthUser { id: string; email: string; role: string; ownerId: string | null }

async function currentUser(env: Env, req: Request): Promise<AuthUser | null> {
  const cookie = req.headers.get("cookie") ?? "";
  const m = cookie.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;
  const userId = await verifySession(env.SESSION_SECRET, m[1]);
  if (!userId) return null;
  const row: any = await env.DB.prepare("SELECT id, email, role, owner_id FROM users WHERE id = ?").bind(userId).first();
  if (!row) return null;
  // Legacy rows (pre-v2) have no role/owner_id: they are owners.
  return { id: row.id, email: row.email, role: row.role ?? "owner", ownerId: row.owner_id ?? null };
}

/** The workspace every query is scoped to: the owner themself, or an admin's owner. */
function workspaceOwnerId(auth: AuthUser): string {
  return auth.role === "admin" && auth.ownerId ? auth.ownerId : auth.id;
}
function isOwner(auth: AuthUser): boolean {
  return auth.role !== "admin";
}

async function getChannels(env: Env, userId: string, hideTokens = false) {
  const { results } = await env.DB.prepare("SELECT id, platform, name, address, token_hint, link_finder_url, channel_link, enabled FROM channels WHERE user_id = ?").bind(userId).all();
  const rows = (results ?? []) as any[];
  // Admins must never see even the token hint.
  if (hideTokens) return rows.map(({ token_hint, ...rest }: any) => rest);
  return rows;
}

async function getToken(env: Env, userId: string, platform: Platform, channelId?: string): Promise<string | null> {
  const row: any = channelId
    ? await env.DB.prepare("SELECT token_enc FROM channels WHERE user_id = ? AND id = ?").bind(userId, channelId).first()
    : await env.DB.prepare("SELECT token_enc FROM channels WHERE user_id = ? AND platform = ? ORDER BY created_at LIMIT 1").bind(userId, platform).first();
  if (!row?.token_enc) return null;
  return decryptToken(await importTokenKey(env.TOKEN_KEY), row.token_enc);
}

async function getSettings(env: Env, userId: string): Promise<Record<string, string>> {
  const { results } = await env.DB.prepare("SELECT key, value FROM settings WHERE user_id = ?").bind(userId).all();
  const out: Record<string, string> = {};
  for (const r of results ?? []) out[(r as any).key] = (r as any).value;
  return out;
}

/** Default link-finder targets (old panel, verified 2026-12-06/07). A channel
 *  row with an empty link_finder_url falls back to these, so the
 *  link-finder button works even before the user fills the field. */
const DEFAULT_LINK_FINDER: Record<Platform, string> = {
  telegram: "https://t.me/spiritual_mind/6597",
  bale: "https://ble.ir/spiritual_mind1/8651059482215140053/1731314884370",
  rubika: "",
  eitaa: "",
  instagram: "",
  facebook: "",
};

function linkFinderFor(channels: any[], settings: Record<string, string>, platform: Platform): string {
  const ch = channels.find((x) => x.platform === platform);
  return String(ch?.link_finder_url || settings[`${platform}_link_finder_url`] || DEFAULT_LINK_FINDER[platform] || "");
}

/** Per-channel header/signature (old panel feature): optional lines the
 *  owner sets per platform, applied above the text / below the text,
 *  before the channel footer. Stored as settings header_<platform> /
 *  signature_<platform>. */
function applyHeaderSignature(settings: Record<string, string>, platform: Platform, text: string): string {
  const header = String(settings[`header_${platform}`] ?? "").trim();
  const signature = String(settings[`signature_${platform}`] ?? "").trim();
  let out = text;
  if (header) out = header + "\n\n" + out;
  if (signature) out = out.replace(/\s+$/, "") + "\n\n" + signature;
  return out;
}

function footerFor(channels: any[], platform: Platform): { link: string; handle: string } {
  const c = channels.find((x) => x.platform === platform);
  const defaults: Record<Platform, string> = {
    telegram: "https://t.me/spiritual_mind",
    bale: "https://ble.ir/spiritual_mind1",
    rubika: "https://rubika.ir/spiritual_mind",
    eitaa: "https://eitaa.com/spiritual_mind1",
    instagram: "https://instagram.com/alimoghaddam.ir",
    facebook: "https://facebook.com/",
  };
  return { link: c?.channel_link || defaults[platform], handle: (c?.address ?? "").replace(/^@/, "") };
}


/* ===== Ilqar Hub v3 (2026-12-15): dashboard / calendar / library /
   automation rules / recurring + timed-delete posts. Schema is ensured
   lazily at runtime (and shipped as migrations/0005_hub.sql) so a deploy
   can never break on a forgotten manual migration. ===== */
let hubSchemaReady = false;
async function ensureHubSchema(env: Env): Promise<void> {
  if (hubSchemaReady) return;
  const stmts = [
    `CREATE TABLE IF NOT EXISTS library_items (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL,
       kind TEXT NOT NULL DEFAULT 'caption', body TEXT NOT NULL DEFAULT '',
       url TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '',
       created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS automation_rules (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
       keyword TEXT NOT NULL, response_text TEXT NOT NULL,
       enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL)`,
    "CREATE INDEX IF NOT EXISTS idx_library_user ON library_items(user_id, created_at DESC)",
    "CREATE INDEX IF NOT EXISTS idx_rules_user ON automation_rules(user_id, enabled)",
    `CREATE TABLE IF NOT EXISTS automation_flows (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
       trigger_type TEXT NOT NULL, keyword TEXT NOT NULL DEFAULT '',
       match_type TEXT NOT NULL DEFAULT 'contains', response_text TEXT NOT NULL DEFAULT '',
       response_url TEXT NOT NULL DEFAULT '', button_title TEXT NOT NULL DEFAULT '',
       image_url TEXT NOT NULL DEFAULT '', action TEXT NOT NULL DEFAULT 'reply',
       follow_gate INTEGER NOT NULL DEFAULT 0, reminder_hours INTEGER NOT NULL DEFAULT 0,
       enabled INTEGER NOT NULL DEFAULT 1, hits INTEGER NOT NULL DEFAULT 0,
       created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS leads (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, platform TEXT NOT NULL DEFAULT 'instagram',
       ig_user_id TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '',
       kind TEXT NOT NULL DEFAULT 'form', data TEXT NOT NULL DEFAULT '',
       created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS webhook_events (
       id TEXT PRIMARY KEY, user_id TEXT, kind TEXT, created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS conversation_state (
       user_id TEXT NOT NULL, ig_user_id TEXT NOT NULL, state TEXT NOT NULL,
       flow_id TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, ig_user_id))`,
    `CREATE TABLE IF NOT EXISTS scheduled_messages (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, ig_user_id TEXT NOT NULL,
       text TEXT NOT NULL, send_at INTEGER NOT NULL, sent_at INTEGER,
       created_at INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS secure_settings (
       user_id TEXT NOT NULL, key TEXT NOT NULL, value_enc TEXT NOT NULL,
       PRIMARY KEY (user_id, key))`,
    `CREATE TABLE IF NOT EXISTS media_library (
       id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kv_key TEXT NOT NULL,
       name TEXT NOT NULL, kind TEXT NOT NULL, mime TEXT NOT NULL,
       size INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  ];
  for (const q of stmts) await env.DB.prepare(q).run();
  const { results } = await env.DB.prepare("PRAGMA table_info(posts)").all();
  const cols = new Set(((results ?? []) as any[]).map((r) => String(r.name)));
  const adds: [string, string][] = [
    ["tags", "ALTER TABLE posts ADD COLUMN tags TEXT NOT NULL DEFAULT ''"],
    ["campaign", "ALTER TABLE posts ADD COLUMN campaign TEXT NOT NULL DEFAULT ''"],
    ["repeat_rule", "ALTER TABLE posts ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT ''"],
    ["auto_delete_at", "ALTER TABLE posts ADD COLUMN auto_delete_at INTEGER"],
    ["auto_deleted_at", "ALTER TABLE posts ADD COLUMN auto_deleted_at INTEGER"],
    ["ig_format", "ALTER TABLE posts ADD COLUMN ig_format TEXT NOT NULL DEFAULT ''"],
    ["media_keys", "ALTER TABLE posts ADD COLUMN media_keys TEXT NOT NULL DEFAULT '[]'"],
  ];
  for (const [name, sql] of adds) if (!cols.has(name)) await env.DB.prepare(sql).run();
  // Multi-account: drop UNIQUE(user_id, platform) so several accounts per
  // platform can be connected (NovinHub-style multi-page).
  try {
    const tbl: any = await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='channels'").first();
    if (tbl?.sql && /UNIQUE\(user_id,\s*platform\)/.test(tbl.sql)) {
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE channels_multi (
          id TEXT PRIMARY KEY, user_id TEXT NOT NULL, platform TEXT NOT NULL,
          name TEXT NOT NULL, address TEXT NOT NULL, token_enc TEXT, token_hint TEXT,
          link_finder_url TEXT, channel_link TEXT, enabled INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL, UNIQUE(user_id, platform, address))`),
        env.DB.prepare("INSERT OR IGNORE INTO channels_multi SELECT id,user_id,platform,name,address,token_enc,token_hint,link_finder_url,channel_link,enabled,created_at FROM channels"),
        env.DB.prepare("DROP TABLE channels"),
        env.DB.prepare("ALTER TABLE channels_multi RENAME TO channels"),
      ]);
    }
  } catch { /* already multi or fresh */ }
  hubSchemaReady = true;
}

async function loadAutomationRules(env: Env, userId: string): Promise<any[]> {
  try {
    const { results } = await env.DB.prepare(
      "SELECT keyword, response_text FROM automation_rules WHERE user_id=? AND enabled=1 ORDER BY created_at").bind(userId).all();
    return (results ?? []) as any[];
  } catch { return []; }
}

/** Keyword automation (NovinHub-style, but executed in the delivery path):
 *  when a post contains the keyword, the rule text (hashtags, CTA, shop
 *  line…) is appended once. Applies to panel posts AND smart forwards. */
function applyAutomationRules(rules: any[], text: string): string {
  let out = String(text ?? "");
  for (const r of rules) {
    const kw = String(r.keyword ?? "").trim();
    const add = String(r.response_text ?? "").trim();
    if (kw && add && out.toLowerCase().includes(kw.toLowerCase()) && !out.includes(add)) {
      out = out.replace(/\s+$/, "") + "\n\n" + add;
    }
  }
  return out;
}


/* ===== Meta media hosting (KV) =====
   Instagram/Facebook fetch media from a public URL, and scheduled file
   posts need storage. Files live in KV under an unguessable key and are
   served from /media/<key>. Publish copies expire in 7 days; library and
   scheduled copies keep their own TTL. */
const DEFAULT_BASE = "https://ilqar-hub.ilqar-labs.workers.dev";
async function publicBase(env: Env, userId: string): Promise<string> {
  const settings = await getSettings(env, userId);
  return (settings.public_base_url || DEFAULT_BASE).replace(/\/$/, "");
}
async function storeMedia(env: Env, bytes: Uint8Array, mime: string, name: string, ttlDays = 7): Promise<string | null> {
  if (!env.MEDIA) return null;
  const ext = (name.split(".").pop() || "bin").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "bin";
  const key = `${crypto.randomUUID()}.${ext}`;
  await env.MEDIA.put(key, bytes, {
    expirationTtl: Math.max(3600, ttlDays * 86400),
    metadata: { mime, name },
  });
  return key;
}
async function mediaUrlFor(env: Env, userId: string, bytes: Uint8Array, mime: string, name: string): Promise<string | undefined> {
  const key = await storeMedia(env, bytes, mime, name, 7);
  if (!key) return undefined;
  return `${await publicBase(env, userId)}/media/${key}`;
}
async function hmacHex(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function getSecureSetting(env: Env, userId: string, key: string): Promise<string> {
  const row: any = await env.DB.prepare("SELECT value_enc FROM secure_settings WHERE user_id=? AND key=?").bind(userId, key).first();
  if (!row?.value_enc) return "";
  try { return await decryptToken(await importTokenKey(env.TOKEN_KEY), row.value_enc); } catch { return ""; }
}
async function setSecureSetting(env: Env, userId: string, key: string, value: string): Promise<void> {
  const enc = await encryptToken(await importTokenKey(env.TOKEN_KEY), value);
  await env.DB.prepare("INSERT INTO secure_settings (user_id, key, value_enc) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value_enc=excluded.value_enc")
    .bind(userId, key, enc).run();
}

/** Deliver one album (multiple files, one caption) to all enabled targets
 *  as ONE grouped post; records one delivery row per platform. Telegram +
 *  Bale get a real sendMediaGroup (verified); Rubika + Eitaa get consecutive
 *  files with the caption only on the first. Chunks of 10 (Telegram's max).
 *  Never caption-only: if a platform's send fails, it is recorded failed. */
async function deliverAlbum(env: Env, userId: string, post: any, files: { kind: string; bytes: Uint8Array; name: string; mime: string }[], opts?: { only?: Platform[]; variants?: { kind: string; bytes: Uint8Array; name: string; mime: string }[]; ownButtons?: WatchButton[] }): Promise<void> {
  const channels = await getChannels(env, userId);
  const settings = await getSettings(env, userId);
  const rules = await loadAutomationRules(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  // Per-platform caps, verified 2026-12-10: Telegram/Bale/Rubika 50 MB,
  // Eitaa 20 MB. The browser-converted small variant is Eitaa-only, so its
  // target never exceeds 19 MB even if an old stored setting says 48.
  const eitaaTargetMb = Math.min(targetMb, 19);
  for (const platform of PLATFORMS) {
    if (opts?.only && !opts.only.includes(platform)) continue;
    const targets = channels.filter((c: any) => c.platform === platform && c.enabled);
    for (let ti = 0; ti < targets.length; ti++) {
    const ch = targets[ti];
    const deliveryPlatform = ti === 0 ? platform : `${platform}:${ch.id}`;
    const token = await getToken(env, userId, platform, ch.id);
    if (!token) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, deliveryPlatform, "failed", "توکن وارد نشده است", 0, Date.now()).run();
      continue;
    }
    // Browser-converted variants (composer albums): only Eitaa gets the
    // converted copy per file. Telegram, Bale and Rubika get the original
    // (or the Telegram variant, <=49 MB) — all three accept up to 50 MB.
    const useFiles = (platform === "eitaa" && opts?.variants?.length === files.length) ? opts.variants : files;
    const chunks: typeof useFiles[] = [];
    for (let i = 0; i < useFiles.length; i += 10) chunks.push(useFiles.slice(i, i + 10));
    // Oversize files for Eitaa need the ffmpeg step — never send a partial album as "sent".
    const needsTranscode = platform === "eitaa" && useFiles.some((f) => compressionPlan(f.kind as MediaKind, f.bytes.length, eitaaTargetMb).action === "transcode_needed");
    if (needsTranscode) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, deliveryPlatform, "failed", "یکی از فایل‌های آلبوم بزرگ است و نیاز به فشرده‌سازی دارد — از مرحلهٔ ffmpeg استفاده کنید.", 0, Date.now()).run();
      continue;
    }
    const footer = footerFor(channels, platform);
    const linkFinder = linkFinderFor(channels, settings, platform);
    const platformText = (post.platform_texts as Record<string, string> | undefined)?.[platform];
    let mediaUrls: string[] | undefined;
    if (platform === "instagram" || platform === "facebook") {
      mediaUrls = [];
      for (const f of useFiles) mediaUrls.push((await mediaUrlFor(env, userId, f.bytes, f.mime, f.name)) ?? "");
    }
    const { text, buttons } = buildPlatformText({
      platform, text: applyHeaderSignature(settings, platform, applyAutomationRules(rules, platformText ?? post.text)), footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinder, ownButtons: opts?.ownButtons,
    });
    const caption = text.length > 1024 ? text.slice(0, 1024) : text;
    const followUp = text.length > 1024 ? text.slice(1024) : null;
    let ok = true; let error: string | undefined; let externalId: string | undefined;
    for (let ci = 0; ci < chunks.length; ci++) {
      const chunk = chunks[ci];
      const res = await sendMediaGroup(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, {
        text: ci === 0 ? caption : "", files: chunk,
        buttons: ci === 0 && (platform === "telegram" || platform === "bale") ? buttons : undefined,
        mediaUrls: mediaUrls ? mediaUrls.slice(ci * 10, ci * 10 + 10) : undefined,
        igFormat: post.ig_format || undefined,
      });
      if (!res.ok) { ok = false; error = res.error; break; }
      if (ci === 0) externalId = res.externalId;
    }
    // Long caption remainder, as its own message after the whole album.
    if (ok && followUp) {
      const r = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, { text: followUp, kind: "text" });
      if (!r.ok) { ok = false; error = r.error; }
    }
    await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(uid(), post.id, deliveryPlatform, ok ? "sent" : "failed", externalId ?? null, error ?? null, 1, Date.now()).run();
  }
  }
}

/** Deliver one post to all enabled targets; records a delivery row per platform.
 *  `only` restricts delivery to given platforms (used by /api/retry so a
 *  failed Eitaa copy can be re-sent without duplicating Telegram/Bale/Rubika).
 *  `variant` is the browser-converted (smaller) copy of the file: only
 *  Eitaa gets it (its cap is 20 MB). Telegram, Bale and Rubika get the
 *  original — or the Telegram variant (<=49 MB) for files over 50 MB —
 *  since all three accept up to 50 MB, so a converted file is never judged
 *  by the original's size. */
async function deliver(env: Env, userId: string, post: any, files: { kind: string; bytes: Uint8Array; name: string; mime: string }[], only?: Platform[], variant?: { kind: string; bytes: Uint8Array; name: string; mime: string }, extra?: { ownButtons?: WatchButton[]; variants?: { kind: string; bytes: Uint8Array; name: string; mime: string }[] }): Promise<void> {
  if (files.length > 1) { await deliverAlbum(env, userId, post, files, { only, variants: extra?.variants, ownButtons: extra?.ownButtons }); return; }
  const channels = await getChannels(env, userId);
  const settings = await getSettings(env, userId);
  const rules = await loadAutomationRules(env, userId);
  const targetMb = Number(settings.compress_target_mb ?? DEFAULT_TARGET_MB);
  // Eitaa cap is 20 MB (verified 2026-12-10); clamp the variant target so
  // an old stored setting (e.g. 48) can never send Eitaa an oversize file.
  const eitaaTargetMb = Math.min(targetMb, 19);
  const file = files[0];
  const kind: MediaKind = (post.kind as MediaKind) ?? "text";
  // Audio metadata from the file's own tags (never trust Telegram's mangled name alone).
  let meta: { title?: string; artist?: string; album?: string } = {};
  let canonicalName = post.file_name;
  if (file && kind === "audio") {
    meta = parseId3(file.bytes);
    canonicalName = canonicalAudioName(meta, post.file_name ?? "audio.mp3");
  } else if (!file && variant && kind === "audio") {
    // Phase-2 publish (variant only): read the tags from the variant bytes.
    meta = parseId3(variant.bytes);
    canonicalName = canonicalAudioName(meta, post.file_name ?? "audio.mp3");
  }
  for (const platform of PLATFORMS) {
    if (only && !only.includes(platform)) continue;
    const targets = channels.filter((c: any) => c.platform === platform && c.enabled);
    for (let ti = 0; ti < targets.length; ti++) {
    const ch = targets[ti];
    const deliveryPlatform = ti === 0 ? platform : `${platform}:${ch.id}`;
    const token = await getToken(env, userId, platform, ch.id);
    if (!token) {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, deliveryPlatform, "failed", "توکن وارد نشده است", 0, Date.now()).run();
      continue;
    }
    const footer = footerFor(channels, platform);
    const linkFinder = linkFinderFor(channels, settings, platform);
    const audioCredit = kind === "audio" && meta.artist && meta.title ? `🎵 ${meta.artist} - ${meta.title}` : undefined;
    // Converted variant (if any) goes to Eitaa only; Telegram, Bale and
    // Rubika get the original (or Telegram variant) untouched. BUG FIX
    // (2026-12-08): the old condition required `file` to be present, so
    // /api/publish-variant — which calls deliver() with files=[] and only
    // the variant — always computed sendFile=undefined and every Eitaa send
    // failed with "فایل ضمیمه نشده است". The variant must win for Eitaa
    // whenever it exists, even when the original file is absent.
    const baseFile = (platform === "eitaa" && variant) ? variant : file;
    // ID3 header rebuild (old panel, 2026-12-06): audio sent to Iranian
    // platforms gets a small standard ID3v2.3 UTF-8 header (tags + cover
    // kept, bloated v2.4 XMP/PRIV frames dropped) so Eitaa's parser reads
    // the artist instead of showing the file as a document. Telegram gets
    // the original bytes untouched.
    let sendBytes = baseFile?.bytes;
    if (baseFile && kind === "audio" && platform !== "telegram") sendBytes = rebuildId3v23(baseFile.bytes);
    const sendFile = baseFile ? {
      ...baseFile,
      bytes: sendBytes ?? baseFile.bytes,
      name: platform === "eitaa" && kind === "audio" ? eitaaAudioName(meta, baseFile.name) : (kind === "audio" ? canonicalName : baseFile.name),
    } : undefined;
    const platformText = (post.platform_texts as Record<string, string> | undefined)?.[platform];
    const { text, buttons } = buildPlatformText({
      platform, text: applyHeaderSignature(settings, platform, applyAutomationRules(rules, platformText ?? post.text)), footerLink: footer.link, footerHandle: footer.handle,
      linkFinderUrl: linkFinder, audioCredit, ownButtons: extra?.ownButtons,
    });
    if (platform === "instagram" && kind !== "photo" && kind !== "video") {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, deliveryPlatform, "skipped", "اینستاگرام پست متنی/صوتی ندارد — این پست آنجا منتشر نشد", 0, Date.now()).run();
      continue;
    }
    const input: SendInput = {
      text, kind, file: sendFile, buttons: buttons.length ? buttons : undefined,
      title: meta.title, performer: meta.artist, igFormat: post.ig_format || undefined,
      mediaUrl: (platform === "instagram" || platform === "facebook") && sendFile
        ? await mediaUrlFor(env, userId, sendFile.bytes, sendFile.mime, sendFile.name) : undefined,
    };
    // Compression policy: only Eitaa needs the ffmpeg step (see media.ts) —
    // Telegram, Bale and Rubika accept up to 50 MB, and every file reaching
    // them is at most 50 MB by construction (original or Telegram variant).
    // Judged on the file actually being sent (the converted variant, if any),
    // not on the original — a browser-converted file passes this check.
    if (sendFile && platform === "eitaa" && compressionPlan(kind, sendFile.bytes.length, eitaaTargetMb).action === "transcode_needed") {
      await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
        .bind(uid(), post.id, deliveryPlatform, "failed", `فایل بزرگ است و نیاز به فشرده‌سازی دارد (${(sendFile.bytes.length / 1048576).toFixed(1)} مگابایت) — از مرحلهٔ ffmpeg استفاده کنید.`, 0, Date.now()).run();
      continue;
    }
    const res = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, input);
    // Long caption remainder for Rubika/Eitaa (old panel parity): their file
    // sends only carry the first 1024 chars, so the rest goes as a separate
    // message after the file — exactly like Telegram's own follow-up.
    // (telegramStyleSend already does this internally for Telegram/Bale.)
    let finalOk = res.ok;
    let finalError = res.error;
    if (res.ok && sendFile && (platform === "rubika" || platform === "eitaa") && text.length > 1024) {
      const follow = await sendToPlatform(platform, { token, chatId: String(ch.address), eitaaApiUrl: env.EITAAYAR_API_URL }, { text: text.slice(1024), kind: "text" });
      if (!follow.ok) { finalOk = false; finalError = follow.error; }
    }
    await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .bind(uid(), post.id, deliveryPlatform, finalOk ? "sent" : "failed", res.externalId ?? null, finalError ?? null, 1, Date.now()).run();
  }
  }
}

/**
 * Cron maintenance, run on every scheduled tick (even when smart publishing
 * is off — scheduling is independent of the smart toggle):
 *  1. Due scheduled TEXT posts are delivered (files can never be scheduled:
 *     nothing is stored, so /api/publish refuses file+schedule).
 *  2. Self-audit (old panel, 2026-12-07): retry failed TEXT deliveries with
 *     transient causes — one per run, ≥3 min spacing, max 6 attempts, ≤48 h
 *     old. Permanent errors (bad token, INVALID_INPUT, oversize) are
 *     dropped, never retried forever. Edit errors are logged once, not
 *     retried (the button pre-pass already retries once itself).
 */
async function runScheduledAndRetries(env: Env, userId: string): Promise<void> {
  const now = Date.now();
  const { results: due } = await env.DB.prepare(
    "SELECT * FROM posts WHERE user_id = ? AND status = 'scheduled' AND scheduled_at IS NOT NULL AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 5")
    .bind(userId, now).all();
  for (const post of (due ?? []) as any[]) {
    await env.DB.prepare("UPDATE posts SET status='published' WHERE id=?").bind(post.id).run();
    const platformTexts = post.platform_texts ? JSON.parse(post.platform_texts) : undefined;
    let dueFiles: { kind: string; bytes: Uint8Array; name: string; mime: string }[] = [];
    try {
      const keys = JSON.parse(post.media_keys ?? "[]");
      for (const raw of keys) {
        const item = typeof raw === "string" ? JSON.parse(raw) : raw;
        const bytes = env.MEDIA ? await env.MEDIA.get(item.key, "arrayBuffer") : null;
        if (bytes) dueFiles.push({ kind: item.kind, bytes: new Uint8Array(bytes), name: item.name, mime: item.mime });
      }
    } catch { /* text post */ }
    await deliver(env, userId, { ...post, platform_texts: platformTexts }, dueFiles);
    // Recurring post (daily/weekly/monthly): queue the next occurrence.
    const step = post.repeat_rule === "daily" ? 86400000 : post.repeat_rule === "weekly" ? 7 * 86400000 : post.repeat_rule === "monthly" ? 30 * 86400000 : 0;
    if (step) {
      await env.DB.prepare(`INSERT INTO posts (id, user_id, source, text, kind, platform_texts, status, scheduled_at, tags, campaign, repeat_rule, ig_format, media_keys, created_at)
        VALUES (?,?,?,?,?,?,'scheduled',?,?,?,?,?,?,?)`)
        .bind(uid(), userId, "panel", post.text, post.kind ?? "text", post.platform_texts ?? "{}", (post.scheduled_at ?? now) + step,
          post.tags ?? "", post.campaign ?? "", post.repeat_rule, post.ig_format ?? "", post.media_keys ?? "[]", now).run();
    }
  }
  // Timed delete: remove the platform copies when their time comes
  // (Telegram/Bale/Rubika where the API allows; Eitaa stays manual).
  const { results: expiring } = await env.DB.prepare(
    "SELECT * FROM posts WHERE user_id=? AND auto_delete_at IS NOT NULL AND auto_delete_at<=? AND auto_deleted_at IS NULL LIMIT 5")
    .bind(userId, now).all();
  for (const post of (expiring ?? []) as any[]) {
    const channels = await getChannels(env, userId);
    const { results: dels } = await env.DB.prepare("SELECT platform, external_id FROM deliveries WHERE post_id=? AND status='sent'").bind(post.id).all();
    for (const d of (dels ?? []) as any[]) {
      const platform = d.platform as Platform;
      const ch = channels.find((c: any) => c.platform === platform);
      if (!ch || !d.external_id) continue;
      const token = await getToken(env, userId, platform);
      if (token) { try { await deletePlatformMessage(platform, { token, chatId: String(ch.address) }, Number(d.external_id)); } catch { /* best effort */ } }
    }
    await env.DB.prepare("UPDATE posts SET auto_deleted_at=? WHERE id=?").bind(now, post.id).run();
  }
  const { results: failed } = await env.DB.prepare(
    "SELECT d.post_id, d.platform, d.attempts, d.updated_at, d.error, p.text, p.kind, p.created_at FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? AND d.status='failed' AND p.kind='text' AND p.created_at > ? AND d.attempts < 6 AND d.updated_at < ? ORDER BY d.updated_at LIMIT 5")
    .bind(userId, now - 48 * 3600 * 1000, now - 3 * 60 * 1000).all();
  for (const f of (failed ?? []) as any[]) {
    const err = String(f.error ?? "");
    if (/معتبر نیست|INVALID_INPUT|توکن وارد نشده|فایل بزرگ|نیاز به فشرده/.test(err)) {
      // Permanent failure — drop it, never retry forever.
      await env.DB.prepare("UPDATE deliveries SET attempts=6 WHERE post_id=? AND platform=?").bind(f.post_id, f.platform).run();
      continue;
    }
    await deliver(env, userId, { id: f.post_id, text: f.text, kind: "text", file_name: null }, [], [f.platform as Platform]);
    // deliver() rewrites the row with attempts=1 — restore the running count.
    await env.DB.prepare("UPDATE deliveries SET attempts=?, updated_at=? WHERE post_id=? AND platform=?").bind(f.attempts + 1, now, f.post_id, f.platform).run();
  }
}


/* ===== Instagram smart automation (NovinHub-style, executed for real) =====
   Triggers: dm_keyword, comment_keyword, welcome (first DM), story_reply.
   Actions: reply (text / buttons / image), form (ask phone, capture lead),
   showcase (button menu), comment_reply + DM, follow gate, reminder. */
async function igChannel(env: Env, userId: string, channelId?: string): Promise<{ token: string; igId: string; channelId: string; web?: boolean; igl?: boolean; username?: string } | null> {
  const ch: any = channelId
    ? await env.DB.prepare("SELECT id, address FROM channels WHERE user_id=? AND platform='instagram' AND id=?").bind(userId, channelId).first()
    : await env.DB.prepare("SELECT id, address FROM channels WHERE user_id=? AND platform='instagram' AND enabled=1 ORDER BY created_at LIMIT 1").bind(userId).first();
  if (!ch?.address) return null;
  const token = await getToken(env, userId, "instagram", ch.id);
  if (!token) return null;
  const addr = String(ch.address);
  if (addr.startsWith("web:")) {
    const [, username, userid] = addr.split(":");
    return { token, igId: userid ?? "", channelId: ch.id, web: true, username };
  }
  if (addr.startsWith("igl:")) return { token, igId: addr.slice(4), channelId: ch.id, igl: true };
  return { token, igId: addr, channelId: ch.id };
}
async function igChannels(env: Env, userId: string): Promise<{ token: string; igId: string; channelId: string; web?: boolean; igl?: boolean; username?: string }[]> {
  const { results } = await env.DB.prepare("SELECT id, address FROM channels WHERE user_id=? AND platform='instagram' AND enabled=1 ORDER BY created_at").bind(userId).all();
  const out = [];
  for (const ch of (results ?? []) as any[]) {
    const token = await getToken(env, userId, "instagram", ch.id);
    if (token && ch.address) {
      const addr = String(ch.address);
      if (addr.startsWith("web:")) { const [, username, userid] = addr.split(":"); out.push({ token, igId: userid ?? "", channelId: ch.id, web: true, username }); }
      else if (addr.startsWith("igl:")) out.push({ token, igId: addr.slice(4), channelId: ch.id, igl: true });
      else out.push({ token, igId: addr, channelId: ch.id });
    }
  }
  return out;
}
function flowMatches(flow: any, text: string): boolean {
  const kw = String(flow.keyword ?? "").trim().toLowerCase();
  if (!kw) return true;
  const t = String(text ?? "").toLowerCase();
  if (flow.match_type === "exact") return t.trim() === kw;
  if (flow.match_type === "starts") return t.trim().startsWith(kw);
  return kw.split(/[,،]/).some((k) => k.trim() && t.includes(k.trim()));
}
async function executeFlow(env: Env, userId: string, flow: any, ctx: {
  igUserId: string; username?: string; commentId?: string; triggerText?: string;
  ig?: { token: string; igId: string; channelId: string; web?: boolean; igl?: boolean; username?: string };
  mediaId?: string;
}): Promise<void> {
  const ig = ctx.ig ?? (await igChannel(env, userId));
  if (!ig) return;
  await env.DB.prepare("UPDATE automation_flows SET hits=hits+1 WHERE id=?").bind(flow.id).run();
  // Follow gate: gated content only for followers.
  if (flow.follow_gate && ctx.igUserId && !ig.web && !ig.igl) {
    const follows = await meta.instagramFollowsUs(ig.token, ctx.igUserId);
    if (follows === false) {
      const recipient: Record<string,string> = ctx.commentId ? { comment_id: ctx.commentId } : { id: ctx.igUserId };
      await meta.instagramSendDM(ig.token, ig.igId, recipient,
        meta.dmText("برای دریافت این محتوا اول پیج را فالو کنید، بعد دوباره کلمه را بفرستید 🙏")).catch(() => {});
      return;
    }
  }
  const recipient: Record<string, string> = ctx.commentId && flow.action !== "comment_reply"
    ? { comment_id: ctx.commentId } : { id: ctx.igUserId };
  try {
    if (ig.igl) {
      const text = [flow.response_text, flow.response_url].filter(Boolean).join("\n");
      if (flow.action === "comment_reply" && ctx.commentId) {
        await iglogin.igLoginReplyComment(ig.token, ctx.commentId, flow.response_text);
      } else if (flow.action === "form") {
        await iglogin.igLoginSendDM(ig.token, ctx.igUserId, flow.response_text || "شماره موبایلتان را بفرستید تا کارشناس ما تماس بگیرد 📱");
        await env.DB.prepare(`INSERT INTO conversation_state (user_id, ig_user_id, state, flow_id, updated_at) VALUES (?,?, 'awaiting_phone', ?, ?)
          ON CONFLICT(user_id, ig_user_id) DO UPDATE SET state='awaiting_phone', flow_id=excluded.flow_id, updated_at=excluded.updated_at`)
          .bind(userId, ctx.igUserId, flow.id, Date.now()).run();
      } else if (text && ctx.igUserId) {
        await iglogin.igLoginSendDM(ig.token, ctx.igUserId, text);
        if (flow.action === "comment_and_dm" && ctx.commentId) {
          await iglogin.igLoginReplyComment(ig.token, ctx.commentId, "دایرکتتان را چک کنید 📩").catch(() => {});
        }
      }
    } else if (ig.web) {
      // Web session route: DM is plain text (buttons become a link line).
      const text = [flow.response_text, flow.response_url].filter(Boolean).join("\n");
      if (flow.action === "comment_reply" && ctx.commentId && ctx.mediaId) {
        await igweb.igWebReplyComment(ig.token, ctx.mediaId, ctx.commentId, flow.response_text);
      } else if (flow.action === "form") {
        await igweb.igWebSendDM(ig.token, ctx.igUserId, flow.response_text || "شماره موبایلتان را بفرستید تا کارشناس ما تماس بگیرد 📱");
        await env.DB.prepare(`INSERT INTO conversation_state (user_id, ig_user_id, state, flow_id, updated_at) VALUES (?,?, 'awaiting_phone', ?, ?)
          ON CONFLICT(user_id, ig_user_id) DO UPDATE SET state='awaiting_phone', flow_id=excluded.flow_id, updated_at=excluded.updated_at`)
          .bind(userId, ctx.igUserId, flow.id, Date.now()).run();
      } else if (text && ctx.igUserId) {
        await igweb.igWebSendDM(ig.token, ctx.igUserId, text);
        if (flow.action === "comment_and_dm" && ctx.commentId && ctx.mediaId) {
          await igweb.igWebReplyComment(ig.token, ctx.mediaId, ctx.commentId, "دایرکتتان را چک کنید 📩").catch(() => {});
        }
      }
    } else {
    if (flow.action === "comment_reply" && ctx.commentId) {
      await meta.instagramReplyComment(ig.token, ctx.commentId, flow.response_text);
    } else if (flow.action === "form") {
      await meta.instagramSendDM(ig.token, ig.igId, recipient, meta.dmText(flow.response_text || "شماره موبایلتان را بفرستید تا کارشناس ما تماس بگیرد 📱"));
      await env.DB.prepare(`INSERT INTO conversation_state (user_id, ig_user_id, state, flow_id, updated_at) VALUES (?,?, 'awaiting_phone', ?, ?)
        ON CONFLICT(user_id, ig_user_id) DO UPDATE SET state='awaiting_phone', flow_id=excluded.flow_id, updated_at=excluded.updated_at`)
        .bind(userId, ctx.igUserId, flow.id, Date.now()).run();
    } else if (flow.response_url && flow.button_title) {
      await meta.instagramSendDM(ig.token, ig.igId, recipient,
        meta.dmButtons(flow.response_text || flow.name, [{ title: flow.button_title, url: flow.response_url }]));
    } else if (flow.image_url) {
      if (flow.response_text) await meta.instagramSendDM(ig.token, ig.igId, recipient, meta.dmText(flow.response_text));
      await meta.instagramSendDM(ig.token, ig.igId, recipient, meta.dmImage(flow.image_url));
    } else if (flow.response_text) {
      await meta.instagramSendDM(ig.token, ig.igId, recipient, meta.dmText(flow.response_text));
    }
    if (flow.action === "comment_and_dm" && ctx.commentId) {
      await meta.instagramReplyComment(ig.token, ctx.commentId, "دایرکتتان را چک کنید 📩").catch(() => {});
    }
    }
  } catch { /* permission/window errors are surfaced in inbox test, never crash cron */ }
  if (flow.reminder_hours > 0 && ctx.igUserId) {
    await env.DB.prepare("INSERT INTO scheduled_messages (id, user_id, ig_user_id, text, send_at, created_at) VALUES (?,?,?,?,?,?)")
      .bind(uid(), userId, ctx.igUserId, "سلام 🌿 پیامی که فرستاده بودید را دیدید؟ اگر سؤالی دارید همین‌جا بپرسید.",
        Date.now() + flow.reminder_hours * 3600000, Date.now()).run();
  }
}
async function handleIgMessage(env: Env, userId: string, msg: {
  igUserId: string; username?: string; text: string; eventId: string; isStoryReply?: boolean;
  ig?: { token: string; igId: string; channelId: string };
}): Promise<void> {
  await ensureHubSchema(env);
  const seen: any = await env.DB.prepare("SELECT id FROM webhook_events WHERE id=?").bind(msg.eventId).first();
  if (seen) return;
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id, user_id, kind, created_at) VALUES (?,?, 'dm', ?)").bind(msg.eventId, userId, Date.now()).run();
  // Form capture: awaiting a phone number?
  const state: any = await env.DB.prepare("SELECT * FROM conversation_state WHERE user_id=? AND ig_user_id=?").bind(userId, msg.igUserId).first();
  const phone = msg.text.replace(/[\s-]/g, "").match(/(?:\+98|0)?9\d{9}/)?.[0];
  if (state?.state === "awaiting_phone" && phone) {
    await env.DB.prepare("INSERT INTO leads (id, user_id, platform, ig_user_id, username, kind, data, created_at) VALUES (?,?,?,?, 'form', ?, ?)")
      .bind(uid(), userId, "instagram", msg.igUserId, msg.username ?? "", phone, Date.now()).run();
    await env.DB.prepare("DELETE FROM conversation_state WHERE user_id=? AND ig_user_id=?").bind(userId, msg.igUserId).run();
    const ig = msg.ig ?? (await igChannel(env, userId));
    if (ig) await meta.instagramSendDM(ig.token, ig.igId, { id: msg.igUserId },
      meta.dmText("ثبت شد ✅ به‌زودی با شما تماس می‌گیریم.")).catch(() => {});
    return;
  }
  const { results: flows } = await env.DB.prepare(
    "SELECT * FROM automation_flows WHERE user_id=? AND enabled=1 ORDER BY created_at").bind(userId).all();
  const list = (flows ?? []) as any[];
  const trigger = msg.isStoryReply ? "story_reply" : "dm_keyword";
  let flow = list.find((f) => f.trigger_type === trigger && flowMatches(f, msg.text));
  if (!flow && trigger === "dm_keyword") {
    // Welcome flow on first-ever DM from this user.
    const prior: any = await env.DB.prepare("SELECT COUNT(*) c FROM webhook_events WHERE user_id=? AND kind='dm'").bind(userId).first();
    const welcome = list.find((f) => f.trigger_type === "welcome");
    if (welcome && Number(prior?.c ?? 0) <= 1) flow = welcome;
    else if (welcome) {
      const stateRow: any = await env.DB.prepare("SELECT state FROM conversation_state WHERE user_id=? AND ig_user_id=?").bind(userId, msg.igUserId).first();
      if (!stateRow) {
        flow = welcome;
        await env.DB.prepare("INSERT OR IGNORE INTO conversation_state (user_id, ig_user_id, state, updated_at) VALUES (?,?, 'welcomed', ?)")
          .bind(userId, msg.igUserId, Date.now()).run();
      }
    }
  }
  if (flow) await executeFlow(env, userId, flow, { igUserId: msg.igUserId, username: msg.username, triggerText: msg.text, ig: msg.ig });
}
async function handleIgComment(env: Env, userId: string, c: {
  commentId: string; igUserId: string; username?: string; text: string;
  ig?: { token: string; igId: string; channelId: string; web?: boolean; igl?: boolean; username?: string };
  mediaId?: string;
}): Promise<void> {
  await ensureHubSchema(env);
  const seen: any = await env.DB.prepare("SELECT id FROM webhook_events WHERE id=?").bind("comment:" + c.commentId).first();
  if (seen) return;
  await env.DB.prepare("INSERT OR IGNORE INTO webhook_events (id, user_id, kind, created_at) VALUES (?,?, 'comment', ?)")
    .bind("comment:" + c.commentId, userId, Date.now()).run();
  const { results: flows } = await env.DB.prepare(
    "SELECT * FROM automation_flows WHERE user_id=? AND enabled=1 AND trigger_type='comment_keyword' ORDER BY created_at").bind(userId).all();
  const flow = ((flows ?? []) as any[]).find((f) => flowMatches(f, c.text));
  if (flow) await executeFlow(env, userId, flow, { igUserId: c.igUserId, username: c.username, commentId: c.commentId, triggerText: c.text, ig: c.ig, mediaId: c.mediaId });
}
/** Cron: due reminder DMs + optional comment polling (webhook alternative). */
async function runIgAutomationCron(env: Env, userId: string): Promise<void> {
  const ig = await igChannel(env, userId);
  if (!ig) return;
  const allIg = await igChannels(env, userId);
  const { results: due } = await env.DB.prepare(
    "SELECT * FROM scheduled_messages WHERE user_id=? AND sent_at IS NULL AND send_at<=? LIMIT 10").bind(userId, Date.now()).all();
  for (const m of (due ?? []) as any[]) {
    try { await meta.instagramSendDM(ig.token, ig.igId, { id: m.ig_user_id }, meta.dmText(m.text)); } catch { /* 24h window may be closed */ }
    await env.DB.prepare("UPDATE scheduled_messages SET sent_at=? WHERE id=?").bind(Date.now(), m.id).run();
  }
  const settings = await getSettings(env, userId);
  if (settings.ig_poll === "1") {
    for (const acct of allIg) {
      try {
        const media = acct.web
          ? await igweb.igWebRecentMedia(acct.token, acct.igId)
          : acct.igl ? await iglogin.igLoginRecentMedia(acct.token, acct.igId)
          : await meta.instagramRecentMedia(acct.token, acct.igId, 5);
        for (const post of media.slice(0, 5)) {
          const comments = acct.web
            ? await igweb.igWebComments(acct.token, post.id)
            : acct.igl ? await iglogin.igLoginComments(acct.token, post.id)
            : await meta.instagramComments(acct.token, post.id);
          for (const c of comments.slice(0, 20)) {
            await handleIgComment(env, userId, {
              commentId: c.id, igUserId: c.from?.id ?? "", username: c.username, text: c.text ?? "", ig: acct, mediaId: post.id,
            });
          }
        }
      } catch { /* polling is best-effort */ }
    }
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    // --- Static frontend (Workers Static Assets: public/index.html) ---
    // NOTE: run_worker_first = false, so the platform serves a matching
    // asset directly and this handler only runs as a fallback (asset
    // missing, e.g. right after a deploy). The platform serves
    // index.html with `Cache-Control: public, max-age=0,
    // must-revalidate`, so a reload always revalidates — but a page
    // ALREADY OPEN in the browser keeps running its old JS; the user
    // must reload/close-reopen the tab to get a new build. The vendor
    // URLs in index.html carry ?v= tags for the same reason.
    if (path === "/" || path === "/index.html") {
      if (env.ASSETS) {
        const asset = await env.ASSETS.fetch(new Request(`${url.origin}/index.html`, req)).catch(() => null);
        if (asset && asset.status === 200) return asset;
      }
      return new Response("پنل هنوز فرانت‌اش بارگذاری نشده.", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // --- Auth: single-owner v1. First login creates the owner account from ADMIN_EMAIL + password (set once via /api/setup). ---
    if (path === "/api/setup" && req.method === "POST") {
      const { email, password } = await req.json() as any;
      if (email !== (env.ADMIN_EMAIL ?? "javad.rashidi.1995@gmail.com")) return json({ ok: false, error: "ایمیل مجاز نیست" }, 403);
      if (typeof password !== "string" || password.length < 6) return json({ ok: false, error: "رمز عبور باید حداقل ۶ حرف باشد" }, 400);
      const existing: any = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ ok: false, error: "حساب قبلاً ساخته شده است" }, 409);
      const salt = newSalt();
      const id = uid();
      await env.DB.prepare("INSERT INTO users (id, email, password_hash, password_salt, plan, role, owner_id, created_at) VALUES (?,?,?,?,?,?,NULL,?)")
        .bind(id, email, await hashPassword(password, salt), salt, "owner", "owner", Date.now()).run();
      await env.DB.prepare("INSERT OR IGNORE INTO smart_state (user_id) VALUES (?)").bind(id).run();
      return json({ ok: true });
    }
    if (path === "/api/login" && req.method === "POST") {
      const { email, password } = await req.json() as any;
      const user: any = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
      if (!user || (await hashPassword(password, user.password_salt)) !== user.password_hash) return json({ ok: false, error: "ایمیل یا رمز اشتباه است" }, 401);
      const exp = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
      const cookie = await signSession(env.SESSION_SECRET, user.id, exp);
      const role = user.role ?? "owner";
      return new Response(JSON.stringify({ ok: true, role, email: user.email }), { headers: { "content-type": "application/json", "set-cookie": `session=${cookie}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 3600}` } });
    }

    // Public media hosting for Meta (unguessable KV keys).
    if (path.startsWith("/media/") && req.method === "GET") {
      if (!env.MEDIA) return new Response("not found", { status: 404 });
      const key = decodeURIComponent(path.slice("/media/".length));
      const obj = await env.MEDIA.getWithMetadata(key, "arrayBuffer");
      if (!obj.value) return new Response("not found", { status: 404 });
      const mime = (obj.metadata as any)?.mime ?? "application/octet-stream";
      return new Response(obj.value, { headers: { "content-type": mime, "cache-control": "public, max-age=86400" } });
    }
    // Meta webhook: verification + DM/comment events.
    if (path === "/webhook/meta" && req.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge") ?? "";
      if (mode === "subscribe" && token) {
        await ensureHubSchema(env);
        const { results } = await env.DB.prepare("SELECT user_id FROM secure_settings WHERE key='meta_verify_token'").all();
        for (const r of (results ?? []) as any[]) {
          if ((await getSecureSetting(env, r.user_id, "meta_verify_token")) === token) {
            return new Response(challenge, { headers: { "content-type": "text/plain" } });
          }
        }
      }
      return new Response("forbidden", { status: 403 });
    }
    if (path === "/webhook/meta" && req.method === "POST") {
      await ensureHubSchema(env);
      let payload: any = null;
      try { payload = await req.json(); } catch { return json({ ok: true }); }
      for (const entry of payload?.entry ?? []) {
        const igId = String(entry.id ?? "");
        const ch: any = await env.DB.prepare("SELECT id, user_id FROM channels WHERE platform='instagram' AND address=?").bind(igId).first();
        if (!ch) continue;
        const igCtx = await igChannel(env, ch.user_id, ch.id);
        for (const ev of entry.messaging ?? []) {
          if (ev.message?.text && !ev.message?.is_echo) {
            await handleIgMessage(env, ch.user_id, {
              igUserId: String(ev.sender?.id ?? ""), text: ev.message.text,
              eventId: "dm:" + (ev.message.mid ?? `${ev.sender?.id}:${ev.timestamp}`),
              isStoryReply: !!ev.message.reply_to?.story, ig: igCtx ?? undefined,
            });
          }
        }
        for (const change of entry.changes ?? []) {
          if (change.field === "comments" && change.value?.id) {
            await handleIgComment(env, ch.user_id, {
              commentId: String(change.value.id),
              igUserId: String(change.value.from?.id ?? ""),
              username: change.value.from?.username,
              text: change.value.text ?? "", ig: igCtx ?? undefined,
            });
          }
        }
      }
      return json({ ok: true });
    }
    // Instagram Login OAuth callback (NovinHub-style browser permission flow).
    if (path === "/oauth/instagram/callback" && req.method === "GET") {
      await ensureHubSchema(env);
      const code = url.searchParams.get("code") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const [userIdB64, expStr, sig] = state.split(".");
      const userId = atob(userIdB64 ?? "");
      const expected = await hmacHex(env.SESSION_SECRET, `${userId}.${expStr}`);
      if (!code || !userId || Number(expStr) < Date.now() || sig !== expected) {
        return new Response("اتصال اینستاگرام نامعتبر یا منقضی شده — از پنل دوباره تلاش کنید.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      const settings = await getSettings(env, userId);
      const appId = settings.ig_app_id ?? "";
      const appSecret = await getSecureSetting(env, userId, "ig_app_secret");
      if (!appId || !appSecret) return new Response("شناسه اپ اینستاگرام در پنل تنظیم نشده است.", { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
      try {
        const redirectUri = `${url.origin}/oauth/instagram/callback`;
        const { token, userId: igUserId, username } = await iglogin.igExchangeCode(appId, appSecret, redirectUri, code.replace(/#_$/, ""));
        const address = `igl:${igUserId}`;
        const key = await importTokenKey(env.TOKEN_KEY);
        const existing: any = await env.DB.prepare("SELECT id FROM channels WHERE user_id=? AND platform='instagram' AND address=?").bind(userId, address).first();
        if (existing) {
          await env.DB.prepare("UPDATE channels SET name=?, token_enc=?, token_hint=?, enabled=1 WHERE id=?")
            .bind("@" + username, await encryptToken(key, token), token.slice(-4), existing.id).run();
        } else {
          await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, channel_link, created_at)
            VALUES (?,?,?,?,?,?,?,?,?)`)
            .bind(uid(), userId, "instagram", "@" + username, address,
              await encryptToken(key, token), token.slice(-4), `https://instagram.com/${username}`, Date.now()).run();
        }
        return Response.redirect(`${url.origin}/?ig_connected=${encodeURIComponent(username)}`, 302);
      } catch (e: any) {
        return new Response("اتصال اینستاگرام ناموفق بود: " + e.message, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
      }
    }
    if (path === "/api/health" && req.method === "GET") {
      return json({ ok: true, app: "ilqar-hub", version: "3.0.0" });
    }
    if (path === "/api/logout" && req.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json", "set-cookie": "session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0" } });
    }
    const auth = await currentUser(env, req);
    if (!auth) return json({ ok: false, error: "وارد شوید" }, 401);
    // Workspace scoping: an admin works inside their owner's workspace.
    const userId = workspaceOwnerId(auth);
    const ownerOnly = !isOwner(auth);
    if (req.method === "GET" && path === "/api/me") {
      await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value")
        .bind(userId, "public_base_url", url.origin).run();
    }
    await ensureHubSchema(env);

    // --- Who am I (role for the frontend) ---
    if (path === "/api/me" && req.method === "GET") {
      return json({ ok: true, email: auth.email, role: auth.role, isAdmin: auth.role === "admin" });
    }

    // --- Admin management (owner only) ---
    // The owner creates an admin with their own email/password; the admin
    // logs in with the same /api/login and works in the owner's workspace.
    if (path === "/api/admins" && req.method === "GET") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { results } = await env.DB.prepare("SELECT id, email, created_at FROM users WHERE owner_id = ? AND role = 'admin' ORDER BY created_at").bind(auth.id).all();
      return json({ ok: true, admins: results ?? [] });
    }
    if (path === "/api/admins" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { email, password } = await req.json() as any;
      if (typeof email !== "string" || !email.includes("@")) return json({ ok: false, error: "ایمیل معتبر نیست" }, 400);
      if (typeof password !== "string" || password.length < 6) return json({ ok: false, error: "رمز عبور باید حداقل ۶ حرف باشد" }, 400);
      const existing: any = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
      if (existing) return json({ ok: false, error: "این ایمیل قبلاً ثبت شده است" }, 409);
      const salt = newSalt();
      const id = uid();
      await env.DB.prepare("INSERT INTO users (id, email, password_hash, password_salt, plan, role, owner_id, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, email, await hashPassword(password, salt), salt, "admin", "admin", auth.id, Date.now()).run();
      return json({ ok: true });
    }
    if (path === "/api/admins" && req.method === "DELETE") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه ادمین لازم است" }, 400);
      await env.DB.prepare("DELETE FROM users WHERE id = ? AND owner_id = ? AND role = 'admin'").bind(id, auth.id).run();
      return json({ ok: true });
    }

    // --- Channels (admins: read-only, token hint hidden; writes are owner-only) ---
    if (path === "/api/channels" && req.method === "GET") return json({ ok: true, channels: await getChannels(env, userId, ownerOnly) });
    if (path === "/api/channels" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک می‌تواند کانال‌ها را تغییر دهد" }, 403);
      const { id: bodyId, platform, name, address, token, link_finder_url, channel_link, enabled } = await req.json() as any;
      if (bodyId && typeof enabled === "boolean" && !platform) {
        await env.DB.prepare("UPDATE channels SET enabled=? WHERE id=? AND user_id=?").bind(enabled ? 1 : 0, bodyId, userId).run();
        return json({ ok: true });
      }
      if (!PLATFORMS.includes(platform)) return json({ ok: false, error: "پلتفرم نامعتبر" }, 400);
      const key = await importTokenKey(env.TOKEN_KEY);
      const existing: any = bodyId
        ? await env.DB.prepare("SELECT id FROM channels WHERE id=? AND user_id=?").bind(bodyId, userId).first()
        : await env.DB.prepare("SELECT id FROM channels WHERE user_id=? AND platform=? AND address=?").bind(userId, platform, address).first();
      if (existing) {
        await env.DB.prepare(`UPDATE channels SET name=?, address=?,
          token_enc=COALESCE(?, token_enc), token_hint=COALESCE(?, token_hint),
          link_finder_url=?, channel_link=? WHERE id=? AND user_id=?`)
          .bind(name, address, token ? await encryptToken(key, token) : null, token ? token.slice(-4) : null,
            link_finder_url ?? null, channel_link ?? null, existing.id, userId).run();
      } else {
        await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, link_finder_url, channel_link, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .bind(uid(), userId, platform, name, address, token ? await encryptToken(key, token) : null,
            token ? token.slice(-4) : null, link_finder_url ?? null, channel_link ?? null, Date.now()).run();
      }
      return json({ ok: true });
    }
    if (path === "/api/channels" && req.method === "DELETE") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      await env.DB.prepare("DELETE FROM channels WHERE id=? AND user_id=?").bind(url.searchParams.get("id"), userId).run();
      return json({ ok: true });
    }
    if (path === "/api/test-connection" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { platform, token: bodyToken, channel_id: testChannelId } = await req.json() as any;
      // A token in the request body is tested as-is (never saved); otherwise
      // fall back to the stored token. This lets "تست اتصال" work right after
      // typing a token, without a separate save first.
      const token = (typeof bodyToken === "string" && bodyToken.trim())
        ? bodyToken.trim()
        : await getToken(env, userId, platform, testChannelId);
      if (!token) return json({ ok: false, error: "اول توکن را وارد و «ذخیره» را بزنید، بعد «تست اتصال»" }, 400);
      const chRow: any = testChannelId ? await env.DB.prepare("SELECT address FROM channels WHERE user_id=? AND id=?").bind(userId, testChannelId).first() : await env.DB.prepare("SELECT address FROM channels WHERE user_id=? AND platform=? ORDER BY created_at LIMIT 1").bind(userId, platform).first();
      return json(await testConnection(platform, token, env.EITAAYAR_API_URL, chRow?.address));
    }

    // --- Rubika channel-GUID auto-discovery (original panel parity:
    // action fetchRubikaChannelId). Owner-only. Two modes:
    //  * { chatId } — the user picked one candidate from the list; save it.
    //  * { token? } — discover from getUpdates; a body token is used as-is
    //    (the frontend saves the form first when possible, like
    //    test-connection), otherwise the stored token is used. Exactly one
    //    candidate is saved automatically; several are returned for the
    //    user to pick. The GUID is stored as the Rubika channel `address`.
    if (path === "/api/rubika-discover" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const body = await req.json() as any;
      if (typeof body?.chatId === "string" && body.chatId.trim()) {
        const chatId = body.chatId.trim();
        if (!isRubikaGuid(chatId)) return json({ ok: false, error: "شناسهٔ کانال روبیکا معتبر نیست — باید با c شروع شود." }, 400);
        await saveRubikaAddress(env.DB, userId, chatId);
        return json({ ok: true, message: "شناسهٔ کانال ذخیره شد.", chatId, candidates: [{ chatId, title: "" }] });
      }
      const token = (typeof body?.token === "string" && body.token.trim())
        ? body.token.trim()
        : await getToken(env, userId, "rubika");
      if (!token) {
        return json({
          ok: false,
          message: "توکن ربات وارد نشده است — توکن ربات روبیکا را در کادر «توکن ربات» همین بخش بنویسید و بعد این دکمه را بزنید (دکمه، فرم را اول ذخیره می‌کند).",
          chatId: "", candidates: [],
        });
      }
      const found = await discoverRubikaChannels(token);
      if (!found.ok) return json({ ok: false, message: found.message, chatId: "", candidates: [] });
      if (found.candidates.length === 1) {
        const only = found.candidates[0];
        await saveRubikaAddress(env.DB, userId, only.chatId);
        return json({
          ok: true,
          message: `شناسهٔ کانال پیدا و ذخیره شد${only.title ? ` — کانال «${only.title}»` : ""}. حالا «تست اتصال» را بزنید.`,
          chatId: only.chatId, candidates: found.candidates,
        });
      }
      return json({
        ok: true,
        message: "ربات در چند کانال رویداد دارد؛ کانال درست را از فهرست زیر انتخاب کنید تا شناسه‌اش ذخیره شود.",
        chatId: "", candidates: found.candidates,
      });
    }

    // --- Upload: REMOVED in the no-R2 version. Files are sent together with
    // the publish request (multipart /api/publish) and streamed straight
    // through the Worker — nothing is stored anywhere. ---
    if (path === "/api/upload" && req.method === "POST") {
      return json({ ok: false, error: "بارگذاری جداگانه حذف شده است — فایل را همراه با انتشار بفرستید (multipart /api/publish)؛ فایل ذخیره نمی‌شود و مستقیم فوروارد می‌شود." }, 410);
    }

    // --- Publish from the panel ---
    // Accepts multipart/form-data (text + kind + file / file_0..9 for albums)
    // — files are read into memory, delivered to all channels immediately,
    // and never stored — or JSON {text, kind} for text-only posts.
    // Optional: scheduled_at (epoch ms or ISO) — text posts only, delivered
    // by the Cron when due (files can never be scheduled: nothing is stored).
    // Optional: platform_texts (JSON {telegram, bale, rubika, eitaa}) — a
    // separate caption per channel; empty entries fall back to the main text.
    if (path === "/api/publish" && req.method === "POST") {
      const contentType = req.headers.get("content-type") ?? "";
      let text = "";
      let kind = "text";
      let fileName: string | null = null;
      const files: { kind: string; bytes: Uint8Array; name: string; mime: string }[] = [];
      let variant: { kind: string; bytes: Uint8Array; name: string; mime: string } | undefined;
      const variants: { kind: string; bytes: Uint8Array; name: string; mime: string }[] = [];
      let only: Platform[] | undefined;
      let scheduledAt: number | null = null;
      let platformTexts: Record<string, string> = {};
      let tags = ""; let campaign = ""; let repeatRule = ""; let autoDeleteAt: number | null = null; let igFormat = ""; let mediaKey = "";
      if (contentType.includes("multipart/form-data")) {
        let form: FormData;
        try { form = await req.formData(); }
        catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — حجم فایل زیاد است یا اتصال قطع شد؛ دوباره تلاش کنید." }, 400); }
        text = String(form.get("text") ?? "");
        const onlyRaw = String(form.get("only") ?? "");
        if (onlyRaw) only = onlyRaw.split(",").map((s) => s.trim()).filter((s) => (PLATFORMS as string[]).includes(s)) as Platform[];
        const schedRaw = String(form.get("scheduled_at") ?? "");
        if (schedRaw) {
          const n = Number(schedRaw);
          scheduledAt = Number.isFinite(n) && n > 0 ? n : Date.parse(schedRaw);
          if (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now()) return json({ ok: false, error: "زمان زمان‌بندی باید در آینده باشد" }, 400);
        }
        try { platformTexts = JSON.parse(String(form.get("platform_texts") ?? "{}")); } catch { platformTexts = {}; }
        tags = String(form.get("tags") ?? "").slice(0, 200);
        campaign = String(form.get("campaign") ?? "").slice(0, 80);
        repeatRule = ["daily", "weekly", "monthly"].includes(String(form.get("repeat_rule") ?? "")) ? String(form.get("repeat_rule")) : "";
        igFormat = ["story", "reel"].includes(String(form.get("ig_format") ?? "")) ? String(form.get("ig_format")) : "";
        mediaKey = String(form.get("media_key") ?? "");
        const adRaw = String(form.get("auto_delete_at") ?? "");
        if (adRaw) { const n = Number(adRaw); autoDeleteAt = Number.isFinite(n) && n > Date.now() ? n : null; }
        // Files: single "file" (back-compat) or "file_0".."file_9" (albums, max 10).
        const readFile = async (f: File | null): Promise<{ kind: string; bytes: Uint8Array; name: string; mime: string } | null> => {
          if (!f || f.size === 0) return null;
          if (f.size > MAX_UPLOAD_MB * 1024 * 1024) throw new Error(`حجم فایل «${f.name}» از ${MAX_UPLOAD_MB} مگابایت بیشتر است`);
          const k = f.type.startsWith("image/") ? "photo" : f.type.startsWith("audio/") ? "audio" : f.type.startsWith("video/") ? "video" : "document";
          try { return { kind: k, bytes: new Uint8Array(await f.arrayBuffer()), name: f.name, mime: f.type || "application/octet-stream" }; }
          catch { throw new Error("خواندن فایل ناموفق بود — اتصال قطع شد؛ دوباره تلاش کنید."); }
        };
        try {
          const single = await readFile(form.get("file") as File | null);
          if (single) files.push(single);
          for (let i = 0; i < 10; i++) {
            const fi = await readFile(form.get(`file_${i}`) as File | null);
            if (fi) files.push(fi);
          }
          const fv = form.get("file_ir") as File | null;
          if (fv && fv.size > 0 && files.length === 1) {
            const v = await readFile(fv);
            if (v) variant = { ...v, name: files[0].name };
          }
          for (let i = 0; i < 10; i++) {
            const fvi = form.get(`file_ir_${i}`) as File | null;
            if (fvi && fvi.size > 0) {
              const v = await readFile(fvi);
              if (v) variants.push({ ...v, name: files[i]?.name ?? v.name });
            }
          }
        } catch (e: any) {
          return json({ ok: false, error: e.message ?? "خواندن فایل ناموفق بود" }, 400);
        }
        if (files.length > 0) {
          kind = files.length > 1 ? "album" : files[0].kind;
          fileName = files[0].name;
        } else {
          kind = String(form.get("kind") ?? "text") || "text";
        }
      } else {
        const body = await req.json() as any;
        if (body.file_key) return json({ ok: false, error: "فایل ذخیره‌شده پشتیبانی نمی‌شود — فایل را همراه با انتشار بفرستید (multipart)." }, 400);
        text = body.text ?? "";
        kind = body.kind ?? "text";
        fileName = body.file_name ?? null;
        if (body.scheduled_at) {
          const n = Number(body.scheduled_at);
          scheduledAt = Number.isFinite(n) && n > 0 ? n : Date.parse(String(body.scheduled_at));
          if (!Number.isFinite(scheduledAt) || scheduledAt <= Date.now()) return json({ ok: false, error: "زمان زمان‌بندی باید در آینده باشد" }, 400);
        }
        if (body.platform_texts && typeof body.platform_texts === "object") platformTexts = body.platform_texts;
        tags = String(body.tags ?? "").slice(0, 200);
        campaign = String(body.campaign ?? "").slice(0, 80);
        repeatRule = ["daily", "weekly", "monthly"].includes(String(body.repeat_rule ?? "")) ? String(body.repeat_rule) : "";
        if (body.auto_delete_at) { const n = Number(body.auto_delete_at); autoDeleteAt = Number.isFinite(n) && n > Date.now() ? n : null; }
        igFormat = ["story", "reel"].includes(String(body.ig_format ?? "")) ? String(body.ig_format) : "";
        mediaKey = String(body.media_key ?? "");
      }
      if (mediaKey && files.length === 0 && env.MEDIA) {
        const lib: any = await env.DB.prepare("SELECT * FROM media_library WHERE kv_key=? AND user_id=?").bind(mediaKey, userId).first();
        const bytes = await env.MEDIA.get(mediaKey, "arrayBuffer");
        if (lib && bytes) {
          files.push({ kind: lib.kind, bytes: new Uint8Array(bytes), name: lib.name, mime: lib.mime });
          kind = lib.kind; fileName = lib.name;
        }
      }
      // Scheduled file posts: store in KV (<=25 MB each) and deliver at due time.
      let mediaKeys: string[] = [];
      if (scheduledAt && files.length > 0) {
        if (!env.MEDIA) return json({ ok: false, error: "فضای ذخیره رسانه فعال نیست" }, 400);
        for (const f of files) {
          if (f.bytes.length > 25 * 1024 * 1024) return json({ ok: false, error: `برای زمان‌بندی، فایل «${f.name}» باید حداکثر ۲۵ مگابایت باشد` }, 400);
          const key = await storeMedia(env, f.bytes, f.mime, f.name, 60);
          if (!key) return json({ ok: false, error: "ذخیره فایل ناموفق بود" }, 500);
          mediaKeys.push(JSON.stringify({ key, kind: f.kind, name: f.name, mime: f.mime }));
        }
      }
      const postId = uid();
      // Record sizes (original + variant) so a future failure can be
      // diagnosed from D1 alone — 2026-12-08 had to guess the variant's
      // format/size because nothing was recorded.
      await env.DB.prepare("INSERT INTO posts (id, user_id, source, text, kind, file_name, file_size, platform_texts, status, scheduled_at, tags, campaign, repeat_rule, auto_delete_at, ig_format, media_keys, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(postId, userId, "panel", text, kind, fileName, files[0] ? files[0].bytes.length : null, JSON.stringify(platformTexts), scheduledAt ? "scheduled" : "published", scheduledAt, tags, campaign, repeatRule, autoDeleteAt, igFormat, JSON.stringify(mediaKeys), Date.now()).run();
      if (scheduledAt) return json({ ok: true, post_id: postId, scheduled: true, scheduled_at: scheduledAt, deliveries: [] });
      await deliver(env, userId, { id: postId, text, kind, file_name: fileName, platform_texts: platformTexts, ig_format: igFormat }, files, only, variant, { variants: variants.length ? variants : undefined });
      const { results: dels } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
      return json({ ok: true, post_id: postId, deliveries: dels ?? [] });
    }

    // --- Publish phase 2: converted copy to Eitaa only ---
    // The frontend sends the original (or Telegram variant) to Telegram,
    // Bale and Rubika first (/api/publish with only=telegram,bale,rubika),
    // then this endpoint with the browser-converted smaller file for Eitaa.
    // Splitting the two uploads is what fixed the silent publish failure:
    // one request carrying original + variant (e.g. 30MB + 6MB) could die
    // before the post was even saved. This endpoint never creates a new
    // post and never touches Telegram/Bale/Rubika — safe to retry on its own.
    if (path === "/api/publish-variant" && req.method === "POST") {
      let form: FormData;
      try { form = await req.formData(); }
      catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — اتصال قطع شد؛ دوباره تلاش کنید." }, 400); }
      const postId = String(form.get("post_id") ?? "");
      const fv = form.get("file_ir") as File | null;
      if (!postId || !fv || fv.size === 0) return json({ ok: false, error: "پست یا فایل کم‌حجم پیدا نشد — از اول منتشر کنید." }, 400);
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(postId, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      let variant: { kind: string; bytes: Uint8Array; name: string; mime: string };
      try { variant = { kind: post.kind, bytes: new Uint8Array(await fv.arrayBuffer()), name: post.file_name ?? fv.name, mime: fv.type || "application/octet-stream" }; }
      catch { return json({ ok: false, error: "خواندن نسخه کم‌حجم ناموفق بود — دوباره تلاش کنید." }, 400); }
      await deliver(env, userId, post, [], ["eitaa"], variant);
      const { results } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
      return json({ ok: true, post_id: postId, deliveries: results ?? [] });
    }

    // --- Retry a failed delivery (text posts only) ---
    // Files are never stored in the no-R2 panel, so a failed file post
    // cannot be re-sent from history — it must be published again from the
    // composer. A text post re-sends ONLY the failed platform(s) (or the
    // platform named in the body), never the ones that already succeeded.
    if (path === "/api/retry" && req.method === "POST") {
      const { post_id, platform } = await req.json() as any;
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(post_id, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      if (post.kind !== "text") return json({ ok: false, error: "فایل این پست ذخیره نشده — برای ارسال دوباره، از اول منتشر کنید." }, 400);
      const { results: drows } = await env.DB.prepare("SELECT platform FROM deliveries WHERE post_id = ? AND status = 'failed'").bind(post_id).all();
      let targets = (drows ?? []).map((d: any) => d.platform as Platform);
      if (typeof platform === "string" && PLATFORMS.includes(platform as Platform)) targets = [platform as Platform];
      if (!targets.length) return json({ ok: false, error: "این پست تحویل ناموفقی ندارد" }, 400);
      await deliver(env, userId, post, [], targets);
      const { results: after } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(post_id).all();
      return json({ ok: true, deliveries: after ?? [] });
    }

    // --- Complete a post with missing media ("افزودن فایل و ارسال کامل") ---
    // A smart-forwarded post whose file was >20 MB (or failed to download)
    // is recorded with missing_files. The owner uploads the original once
    // (up to 50 MB) here and the complete post is sent to Bale/Rubika
    // (original, up to 50 MB) and Eitaa (converted variant when one was
    // uploaded) with compression + metadata — Telegram already has the
    // original, so it is never re-sent. Text-only retry stays in /api/retry.
    if (path === "/api/attach-missing-file" && req.method === "POST") {
      let form: FormData;
      try { form = await req.formData(); }
      catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — اتصال قطع شد؛ دوباره تلاش کنید." }, 400); }
      const postId = String(form.get("post_id") ?? "");
      const f = form.get("file") as File | null;
      if (!postId || !f || f.size === 0) return json({ ok: false, error: "پست یا فایل پیدا نشد" }, 400);
      if (f.size > MAX_UPLOAD_MB * 1024 * 1024) return json({ ok: false, error: `حجم فایل از ${MAX_UPLOAD_MB} مگابایت بیشتر است` }, 400);
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(postId, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      const kind = f.type.startsWith("image/") ? "photo" : f.type.startsWith("audio/") ? "audio" : f.type.startsWith("video/") ? "video" : "document";
      let bytes: Uint8Array;
      try { bytes = new Uint8Array(await f.arrayBuffer()); }
      catch { return json({ ok: false, error: "خواندن فایل ناموفق بود — دوباره تلاش کنید." }, 400); }
      const fv = form.get("file_ir") as File | null;
      let variant: { kind: string; bytes: Uint8Array; name: string; mime: string } | undefined;
      if (fv && fv.size > 0) {
        try { variant = { kind, bytes: new Uint8Array(await fv.arrayBuffer()), name: f.name, mime: fv.type || "application/octet-stream" }; } catch { /* variant optional */ }
      }
      await env.DB.prepare("UPDATE posts SET missing_files='[]', kind=? WHERE id=?").bind(kind, postId).run();
      await deliver(env, userId, { ...post, kind, file_name: f.name, platform_texts: post.platform_texts ? JSON.parse(post.platform_texts) : undefined },
        [{ kind, bytes, name: f.name, mime: f.type || "application/octet-stream" }], ["bale", "rubika", "eitaa"], variant);
      const { results } = await env.DB.prepare("SELECT platform, status, error FROM deliveries WHERE post_id = ?").bind(postId).all();
      return json({ ok: true, post_id: postId, deliveries: results ?? [] });
    }

    // --- Drafts (old panel feature): save text as a draft, publish later. ---
    if (path === "/api/drafts" && req.method === "POST") {
      const { text, tags: dTags, campaign: dCampaign } = await req.json() as any;
      if (!text || !String(text).trim()) return json({ ok: false, error: "متن پیش‌نویس خالی است" }, 400);
      const id = uid();
      await env.DB.prepare("INSERT INTO posts (id, user_id, source, text, kind, status, tags, campaign, created_at) VALUES (?,?,?,?, 'text', 'draft', ?, ?, ?)")
        .bind(id, userId, "panel", String(text), String(dTags ?? "").slice(0, 200), String(dCampaign ?? "").slice(0, 80), Date.now()).run();
      return json({ ok: true, id });
    }
    if (path === "/api/drafts" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT id, text, created_at FROM posts WHERE user_id = ? AND status = 'draft' ORDER BY created_at DESC LIMIT 20").bind(userId).all();
      return json({ ok: true, drafts: results ?? [] });
    }
    if (path === "/api/drafts" && req.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه لازم است" }, 400);
      await env.DB.prepare("DELETE FROM posts WHERE id = ? AND user_id = ? AND status = 'draft'").bind(id, userId).run();
      return json({ ok: true });
    }

    // --- Templates (old panel feature): save a text as a reusable template. ---
    if (path === "/api/templates" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT id, name, text, created_at FROM templates WHERE user_id = ? ORDER BY created_at DESC").bind(userId).all();
      return json({ ok: true, templates: results ?? [] });
    }
    if (path === "/api/templates" && req.method === "POST") {
      const { name, text } = await req.json() as any;
      if (!text || !String(text).trim()) return json({ ok: false, error: "متن قالب خالی است" }, 400);
      const id = uid();
      await env.DB.prepare("INSERT INTO templates (id, user_id, name, text, created_at) VALUES (?,?,?,?,?)")
        .bind(id, userId, String(name || "قالب").slice(0, 60), String(text), Date.now()).run();
      return json({ ok: true, id });
    }
    if (path === "/api/templates" && req.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه لازم است" }, 400);
      await env.DB.prepare("DELETE FROM templates WHERE id = ? AND user_id = ?").bind(id, userId).run();
      return json({ ok: true });
    }

    // --- Per-platform preview (old panel feature): what each channel will
    // receive — text after header/signature, buttons, link-finder, footer. ---
    if (path === "/api/preview" && req.method === "POST") {
      const { text } = await req.json() as any;
      const channels = await getChannels(env, userId);
      const settings = await getSettings(env, userId);
      const out: Record<string, { text: string; buttons: WatchButton[] }> = {};
      for (const platform of PLATFORMS) {
        const footer = footerFor(channels, platform);
        out[platform] = buildPlatformText({
          platform, text: applyHeaderSignature(settings, platform, String(text ?? "")), footerLink: footer.link, footerHandle: footer.handle,
          linkFinderUrl: linkFinderFor(channels, settings, platform),
        });
      }
      return json({ ok: true, preview: out });
    }

    // --- Stats (old panel feature): sent/failed counts per platform. ---
    if (path === "/api/stats" && req.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT d.platform, d.status, COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? GROUP BY d.platform, d.status")
        .bind(userId).all();
      const stats: Record<string, { sent: number; failed: number }> = {};
      for (const p of PLATFORMS) stats[p] = { sent: 0, failed: 0 };
      for (const r of (results ?? []) as any[]) {
        const bp = String(r.platform).split(":")[0]; if (stats[bp] && r.status !== "skipped") stats[bp][r.status === "sent" ? "sent" : "failed"] += r.c;
      }
      const { results: tp } = await env.DB.prepare("SELECT COUNT(*) c FROM posts WHERE user_id=?").bind(userId).all();
      return json({ ok: true, stats, totalPosts: (tp?.[0] as any)?.c ?? 0 });
    }

    // --- Edit / delete a post (old panel: simultaneous edit/delete).
    // Edit: Telegram + Bale message text/caption is edited in place;
    // Rubika edit is unsupported in this panel; Eitaa honestly has NO
    // edit API — the response says so instead of faking success.
    // Delete: the record is removed and the message is deleted on
    // Telegram/Bale/Rubika where the API allows it; Eitaa copies must be
    // deleted manually inside Eitaa (reported honestly). ---
    if (path === "/api/posts" && req.method === "PATCH") {
      const { post_id, text } = await req.json() as any;
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(post_id, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      if (typeof text !== "string" || !text.trim()) return json({ ok: false, error: "متن جدید خالی است" }, 400);
      const channels = await getChannels(env, userId);
      const settings = await getSettings(env, userId);
      const { results: dels } = await env.DB.prepare("SELECT platform, external_id FROM deliveries WHERE post_id = ? AND status = 'sent'").bind(post_id).all();
      const results: { platform: string; ok: boolean; error?: string }[] = [];
      for (const d of (dels ?? []) as any[]) {
        const platform = d.platform as Platform;
        const ch = channels.find((c: any) => c.platform === platform);
        if (!ch || !d.external_id) { results.push({ platform, ok: false, error: "شناسه پیام ثبت نشده" }); continue; }
        const token = await getToken(env, userId, platform);
        if (!token) { results.push({ platform, ok: false, error: "توکن وارد نشده است" }); continue; }
        const footer = footerFor(channels, platform);
        const { text: newText } = buildPlatformText({
          platform, text: applyHeaderSignature(settings, platform, text), footerLink: footer.link, footerHandle: footer.handle,
          linkFinderUrl: linkFinderFor(channels, settings, platform),
        });
        const r = await editPlatformMessage(platform, { token, chatId: String(ch.address) }, Number(d.external_id), newText, (post.kind ?? "text") as MediaKind);
        results.push({ platform, ok: r.ok, error: r.error });
      }
      await env.DB.prepare("UPDATE posts SET text=? WHERE id=?").bind(text, post_id).run();
      return json({ ok: true, results });
    }
    if (path === "/api/posts" && req.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه لازم است" }, 400);
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id = ? AND user_id = ?").bind(id, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      const channels = await getChannels(env, userId);
      const { results: dels } = await env.DB.prepare("SELECT platform, external_id FROM deliveries WHERE post_id = ? AND status = 'sent'").bind(id).all();
      const results: { platform: string; ok: boolean; error?: string }[] = [];
      for (const d of (dels ?? []) as any[]) {
        const platform = d.platform as Platform;
        const ch = channels.find((c: any) => c.platform === platform);
        if (!ch || !d.external_id) { results.push({ platform, ok: false, error: "شناسه پیام ثبت نشده" }); continue; }
        const token = await getToken(env, userId, platform);
        if (!token) { results.push({ platform, ok: false, error: "توکن وارد نشده است" }); continue; }
        const r = await deletePlatformMessage(platform, { token, chatId: String(ch.address) }, Number(d.external_id));
        results.push({ platform, ok: r.ok, error: r.error });
      }
      await env.DB.prepare("DELETE FROM deliveries WHERE post_id=?").bind(id).run();
      await env.DB.prepare("DELETE FROM posts WHERE id=? AND user_id=?").bind(id, userId).run();
      return json({ ok: true, results });
    }

    // --- History / retry / smart status ---
    if (path === "/api/posts" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 50").bind(userId).all();
      const posts = results ?? [];
      for (const p of posts as any[]) {
        const { results: d } = await env.DB.prepare("SELECT platform, status, error, external_id FROM deliveries WHERE post_id = ?").bind(p.id).all();
        p.deliveries = d ?? [];
      }
      return json({ ok: true, posts });
    }
    if (path === "/api/smart-status" && req.method === "GET") {
      const row: any = await env.DB.prepare("SELECT * FROM smart_state WHERE user_id = ?").bind(userId).first();
      const settings = await getSettings(env, userId);
      return json({ ok: true, lastRunAt: row?.last_run_at ?? null, lastNote: row?.last_note ?? null, offset: row?.telegram_offset ?? 0, webhookActive: !!row?.webhook_active, smartEnabled: settings.smart_enabled === "1" });
    }
    if (path === "/api/settings" && req.method === "GET") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک می‌تواند تنظیمات را ببیند" }, 403);
      return json({ ok: true, settings: await getSettings(env, userId) });
    }
    if (path === "/api/settings" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک می‌تواند تنظیمات را تغییر دهد" }, 403);
      const body = await req.json() as any;
      for (const [k, v] of Object.entries(body)) {
        await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value").bind(userId, k, String(v)).run();
      }
      return json({ ok: true });
    }

    // ===== Ilqar Hub v3 endpoints =====
    if (path === "/api/dashboard" && req.method === "GET") {
      const now = Date.now();
      const day = 86400000;
      const one = async (sql: string, ...binds: any[]) => {
        const r: any = await env.DB.prepare(sql).bind(...binds).first();
        return Number(r?.c ?? 0);
      };
      const [total, published, scheduled, drafts, sent, failed, last7, upcomingCount] = await Promise.all([
        one("SELECT COUNT(*) c FROM posts WHERE user_id=?", userId),
        one("SELECT COUNT(*) c FROM posts WHERE user_id=? AND status='published'", userId),
        one("SELECT COUNT(*) c FROM posts WHERE user_id=? AND status='scheduled'", userId),
        one("SELECT COUNT(*) c FROM posts WHERE user_id=? AND status='draft'", userId),
        one("SELECT COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? AND d.status='sent'", userId),
        one("SELECT COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? AND d.status='failed'", userId),
        one("SELECT COUNT(*) c FROM posts WHERE user_id=? AND created_at>?", userId, now - 7 * day),
        one("SELECT COUNT(*) c FROM posts WHERE user_id=? AND status='scheduled' AND scheduled_at<=?", userId, now + 7 * day),
      ]);
      const { results: perPlatform } = await env.DB.prepare(
        "SELECT d.platform, d.status, COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? GROUP BY d.platform, d.status")
        .bind(userId).all();
      const platforms: Record<string, { sent: number; failed: number }> = {};
      for (const p of PLATFORMS) platforms[p] = { sent: 0, failed: 0 };
      for (const r of (perPlatform ?? []) as any[]) { const bp = String(r.platform).split(":")[0]; if (platforms[bp] && r.status !== "skipped") platforms[bp][r.status === "sent" ? "sent" : "failed"] += r.c; }
      // 14-day activity series (posts per day, Tehran-agnostic buckets)
      const series: { day: number; posts: number; sent: number; failed: number }[] = [];
      for (let i = 13; i >= 0; i--) {
        const start = now - (i + 1) * day, end = now - i * day;
        series.push({
          day: end,
          posts: await one("SELECT COUNT(*) c FROM posts WHERE user_id=? AND created_at>? AND created_at<=?", userId, start, end),
          sent: await one("SELECT COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? AND d.status='sent' AND d.updated_at>? AND d.updated_at<=?", userId, start, end),
          failed: await one("SELECT COUNT(*) c FROM deliveries d JOIN posts p ON p.id=d.post_id WHERE p.user_id=? AND d.status='failed' AND d.updated_at>? AND d.updated_at<=?", userId, start, end),
        });
      }
      const { results: upcoming } = await env.DB.prepare(
        "SELECT id, text, scheduled_at, repeat_rule, campaign, tags FROM posts WHERE user_id=? AND status='scheduled' ORDER BY scheduled_at LIMIT 10")
        .bind(userId).all();
      const { results: recentFailures } = await env.DB.prepare(
        `SELECT d.platform, d.error, d.updated_at, p.id AS post_id, substr(p.text,1,120) AS text
         FROM deliveries d JOIN posts p ON p.id=d.post_id
         WHERE p.user_id=? AND d.status='failed' ORDER BY d.updated_at DESC LIMIT 8`).bind(userId).all();
      const channels = await getChannels(env, userId, ownerOnly);
      return json({ ok: true, total, published, scheduled, drafts, sent, failed, last7, upcomingCount,
        successRate: sent + failed ? Math.round((sent / (sent + failed)) * 100) : 100,
        platforms, series, upcoming: upcoming ?? [], recentFailures: recentFailures ?? [], channels });
    }
    if (path === "/api/calendar" && req.method === "GET") {
      const from = Number(url.searchParams.get("from") ?? 0);
      const to = Number(url.searchParams.get("to") ?? 0);
      const { results } = await env.DB.prepare(
        `SELECT id, text, kind, status, scheduled_at, created_at, campaign, tags, repeat_rule FROM posts
         WHERE user_id=? AND status IN ('scheduled','published') AND
           ((scheduled_at IS NOT NULL AND scheduled_at>=? AND scheduled_at<=?) OR (scheduled_at IS NULL AND created_at>=? AND created_at<=?))
         ORDER BY COALESCE(scheduled_at, created_at) LIMIT 300`)
        .bind(userId, from, to, from, to).all();
      return json({ ok: true, posts: results ?? [] });
    }
    if (path === "/api/queue" && req.method === "GET") {
      const { results: scheduledPosts } = await env.DB.prepare(
        "SELECT id, text, scheduled_at, repeat_rule, campaign, tags, auto_delete_at, created_at FROM posts WHERE user_id=? AND status='scheduled' ORDER BY scheduled_at LIMIT 100")
        .bind(userId).all();
      const { results: draftPosts } = await env.DB.prepare(
        "SELECT id, text, campaign, tags, created_at FROM posts WHERE user_id=? AND status='draft' ORDER BY created_at DESC LIMIT 50")
        .bind(userId).all();
      return json({ ok: true, scheduled: scheduledPosts ?? [], drafts: draftPosts ?? [] });
    }
    if (path === "/api/posts/duplicate" && req.method === "POST") {
      const { post_id } = await req.json() as any;
      const post: any = await env.DB.prepare("SELECT * FROM posts WHERE id=? AND user_id=?").bind(post_id, userId).first();
      if (!post) return json({ ok: false, error: "پست پیدا نشد" }, 404);
      const id = uid();
      await env.DB.prepare(`INSERT INTO posts (id, user_id, source, text, kind, platform_texts, status, tags, campaign, created_at)
        VALUES (?,?,?,?,?,?,'draft',?,?,?)`)
        .bind(id, userId, "panel", post.text, "text", post.platform_texts ?? "{}", post.tags ?? "", post.campaign ?? "", Date.now()).run();
      return json({ ok: true, id });
    }
    if (path === "/api/posts/reschedule" && req.method === "POST") {
      const { post_id, scheduled_at } = await req.json() as any;
      const at = Number(scheduled_at);
      if (!Number.isFinite(at) || at <= Date.now()) return json({ ok: false, error: "زمان باید در آینده باشد" }, 400);
      const r = await env.DB.prepare("UPDATE posts SET status='scheduled', scheduled_at=? WHERE id=? AND user_id=? AND status IN ('scheduled','draft')")
        .bind(at, post_id, userId).run();
      if (!r.meta.changes) return json({ ok: false, error: "فقط پست زمان‌بندی‌شده یا پیش‌نویس را می‌شود جابه‌جا کرد" }, 400);
      return json({ ok: true });
    }
    if (path === "/api/library" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM library_items WHERE user_id=? ORDER BY created_at DESC LIMIT 200").bind(userId).all();
      return json({ ok: true, items: results ?? [] });
    }
    if (path === "/api/library" && req.method === "POST") {
      const b = await req.json() as any;
      if (!String(b.title ?? "").trim()) return json({ ok: false, error: "عنوان لازم است" }, 400);
      const id = uid();
      await env.DB.prepare("INSERT INTO library_items (id, user_id, title, kind, body, url, tags, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, userId, String(b.title).slice(0, 120), ["caption", "media", "link", "idea"].includes(b.kind) ? b.kind : "caption",
          String(b.body ?? "").slice(0, 8000), String(b.url ?? "").slice(0, 500), String(b.tags ?? "").slice(0, 200), Date.now()).run();
      return json({ ok: true, id });
    }
    if (path === "/api/library" && req.method === "DELETE") {
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه لازم است" }, 400);
      await env.DB.prepare("DELETE FROM library_items WHERE id=? AND user_id=?").bind(id, userId).run();
      return json({ ok: true });
    }
    if (path === "/api/rules" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM automation_rules WHERE user_id=? ORDER BY created_at DESC").bind(userId).all();
      return json({ ok: true, rules: results ?? [] });
    }
    if (path === "/api/rules" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const b = await req.json() as any;
      if (b.id) { // toggle
        await env.DB.prepare("UPDATE automation_rules SET enabled=? WHERE id=? AND user_id=?")
          .bind(b.enabled ? 1 : 0, b.id, userId).run();
        return json({ ok: true });
      }
      if (!String(b.keyword ?? "").trim() || !String(b.response_text ?? "").trim())
        return json({ ok: false, error: "کلمه کلیدی و متن افزودنی هر دو لازم‌اند" }, 400);
      const id = uid();
      await env.DB.prepare("INSERT INTO automation_rules (id, user_id, name, keyword, response_text, enabled, created_at) VALUES (?,?,?,?,?,1,?)")
        .bind(id, userId, String(b.name || b.keyword).slice(0, 80), String(b.keyword).slice(0, 80),
          String(b.response_text).slice(0, 2000), Date.now()).run();
      return json({ ok: true, id });
    }
    if (path === "/api/rules" && req.method === "DELETE") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const id = url.searchParams.get("id");
      if (!id) return json({ ok: false, error: "شناسه لازم است" }, 400);
      await env.DB.prepare("DELETE FROM automation_rules WHERE id=? AND user_id=?").bind(id, userId).run();
      return json({ ok: true });
    }
    if (path === "/api/export" && req.method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT p.created_at, p.status, p.kind, p.campaign, p.tags, substr(p.text,1,500) AS text,
                GROUP_CONCAT(d.platform || ':' || d.status) AS deliveries
         FROM posts p LEFT JOIN deliveries d ON d.post_id=p.id
         WHERE p.user_id=? GROUP BY p.id ORDER BY p.created_at DESC LIMIT 1000`).bind(userId).all();
      const escCsv = (v: any) => '"' + String(v ?? "").replace(/"/g, '""') + '"';
      const lines = ["date,status,kind,campaign,tags,deliveries,text"];
      for (const r of (results ?? []) as any[]) {
        lines.push([new Date(r.created_at).toISOString(), r.status, r.kind, r.campaign, r.tags, r.deliveries, String(r.text ?? "").replace(/\s+/g, " ")]
          .map(escCsv).join(","));
      }
      return new Response("\uFEFF" + lines.join("\n"), { headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="ilqar-hub-export.csv"' } });
    }


    // ===== Instagram / Meta =====
    if (path === "/api/meta/discover" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { token } = await req.json() as any;
      const useToken = String(token ?? "").trim() || (await getToken(env, userId, "instagram")) || "";
      if (!useToken) return json({ ok: false, error: "توکن متا را وارد کنید" }, 400);
      try {
        const accounts = await meta.discoverMetaAccounts(useToken);
        return json({ ok: true, accounts });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/meta/connect" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const b = await req.json() as any;
      const key = await importTokenKey(env.TOKEN_KEY);
      const save = async (platform: string, name: string, address: string, token: string) => {
        const existing: any = await env.DB.prepare("SELECT id FROM channels WHERE user_id=? AND platform=? AND address=?").bind(userId, platform, address).first();
        if (existing) {
          await env.DB.prepare("UPDATE channels SET name=?, token_enc=?, token_hint=?, enabled=1 WHERE id=?")
            .bind(name, await encryptToken(key, token), token.slice(-4), existing.id).run();
        } else {
          await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, created_at)
            VALUES (?,?,?,?,?,?,?,?)`)
            .bind(uid(), userId, platform, name, address, await encryptToken(key, token), token.slice(-4), Date.now()).run();
        }
      };
      if (b.instagram_id && b.token) await save("instagram", b.instagram_name || "اینستاگرام", String(b.instagram_id), String(b.token));
      if (b.page_id && (b.page_token || b.token)) await save("facebook", b.page_name || "فیسبوک", String(b.page_id), String(b.page_token || b.token));
      return json({ ok: true });
    }
    if (path === "/api/meta/settings" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const b = await req.json() as any;
      if (b.app_secret) await setSecureSetting(env, userId, "meta_app_secret", String(b.app_secret));
      if (b.verify_token) await setSecureSetting(env, userId, "meta_verify_token", String(b.verify_token));
      if (typeof b.ig_poll !== "undefined") {
        await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value")
          .bind(userId, "ig_poll", b.ig_poll ? "1" : "0").run();
      }
      return json({ ok: true });
    }
    if (path === "/api/instagram/web-connect" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { sessionid } = await req.json() as any;
      const sid = String(sessionid ?? "").trim();
      if (!sid) return json({ ok: false, error: "sessionid را وارد کنید" }, 400);
      try {
        const profile = await igweb.igWebProfile(sid);
        const address = `web:${profile.username}:${profile.pk}`;
        const key = await importTokenKey(env.TOKEN_KEY);
        const existing: any = await env.DB.prepare("SELECT id FROM channels WHERE user_id=? AND platform='instagram' AND address=?").bind(userId, address).first();
        if (existing) {
          await env.DB.prepare("UPDATE channels SET name=?, token_enc=?, token_hint=?, enabled=1 WHERE id=?")
            .bind("@" + profile.username, await encryptToken(key, sid), sid.slice(-4), existing.id).run();
        } else {
          await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, channel_link, created_at)
            VALUES (?,?,?,?,?,?,?,?,?)`)
            .bind(uid(), userId, "instagram", "@" + profile.username, address,
              await encryptToken(key, sid), sid.slice(-4), `https://instagram.com/${profile.username}`, Date.now()).run();
        }
        return json({ ok: true, username: profile.username, name: profile.full_name });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/instagram/web-login" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { username, password, code, identifier } = await req.json() as any;
      try {
        let sessionid: string;
        if (code && identifier && username) {
          sessionid = await igweb.igWebLogin2FA(String(username), String(identifier), String(code));
        } else {
          if (!username || !password) return json({ ok: false, error: "نام کاربری و رمز اینستاگرام را وارد کنید" }, 400);
          const r = await igweb.igWebLogin(String(username).trim(), String(password));
          if ("twoFactor" in r) return json({ ok: false, need_code: true, identifier: r.identifier, error: "کد تأیید دومرحله‌ای را وارد کنید" });
          sessionid = r.sessionid;
        }
        const profile = await igweb.igWebProfile(sessionid);
        const address = `web:${profile.username}:${profile.pk}`;
        const key = await importTokenKey(env.TOKEN_KEY);
        const existing: any = await env.DB.prepare("SELECT id FROM channels WHERE user_id=? AND platform='instagram' AND address=?").bind(userId, address).first();
        if (existing) {
          await env.DB.prepare("UPDATE channels SET name=?, token_enc=?, token_hint=?, enabled=1 WHERE id=?")
            .bind("@" + profile.username, await encryptToken(key, sessionid), sessionid.slice(-4), existing.id).run();
        } else {
          await env.DB.prepare(`INSERT INTO channels (id, user_id, platform, name, address, token_enc, token_hint, channel_link, created_at)
            VALUES (?,?,?,?,?,?,?,?,?)`)
            .bind(uid(), userId, "instagram", "@" + profile.username, address,
              await encryptToken(key, sessionid), sessionid.slice(-4), `https://instagram.com/${profile.username}`, Date.now()).run();
        }
        return json({ ok: true, username: profile.username });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/instagram/app" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const { app_id, app_secret } = await req.json() as any;
      if (app_id) {
        await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value")
          .bind(userId, "ig_app_id", String(app_id).trim()).run();
      }
      if (app_secret) await setSecureSetting(env, userId, "ig_app_secret", String(app_secret).trim());
      return json({ ok: true, redirect_uri: `${url.origin}/oauth/instagram/callback` });
    }
    if (path === "/api/instagram/oauth-url" && req.method === "GET") {
      const settings = await getSettings(env, userId);
      const appId = settings.ig_app_id ?? "";
      if (!appId) return json({ ok: false, error: "اول شناسه اپ اینستاگرام را در پنل وارد کنید" }, 400);
      const exp = Date.now() + 15 * 60000;
      const sig = await hmacHex(env.SESSION_SECRET, `${userId}.${exp}`);
      const state = `${btoa(userId)}.${exp}.${sig}`;
      return json({ ok: true, url: iglogin.igAuthorizeUrl(appId, `${url.origin}/oauth/instagram/callback`, state) });
    }
    if (path === "/api/instagram/insights" && req.method === "GET") {
      const ig = await igChannel(env, userId, url.searchParams.get("account") ?? undefined);
      if (!ig) return json({ ok: false, error: "اینستاگرام وصل نیست — از بخش کانال‌ها توکن و آیدی را وارد کنید" }, 400);
      try {
        if (ig.igl) {
          const profile = await iglogin.igLoginProfile(ig.token);
          return json({ ok: true, profile: {
            username: profile.username, name: profile.name,
            followers_count: profile.followers_count, media_count: profile.media_count,
            profile_picture_url: profile.profile_picture_url,
          }, metrics: {} });
        }
        if (ig.web) {
          const profile = await igweb.igWebProfile(ig.token);
          return json({ ok: true, profile: {
            username: profile.username, name: profile.full_name,
            followers_count: profile.follower_count, media_count: profile.media_count,
            profile_picture_url: profile.profile_pic_url,
          }, metrics: {} });
        }
        return json({ ok: true, ...(await meta.instagramInsights(ig.token, ig.igId)) });
      }
      catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/instagram/comments" && req.method === "GET") {
      const ig = await igChannel(env, userId, url.searchParams.get("account") ?? undefined);
      if (!ig) return json({ ok: false, error: "اینستاگرام وصل نیست" }, 400);
      try {
        const media = ig.web ? await igweb.igWebRecentMedia(ig.token, ig.igId) : ig.igl ? await iglogin.igLoginRecentMedia(ig.token, ig.igId) : await meta.instagramRecentMedia(ig.token, ig.igId, 8);
        const out = [];
        for (const post of media.slice(0, 8)) {
          const comments = ig.web
            ? await igweb.igWebComments(ig.token, post.id).catch(() => [])
            : ig.igl ? await iglogin.igLoginComments(ig.token, post.id).catch(() => [])
            : await meta.instagramComments(ig.token, post.id).catch(() => []);
          out.push({ post, comments });
        }
        return json({ ok: true, items: out });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/instagram/comment-reply" && req.method === "POST") {
      const ig = await igChannel(env, userId, url.searchParams.get("account") ?? undefined);
      if (!ig) return json({ ok: false, error: "اینستاگرام وصل نیست" }, 400);
      const { comment_id, message, hide, media_id } = await req.json() as any;
      try {
        if (ig.igl) {
          if (typeof hide === "boolean") return json({ ok: false, error: "مخفی‌کردن کامنت در این اتصال نیست" }, 400);
          await iglogin.igLoginReplyComment(ig.token, String(comment_id), String(message ?? ""));
        } else if (ig.web) {
          if (typeof hide === "boolean") return json({ ok: false, error: "مخفی‌کردن کامنت در اتصال وب نیست" }, 400);
          if (!media_id) return json({ ok: false, error: "شناسه پست لازم است" }, 400);
          await igweb.igWebReplyComment(ig.token, String(media_id), String(comment_id), String(message ?? ""));
        } else if (typeof hide === "boolean") await meta.instagramHideComment(ig.token, String(comment_id), hide);
        else await meta.instagramReplyComment(ig.token, String(comment_id), String(message ?? ""));
        return json({ ok: true });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/instagram/conversations" && req.method === "GET") {
      const ig = await igChannel(env, userId, url.searchParams.get("account") ?? undefined);
      if (!ig) return json({ ok: false, error: "اینستاگرام وصل نیست" }, 400);
      try {
        const convId = url.searchParams.get("id");
        if (ig.web) return json({ ok: true, conversations: await igweb.igWebConversations(ig.token) });
        if (ig.igl) return json({ ok: true, conversations: await iglogin.igLoginConversations(ig.token) });
        if (convId) return json({ ok: true, messages: await meta.instagramMessages(ig.token, convId) });
        return json({ ok: true, conversations: await meta.instagramConversations(ig.token, ig.igId) });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    if (path === "/api/instagram/dm" && req.method === "POST") {
      const ig = await igChannel(env, userId, url.searchParams.get("account") ?? undefined);
      if (!ig) return json({ ok: false, error: "اینستاگرام وصل نیست" }, 400);
      const { ig_user_id, text } = await req.json() as any;
      try {
        if (ig.web) await igweb.igWebSendDM(ig.token, String(ig_user_id), String(text ?? ""));
        else if (ig.igl) await iglogin.igLoginSendDM(ig.token, String(ig_user_id), String(text ?? ""));
        else await meta.instagramSendDM(ig.token, ig.igId, { id: String(ig_user_id) }, meta.dmText(String(text ?? "")));
        return json({ ok: true });
      } catch (e: any) { return json({ ok: false, error: e.message }, 400); }
    }
    // Automation flows (smart DM / smart comment)
    if (path === "/api/flows" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM automation_flows WHERE user_id=? ORDER BY created_at DESC").bind(userId).all();
      return json({ ok: true, flows: results ?? [] });
    }
    if (path === "/api/flows" && req.method === "POST") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const b = await req.json() as any;
      if (b.id && typeof b.enabled === "boolean") {
        await env.DB.prepare("UPDATE automation_flows SET enabled=? WHERE id=? AND user_id=?").bind(b.enabled ? 1 : 0, b.id, userId).run();
        return json({ ok: true });
      }
      const triggers = ["dm_keyword", "comment_keyword", "welcome", "story_reply"];
      if (!triggers.includes(b.trigger_type)) return json({ ok: false, error: "نوع سناریو نامعتبر است" }, 400);
      const id = uid();
      await env.DB.prepare(`INSERT INTO automation_flows (id, user_id, name, trigger_type, keyword, match_type, response_text,
        response_url, button_title, image_url, action, follow_gate, reminder_hours, enabled, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`)
        .bind(id, userId, String(b.name || "سناریو").slice(0, 80), b.trigger_type, String(b.keyword ?? "").slice(0, 120),
          ["contains", "exact", "starts"].includes(b.match_type) ? b.match_type : "contains",
          String(b.response_text ?? "").slice(0, 2000), String(b.response_url ?? "").slice(0, 500),
          String(b.button_title ?? "").slice(0, 40), String(b.image_url ?? "").slice(0, 500),
          ["reply", "form", "comment_reply", "comment_and_dm"].includes(b.action) ? b.action : "reply",
          b.follow_gate ? 1 : 0, Math.min(23, Math.max(0, Number(b.reminder_hours) || 0)), Date.now()).run();
      return json({ ok: true, id });
    }
    if (path === "/api/flows" && req.method === "DELETE") {
      if (ownerOnly) return json({ ok: false, error: "فقط مالک" }, 403);
      const id = url.searchParams.get("id");
      await env.DB.prepare("DELETE FROM automation_flows WHERE id=? AND user_id=?").bind(id, userId).run();
      return json({ ok: true });
    }
    if (path === "/api/leads" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM leads WHERE user_id=? ORDER BY created_at DESC LIMIT 500").bind(userId).all();
      if (url.searchParams.get("format") === "csv") {
        const lines = ["date,platform,username,kind,data"];
        for (const r of (results ?? []) as any[]) {
          lines.push([new Date(r.created_at).toISOString(), r.platform, r.username, r.kind, r.data]
            .map((v: any) => '"' + String(v ?? "").replace(/"/g, '""') + '"').join(","));
        }
        return new Response("\uFEFF" + lines.join("\n"), { headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="ilqar-hub-leads.csv"' } });
      }
      return json({ ok: true, leads: results ?? [] });
    }
    // Media storage library (KV)
    if (path === "/api/media" && req.method === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM media_library WHERE user_id=? ORDER BY created_at DESC LIMIT 200").bind(userId).all();
      const base = await publicBase(env, userId);
      return json({ ok: true, items: ((results ?? []) as any[]).map((r) => ({ ...r, url: `${base}/media/${r.kv_key}` })) });
    }
    if (path === "/api/media" && req.method === "POST") {
      if (!env.MEDIA) return json({ ok: false, error: "فضای ذخیره رسانه فعال نیست" }, 400);
      let form: FormData;
      try { form = await req.formData(); } catch { return json({ ok: false, error: "خواندن فایل ناموفق بود" }, 400); }
      const f = form.get("file") as File | null;
      if (!f || f.size === 0) return json({ ok: false, error: "فایل انتخاب نشده" }, 400);
      if (f.size > 25 * 1024 * 1024) return json({ ok: false, error: "حداکثر حجم هر فایل در کتابخانه ۲۵ مگابایت است" }, 400);
      const kind = f.type.startsWith("image/") ? "photo" : f.type.startsWith("video/") ? "video" : f.type.startsWith("audio/") ? "audio" : "document";
      const key = await storeMedia(env, new Uint8Array(await f.arrayBuffer()), f.type, f.name, 3650);
      if (!key) return json({ ok: false, error: "ذخیره ناموفق بود" }, 500);
      const id = uid();
      await env.DB.prepare("INSERT INTO media_library (id, user_id, kv_key, name, kind, mime, size, created_at) VALUES (?,?,?,?,?,?,?,?)")
        .bind(id, userId, key, f.name, kind, f.type, f.size, Date.now()).run();
      return json({ ok: true, id, kv_key: key });
    }
    if (path === "/api/media" && req.method === "DELETE") {
      const id = url.searchParams.get("id");
      const row: any = await env.DB.prepare("SELECT kv_key FROM media_library WHERE id=? AND user_id=?").bind(id, userId).first();
      if (row && env.MEDIA) await env.MEDIA.delete(row.kv_key);
      await env.DB.prepare("DELETE FROM media_library WHERE id=? AND user_id=?").bind(id, userId).run();
      return json({ ok: true });
    }

    return json({ ok: false, error: "یافت نشد" }, 404);
  },

  /** Cron trigger: 1-minute smart-publish poll (see smart.ts for the full contract). */
  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    // Only owners have a workspace to poll; admins share their owner's.
    await ensureHubSchema(env);
    const { results } = await env.DB.prepare("SELECT id AS user_id FROM users WHERE owner_id IS NULL").all();
    for (const u of results ?? []) {
      const userId = (u as any).user_id;
      // Maintenance runs even when smart publishing is off: due scheduled
      // posts + self-audit retries of transient failures.
      try { await runScheduledAndRetries(env, userId); } catch (e) { /* never break the poll */ }
      try { await runIgAutomationCron(env, userId); } catch (e) { /* IG automation is best-effort */ }
      const state: any = await env.DB.prepare("SELECT * FROM smart_state WHERE user_id = ?").bind(userId).first();
      if (!state) continue;
      // Master switch: when smart publishing is off, skip entirely — no
      // lock, no Telegram call, so a second panel can own the same bot.
      const settings = await getSettings(env, userId);
      if (settings.smart_enabled !== "1") continue; // default OFF: two panels must never poll the same bot
      if (Date.now() < (state.poll_lock_until ?? 0)) continue; // one poll at a time
      await env.DB.prepare("UPDATE smart_state SET poll_lock_until = ? WHERE user_id = ?").bind(Date.now() + 90_000, userId).run();
      try {
        const token = await getToken(env, userId, "telegram");
        if (!token) continue;
        // --- Source-channel filter (BUG FIX 2026-12-10): the poll used to
        // forward EVERY channel_post the bot saw. One bot can be admin in
        // many channels, so posts from OTHER channels leaked to
        // Bale/Rubika/Eitaa (user report: a post went to another channel).
        // Resolve the configured Telegram channel's numeric chat id
        // (getChat on the stored address, re-checked each poll so an
        // address change is picked up) and cache it in settings
        // (smart_source_chat_id); only channel_posts from that chat are
        // forwarded. If the source cannot be verified, forward NOTHING
        // this run — never forward blindly.
        const tgCh = (await getChannels(env, userId)).find((c: any) => c.platform === "telegram");
        const cachedSrc = settings.smart_source_chat_id ? Number(settings.smart_source_chat_id) : NaN;
        let sourceChatId: number | null = Number.isFinite(cachedSrc) ? cachedSrc : null;
        if (tgCh?.address) {
          try {
            const g = await fetch(`https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(String(tgCh.address))}`);
            const gj: any = await g.json().catch(() => null);
            if (gj?.result?.id) {
              sourceChatId = gj.result.id;
              if (String(sourceChatId) !== String(settings.smart_source_chat_id ?? "")) {
                await env.DB.prepare("INSERT INTO settings (user_id, key, value) VALUES (?,?,?) ON CONFLICT(user_id, key) DO UPDATE SET value=excluded.value").bind(userId, "smart_source_chat_id", String(sourceChatId)).run();
              }
            }
          } catch { /* keep the cached id, if any */ }
        }
        if (!sourceChatId) {
          await env.DB.prepare("UPDATE smart_state SET last_note=?, poll_lock_until=0 WHERE user_id = ?").bind("کانال مبدا تلگرام مشخص نشد — انتشار هوشمند تا تعیین آن متوقف شد. آدرس کانال تلگرام را در تنظیمات بررسی کنید.", userId).run();
          continue;
        }
        const forwarded: number[] = JSON.parse(state.forwarded_ids ?? "[]");
        const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?offset=${state.telegram_offset + 1}&timeout=30`, { signal: AbortSignal.timeout(35_000) });
        const data: any = await res.json().catch(() => null);
        if (data?.error_code === 409) {
          // A webhook (e.g. Make.com) on the same bot blocks getUpdates.
          await fetch(`https://api.telegram.org/bot${token}/deleteWebhook`, { method: "POST" });
          await env.DB.prepare("UPDATE smart_state SET webhook_active=1, last_note=? WHERE user_id = ?").bind("وب‌هوک دیگری روی همین ربات فعال بود و حذف شد؛ انتشار هوشمند با ربات جدا برای هر دو لازم است.", userId).run();
          continue;
        }
        const updates: TelegramUpdate[] = data?.result ?? [];
        let maxOffset = state.telegram_offset;
        let count = 0;
        let skippedOther = 0; // channel_posts from channels other than the source
        const pollStart = Date.now();
        // --- Pending queue: albums split across polls are buffered here
        // (smart_state.pending_queue) until complete; singles after an
        // incomplete album wait behind it, so Telegram order is kept. ---
        let queue: PendingEntry[] = [];
        try { queue = JSON.parse(state.pending_queue ?? "[]") as PendingEntry[]; } catch { queue = []; }
        const groupsSeenThisPoll = new Set<string>();
        const forwardedSet = new Set<number>(forwarded);

        // Self-loop guard (D1 2026-12-08: message 6709 was the panel's own
        // Telegram copy of a panel post, re-forwarded by the poll to
        // Bale/Rubika/Eitaa — duplicates when the file is small, failed
        // rows when it is >20 MB). Fingerprint: the panel appends the
        // channel footer link to every Telegram copy, so strip footer
        // links/handles from the caption and compare the remainder + kind
        // + file name with panel posts from the last 60 minutes.
        const pollChannels = await getChannels(env, userId);
        const footerBits = [...new Set([...pollChannels.map((c: any) => c.channel_link).filter(Boolean),
          "https://t.me/spiritual_mind", "https://ble.ir/spiritual_mind1",
          "https://rubika.ir/spiritual_mind", "https://eitaa.com/spiritual_mind1",
          "@spiritual_mind", "@spiritual_mind1"])];
        const { results: recentPanel } = await env.DB.prepare(
          "SELECT text, kind, file_name FROM posts WHERE user_id = ? AND source = 'panel' AND created_at > ? ORDER BY created_at DESC LIMIT 20")
          .bind(userId, Date.now() - 60 * 60 * 1000).all();
        const panelPosts = (recentPanel ?? []) as any[];
        const ownGroups = new Set<string>();
        const stripFooter = (t: string) => { let s = t ?? ""; for (const b of footerBits) s = s.split(b).join(""); return s.trim(); };
        const isOwnCopy = (n: NormalizedPost) => {
          if (n.groupId && ownGroups.has(n.groupId)) return true;
          const stripped = stripFooter(n.text);
          const hit = panelPosts.some((p) => (p.text ?? "").trim() === stripped && p.kind === (n.media?.kind ?? "text")
            && ((n.media?.fileName ?? null) === (p.file_name ?? null) || n.media?.kind === "photo"));
          if (hit && n.groupId) ownGroups.add(n.groupId);
          return hit;
        };

        // Own inline buttons on the source post, mirrored verbatim to Bale
        // (old panel rule): if the Telegram post already has buttons, the
        // panel never replaces them and adds no panel buttons of its own.
        const ownButtonsOf = (n: NormalizedPost): WatchButton[] | undefined => {
          const kb = n.replyMarkup?.inline_keyboard ?? [];
          const btns: WatchButton[] = [];
          for (const row of kb) for (const b of row) if (b.url) btns.push({ text: b.text, url: b.url });
          return btns.length ? btns : undefined;
        };
        // Button pre-pass (old panel, 2026-12-07): edit the SOURCE Telegram
        // message's keyboard with the watch buttons / link-finder BEFORE
        // any download, so the link under the Telegram post appears fast.
        // A failed edit is recorded in the poll note and never blocks the
        // forward; it is retried once inside editTelegramButtons.
        const prePassButtons = async (n: NormalizedPost): Promise<void> => {
          if (ownButtonsOf(n)) return; // already has its own buttons — leave alone
          const chs = await getChannels(env, userId);
          const st = await getSettings(env, userId);
          const footer = footerFor(chs, "telegram");
          const { buttons } = buildPlatformText({
            platform: "telegram", text: n.text, footerLink: footer.link, footerHandle: footer.handle,
            linkFinderUrl: linkFinderFor(chs, st, "telegram"),
          });
          if (!buttons.length) return;
          const tgCh = chs.find((c: any) => c.platform === "telegram");
          if (!tgCh) return;
          const r = await editTelegramButtons("https://api.telegram.org", token, String(tgCh.address), n.messageId, buttons);
          if (!r.ok) {
            await env.DB.prepare("UPDATE smart_state SET last_note=? WHERE user_id = ?")
              .bind("ویرایش دکمه‌های تلگرام ناموفق بود: " + (r.error ?? ""), userId).run();
          }
        };
        // Record the Telegram side of a smart-forwarded post: Telegram IS
        // the source, so it is never re-sent (BUG FIX 2026-12-08: the old
        // code called deliver() for all 4 platforms, re-posting every
        // Telegram post back into the same channel as a NEW message — D1
        // proved it: source 6711 → new message 6713, 6712 → 6714 — and
        // those duplicates were then picked up again by the next poll).
        // The delivery row marks the source message itself as sent.
        const recordTelegramSource = async (postId: string, messageId: number) => {
          await env.DB.prepare("INSERT OR REPLACE INTO deliveries (id, post_id, platform, status, external_id, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?,?)")
            .bind(uid(), postId, "telegram", "sent", String(messageId), null, 1, Date.now()).run();
        };
        const OTHER3: Platform[] = ["bale", "rubika", "eitaa"];

        // Forward one single post (text or one file) — the pre-album behaviour.
        const forwardSingle = async (norm: NormalizedPost): Promise<void> => {
          const media = norm.media;
          const text = norm.text;
          const postId = uid();
          const missing: { name: string; size?: number; reason: string }[] = [];
          let fileBytes: Uint8Array | null = null;
          const fileName = media?.fileName ?? `file_${norm.messageId}`;
          await prePassButtons(norm);
          if (media) {
            if (isOversizeForTelegramDownload(media.size)) {
              missing.push({ name: fileName, size: media.size, reason: "فایل بزرگ‌تر از ۲۰ مگابایت است و ربات تلگرام آن را تحویل نمی‌دهد" });
            } else {
              fileBytes = await downloadTelegramFile(token, media.fileId, downloadTimeoutMs(media.size));
              if (!fileBytes) missing.push({ name: fileName, size: media.size, reason: "دانلود از تلگرام ناموفق بود" });
            }
          }
          await env.DB.prepare("INSERT INTO posts (id, user_id, source, telegram_message_id, text, kind, file_name, status, missing_files, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .bind(postId, userId, "telegram", norm.messageId, text, media?.kind ?? "text", fileName, "published", JSON.stringify(missing), Date.now()).run();
          await recordTelegramSource(postId, norm.messageId);
          if (fileBytes && media) {
            await deliver(env, userId, { id: postId, text, kind: media.kind, file_name: fileName },
              [{ kind: media.kind, bytes: fileBytes, name: fileName, mime: "application/octet-stream" }], OTHER3, undefined, { ownButtons: ownButtonsOf(norm) });
          } else if (media) {
            // Missing media: deliveries FAILED with the reason — never "sent", never caption-only.
            for (const p of ["bale", "rubika", "eitaa"]) {
              await env.DB.prepare("INSERT INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
                .bind(uid(), postId, p, "failed", missing[0]?.reason ?? "فایل ناقص", 0, Date.now()).run();
            }
          } else {
            await deliver(env, userId, { id: postId, text, kind: "text", file_name: null }, [], OTHER3, undefined, { ownButtons: ownButtonsOf(norm) });
          }
          forwarded.push(norm.messageId);
          forwardedSet.add(norm.messageId);
          count++;
        };

        // Forward one complete album as ONE grouped post.
        const forwardAlbum = async (group: Extract<PendingEntry, { type: "group" }>): Promise<void> => {
          const items = group.items;
          const caption = items.map((i) => i.text).find((t) => t) ?? "";
          const postId = uid();
          const missing: { name: string; size?: number; reason: string }[] = [];
          const downloaded: { kind: string; bytes: Uint8Array; name: string; mime: string }[] = [];
          await prePassButtons(items[0]);
          for (const item of items) {
            const media = item.media;
            if (!media) continue;
            const fileName = media.fileName ?? (media.kind === "photo" ? `photo_${item.messageId}.jpg` : media.kind === "video" ? `video_${item.messageId}.mp4` : `file_${item.messageId}`);
            if (isOversizeForTelegramDownload(media.size)) {
              missing.push({ name: fileName, size: media.size, reason: "فایل بزرگ‌تر از ۲۰ مگابایت است و ربات تلگرام آن را تحویل نمی‌دهد" });
              continue;
            }
            const bytes = await downloadTelegramFile(token, media.fileId, downloadTimeoutMs(media.size));
            if (!bytes) { missing.push({ name: fileName, size: media.size, reason: "دانلود از تلگرام ناموفق بود" }); continue; }
            downloaded.push({ kind: media.kind, bytes, name: fileName, mime: "application/octet-stream" });
          }
          const firstName = downloaded[0]?.name ?? `album_${items[0]?.messageId ?? 0}`;
          await env.DB.prepare("INSERT INTO posts (id, user_id, source, telegram_message_id, text, kind, file_name, status, missing_files, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
            .bind(postId, userId, "telegram", items[0]?.messageId ?? null, caption, "album", firstName, "published", JSON.stringify(missing), Date.now()).run();
          await recordTelegramSource(postId, items[0]?.messageId ?? 0);
          if (downloaded.length === 0) {
            // Nothing downloadable: deliveries FAILED — never caption-only.
            for (const p of ["bale", "rubika", "eitaa"]) {
              await env.DB.prepare("INSERT INTO deliveries (id, post_id, platform, status, error, attempts, updated_at) VALUES (?,?,?,?,?,?,?)")
                .bind(uid(), postId, p, "failed", missing[0]?.reason ?? "فایل ناقص", 0, Date.now()).run();
            }
          } else {
            await deliver(env, userId, { id: postId, text: caption, kind: "album", file_name: firstName }, downloaded, OTHER3, undefined, { ownButtons: ownButtonsOf(items[0]) });
          }
          for (const item of items) { forwarded.push(item.messageId); forwardedSet.add(item.messageId); }
          count++;
        };

        // Ingest this poll's updates into the queue, in Telegram order.
        for (const upd of updates) {
          maxOffset = Math.max(maxOffset, upd.update_id);
          const post = upd.channel_post;
          if (!post || forwardedSet.has(post.message_id)) continue;
          // Source filter: ignore posts from any other channel the bot is
          // admin of (a missing chat id also fails closed — never forward
          // a post whose origin cannot be verified).
          if (post.chat?.id !== sourceChatId) { skippedOther++; continue; }
          const norm = normalizeChannelPost(post, upd.update_id);
          if (isOwnCopy(norm)) { forwarded.push(post.message_id); forwardedSet.add(post.message_id); continue; }
          if (norm.groupId) {
            groupsSeenThisPoll.add(norm.groupId);
            const existing = queue.find((e): e is Extract<PendingEntry, { type: "group" }> => e.type === "group" && e.groupId === norm.groupId);
            if (existing) {
              if (!existing.items.some((i) => i.messageId === norm.messageId)) existing.items.push(norm);
              existing.items.sort((a, b) => a.messageId - b.messageId);
              existing.lastSeenAt = Date.now();
            } else {
              queue.push({ type: "group", groupId: norm.groupId, items: [norm], createdAt: Date.now(), lastSeenAt: Date.now() });
            }
          } else if (!queue.some((e) => e.type === "single" && e.post.messageId === norm.messageId)) {
            queue.push({ type: "single", post: norm });
          }
        }

        // Process the queue in order; stop at the first incomplete album
        // (everything behind it waits for the next poll, order preserved).
        const remaining: PendingEntry[] = [];
        let blocked = false;
        for (const entry of queue) {
          if (blocked) { remaining.push(entry); continue; }
          try {
            if (entry.type === "single") {
              await forwardSingle(entry.post);
            } else {
              const complete = entry.items.length >= 10
                || (Date.now() - entry.createdAt > 10 * 60 * 1000)
                || (entry.createdAt < pollStart && !groupsSeenThisPoll.has(entry.groupId));
              if (!complete) { blocked = true; remaining.push(entry); continue; }
              await forwardAlbum(entry);
            }
          } catch (e) {
            // One bad entry must not stall the whole poll: record it and move on.
            await env.DB.prepare("UPDATE smart_state SET last_note=? WHERE user_id = ?")
              .bind("خطا در فوروارد یک پست: " + String(e), userId).run();
            remaining.push(entry);
          }
        }
        let note = count ? `${count} پست تازه فوروارد شد`
          : (remaining.length ? "آلبوم در حال کامل شدن است — در بررسی بعد فوروارد می‌شود." : "پست تازه‌ای در کانال تلگرام نیست.");
        if (skippedOther) note += ` — ${skippedOther} پست از کانال‌های دیگر نادیده گرفته شد.`;
        await env.DB.prepare("UPDATE smart_state SET telegram_offset=?, forwarded_ids=?, pending_queue=?, last_run_at=?, last_note=?, poll_lock_until=0 WHERE user_id = ?")
          .bind(maxOffset, JSON.stringify(forwarded.slice(-500)), JSON.stringify(remaining), Date.now(), note, userId).run();
      } catch (e) {
        await env.DB.prepare("UPDATE smart_state SET last_note=?, poll_lock_until=0 WHERE user_id = ?").bind("خطا در بررسی: " + String(e), userId).run();
      }
    }
  },
};
