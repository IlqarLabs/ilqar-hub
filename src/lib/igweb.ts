// Instagram WEB session route (the way NovinHub-style panels connect):
// no Facebook Page, no Meta app — the user's own instagram.com session
// cookie (sessionid) drives the private web API. Unofficial: Instagram
// may checkpoint/expire the session; the UI says so honestly. The
// official Meta Graph route stays available alongside.
import type { SendResult } from "./platforms";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const APP_ID = "936619743392459"; // instagram web app id

function headers(sessionid: string, extra?: Record<string, string>): Record<string, string> {
  return {
    "user-agent": UA,
    "x-ig-app-id": APP_ID,
    "x-requested-with": "XMLHttpRequest",
    cookie: `sessionid=${sessionid}; ig_did=${crypto.randomUUID()}; mid=Z${Math.random().toString(36).slice(2, 12)}`,
    origin: "https://www.instagram.com",
    referer: "https://www.instagram.com/",
    ...extra,
  };
}

async function igFetch(sessionid: string, path: string, init?: RequestInit & { timeoutMs?: number }): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), init?.timeoutMs ?? 45_000);
  try {
    const res = await fetch(`https://i.instagram.com${path}`, {
      ...init, signal: ctrl.signal,
      headers: { ...headers(sessionid), ...(init?.headers as Record<string, string> | undefined) },
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* html challenge page */ }
    if (res.status === 401 || res.status === 403 || json?.message === "login_required" || json?.require_login) {
      throw new Error("نشست اینستاگرام منقضی یا بسته شده — دوباره وارد اینستاگرام شوید و sessionid تازه بگیرید");
    }
    if (json?.message === "checkpoint_required" || json?.checkpoint_url) {
      throw new Error("اینستاگرام تأیید امنیتی می‌خواهد — یک بار در اپ/وب اینستاگرام وارد شوید و تأیید کنید، بعد sessionid تازه بگیرید");
    }
    if (!res.ok || (json && json.status === "fail")) {
      throw new Error(`اینستاگرام وب: ${json?.message ?? "HTTP " + res.status}`);
    }
    return json;
  } finally { clearTimeout(t); }
}

export async function igWebProfile(sessionid: string): Promise<any> {
  const r = await igFetch(sessionid, "/api/v1/accounts/current_user/?edit=true");
  return r.user;
}

async function uploadPhoto(sessionid: string, bytes: Uint8Array): Promise<string> {
  const uploadId = String(Date.now());
  const name = `${uploadId}_0_${Math.floor(Math.random() * 1e9)}`;
  const params = {
    media_type: 1, upload_id: uploadId, upload_media_height: 1080, upload_media_width: 1080,
  };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 90_000);
  try {
    const res = await fetch(`https://i.instagram.com/rupload_igphoto/${name}`, {
      method: "POST", signal: ctrl.signal, body: bytes as BodyInit,
      headers: headers(sessionid, {
        "content-type": "image/jpeg",
        "x-entity-type": "image/jpeg",
        "x-entity-name": name,
        "x-entity-length": String(bytes.length),
        "x-instagram-rupload-params": JSON.stringify(params),
        offset: "0",
      }),
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || json?.status === "fail") throw new Error(`آپلود عکس در اینستاگرام ناموفق بود: ${json?.message ?? res.status}`);
    return uploadId;
  } finally { clearTimeout(t); }
}

async function uploadVideo(sessionid: string, bytes: Uint8Array): Promise<string> {
  const uploadId = String(Date.now());
  const name = `${uploadId}_0_${Math.floor(Math.random() * 1e9)}`;
  const params = {
    media_type: 2, upload_id: uploadId,
    upload_media_duration_ms: 30000, upload_media_height: 1920, upload_media_width: 1080,
  };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 180_000);
  try {
    const res = await fetch(`https://i.instagram.com/rupload_igvideo/${name}`, {
      method: "POST", signal: ctrl.signal, body: bytes as BodyInit,
      headers: headers(sessionid, {
        "content-type": "video/mp4",
        "x-entity-type": "video/mp4",
        "x-entity-name": name,
        "x-entity-length": String(bytes.length),
        "x-instagram-rupload-params": JSON.stringify(params),
        offset: "0",
      }),
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || json?.status === "fail") throw new Error(`آپلود ویدیو در اینستاگرام ناموفق بود: ${json?.message ?? res.status}`);
    return uploadId;
  } finally { clearTimeout(t); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Publish photo / reel / story through the web session. */
export async function igWebPublish(sessionid: string, input: {
  bytes: Uint8Array; kind: string; caption: string; format?: string;
}): Promise<SendResult> {
  try {
    if (input.kind !== "photo" && input.kind !== "video") {
      return { ok: false, error: "اینستاگرام پست متنی/صوتی ندارد — عکس یا ویدیو لازم است" };
    }
    const isVideo = input.kind === "video";
    const uploadId = isVideo ? await uploadVideo(sessionid, input.bytes) : await uploadPhoto(sessionid, input.bytes);
    if (isVideo) await sleep(6000); // let IG transcode before configure
    const body = new URLSearchParams({
      upload_id: uploadId,
      caption: input.caption.slice(0, 2200),
      source_type: "4",
      device_id: crypto.randomUUID(),
    });
    let path = "/api/v1/media/configure/";
    if (input.format === "story") {
      path = "/api/v1/media/configure_to_story/";
      body.delete("caption");
    } else if (isVideo) {
      path = "/api/v1/media/configure_to_clips/";
      body.set("clips_share_preview_to_feed", "1");
    }
    const r = await igFetch(sessionid, path, {
      method: "POST", body: body.toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      timeoutMs: 90_000,
    });
    return { ok: true, externalId: String(r.media?.id ?? r.media?.pk ?? uploadId) };
  } catch (e: any) {
    return { ok: false, error: e.message ?? "انتشار وب اینستاگرام ناموفق بود" };
  }
}

/* ---------- comments & DMs over the web session ---------- */
export async function igWebRecentMedia(sessionid: string, userId: string): Promise<any[]> {
  const r = await igFetch(sessionid, `/api/v1/feed/user/${userId}/?count=12`);
  return (r.items ?? []).map((m: any) => ({
    id: String(m.id), caption: m.caption?.text ?? "", media_type: m.media_type,
    permalink: m.code ? `https://www.instagram.com/p/${m.code}/` : "",
    like_count: m.like_count ?? 0, comments_count: m.comment_count ?? 0,
    timestamp: m.taken_at ? new Date(m.taken_at * 1000).toISOString() : "",
  }));
}
export async function igWebComments(sessionid: string, mediaId: string): Promise<any[]> {
  const r = await igFetch(sessionid, `/api/v1/media/${mediaId}/comments/?can_support_threading=true&permalink_enabled=false`);
  return (r.comments ?? []).map((c: any) => ({
    id: String(c.pk), text: c.text, username: c.user?.username,
    from: { id: String(c.user?.pk ?? "") }, timestamp: c.created_at,
  }));
}
export async function igWebReplyComment(sessionid: string, mediaId: string, commentId: string, text: string): Promise<any> {
  const body = new URLSearchParams({ comment_text: text, replied_to_comment_id: commentId });
  return igFetch(sessionid, `/api/v1/media/${mediaId}/comment/`, {
    method: "POST", body: body.toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
}
export async function igWebConversations(sessionid: string): Promise<any[]> {
  const r = await igFetch(sessionid, "/api/v1/direct_v2/inbox/?persistentBadging=true&folder=0&limit=30");
  return (r.inbox?.threads ?? []).map((t: any) => ({
    id: t.thread_id,
    participants: { data: (t.users ?? []).map((u: any) => ({ id: String(u.pk), username: u.username })) },
    messages: { data: [{ message: t.last_permanent_item?.text ?? "" }] },
  }));
}
export async function igWebSendDM(sessionid: string, igUserId: string, text: string): Promise<any> {
  const body = new URLSearchParams({
    recipient_users: JSON.stringify([[igUserId]]),
    action: "send_item", text,
    client_context: crypto.randomUUID().replace(/-/g, ""),
    device_id: crypto.randomUUID(),
  });
  return igFetch(sessionid, "/api/v1/direct_v2/threads/broadcast/text/", {
    method: "POST", body: body.toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
}

/** Username/password web login (convenience; may hit checkpoint/2FA).
 *  Returns the sessionid on success, or a 2FA challenge to complete. */
export async function igWebLogin(username: string, password: string): Promise<
  { sessionid: string } | { twoFactor: true; identifier: string; username: string }
> {
  const home = await fetch("https://www.instagram.com/accounts/login/", {
    headers: { "user-agent": UA },
  });
  const cookies = home.headers.get("set-cookie") ?? "";
  const csrf = cookies.match(/csrftoken=([^;]+)/)?.[1] ?? "";
  const mid = cookies.match(/mid=([^;]+)/)?.[1] ?? "";
  const body = new URLSearchParams({
    username,
    enc_password: `#PWD_INSTAGRAM_BROWSER:0:${Math.floor(Date.now() / 1000)}:${password}`,
    queryParams: "{}",
    optIntoOneTap: "false",
  });
  const res = await fetch("https://www.instagram.com/api/v1/web/accounts/login/ajax/", {
    method: "POST", body: body.toString(),
    headers: {
      "user-agent": UA, "x-ig-app-id": APP_ID, "x-requested-with": "XMLHttpRequest",
      "x-csrftoken": csrf, "content-type": "application/x-www-form-urlencoded",
      cookie: `csrftoken=${csrf}; mid=${mid}; ig_did=${crypto.randomUUID()}`,
      origin: "https://www.instagram.com", referer: "https://www.instagram.com/accounts/login/",
    },
  });
  const json: any = await res.json().catch(() => null);
  const setCookie = res.headers.get("set-cookie") ?? "";
  const sessionid = setCookie.match(/sessionid=([^;]+)/)?.[1];
  if (json?.authenticated && sessionid) return { sessionid: decodeURIComponent(sessionid) };
  if (json?.two_factor_required && json?.two_factor_info?.two_factor_identifier) {
    return { twoFactor: true, identifier: json.two_factor_info.two_factor_identifier, username };
  }
  if (json?.checkpoint_url || json?.message === "checkpoint_required") {
    throw new Error("اینستاگرام تأیید امنیتی می‌خواهد — یک بار در اپ اینستاگرام وارد شوید و «این من بودم» را بزنید، بعد دوباره تلاش کنید یا sessionid دستی بگیرید");
  }
  throw new Error(json?.message === "password"
    ? "رمز اینستاگرام اشتباه است"
    : `ورود وب ناموفق بود: ${json?.message ?? res.status} — روش sessionid دستی را امتحان کنید`);
}

export async function igWebLogin2FA(username: string, identifier: string, code: string): Promise<string> {
  const body = new URLSearchParams({
    username, verificationCode: code, identifier,
    queryParams: "{}", trustDevice: "true",
  });
  const res = await fetch("https://www.instagram.com/api/v1/web/accounts/login/ajax/two_factor/", {
    method: "POST", body: body.toString(),
    headers: {
      "user-agent": UA, "x-ig-app-id": APP_ID, "x-requested-with": "XMLHttpRequest",
      "content-type": "application/x-www-form-urlencoded",
      origin: "https://www.instagram.com", referer: "https://www.instagram.com/accounts/login/",
    },
  });
  const json: any = await res.json().catch(() => null);
  const sessionid = (res.headers.get("set-cookie") ?? "").match(/sessionid=([^;]+)/)?.[1];
  if (json?.authenticated && sessionid) return decodeURIComponent(sessionid);
  throw new Error(`کد تأیید پذیرفته نشد: ${json?.message ?? res.status}`);
}
