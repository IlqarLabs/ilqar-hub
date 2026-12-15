// Instagram Login API (official, no Facebook Page): the NovinHub-style
// flow — click "ورود با اینستاگرام", Instagram shows its permission
// screen in the user's own browser, approve, account connects.
// Host is graph.instagram.com (not graph.facebook.com).
import type { SendResult } from "./platforms";

const GRAPH = "https://graph.instagram.com/v21.0";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function graph(path: string, token: string, opts?: { method?: string; body?: Record<string, unknown> }): Promise<any> {
  const res = await fetch(`${GRAPH}${path}`, {
    method: opts?.method ?? "GET",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: opts?.body ? JSON.stringify(opts.body) : undefined,
  });
  const json: any = await res.json().catch(() => null);
  if (!res.ok || json?.error) {
    throw new Error(`اینستاگرام: ${json?.error?.message ?? "HTTP " + res.status}`);
  }
  return json;
}

export const IG_LOGIN_SCOPES = [
  "instagram_business_basic",
  "instagram_business_content_publish",
  "instagram_business_manage_messages",
  "instagram_business_manage_comments",
].join(",");

export function igAuthorizeUrl(appId: string, redirectUri: string, state: string): string {
  const q = new URLSearchParams({
    client_id: appId, redirect_uri: redirectUri, response_type: "code",
    scope: IG_LOGIN_SCOPES, state,
  });
  return `https://www.instagram.com/oauth/authorize?${q}`;
}

/** Exchange OAuth code -> short token -> long-lived (60d) token + profile. */
export async function igExchangeCode(appId: string, appSecret: string, redirectUri: string, code: string):
  Promise<{ token: string; userId: string; username: string }> {
  const body = new URLSearchParams({
    client_id: appId, client_secret: appSecret,
    grant_type: "authorization_code", redirect_uri: redirectUri, code,
  });
  const res = await fetch("https://api.instagram.com/oauth/access_token", {
    method: "POST", body: body.toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json?.access_token) {
    throw new Error(`تبادل کد اینستاگرام ناموفق بود: ${json?.error_message ?? json?.error?.message ?? res.status}`);
  }
  const longRes = await fetch(
    `https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(appSecret)}&access_token=${encodeURIComponent(json.access_token)}`);
  const longJson: any = await longRes.json().catch(() => null);
  const token = longJson?.access_token ?? json.access_token;
  const me = await graph("/me?fields=user_id,username,name,profile_picture_url,followers_count,media_count", token);
  return { token, userId: String(me.user_id ?? json.user_id), username: me.username };
}

export async function igLoginProfile(token: string): Promise<any> {
  return graph("/me?fields=user_id,username,name,biography,website,profile_picture_url,followers_count,follows_count,media_count", token);
}

async function waitContainer(token: string, id: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const s = await graph(`/${id}?fields=status_code,status`, token);
    if (s.status_code === "FINISHED") return;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") throw new Error(`اینستاگرام پردازش رسانه را رد کرد: ${s.status ?? s.status_code}`);
    await sleep(4000);
  }
  throw new Error("پردازش رسانه در اینستاگرام طول کشید");
}

export async function igLoginPublish(token: string, igId: string, input: {
  mediaUrl: string; kind: string; caption: string; format?: string;
}): Promise<SendResult> {
  try {
    const isVideo = input.kind === "video";
    const body: Record<string, unknown> = { caption: input.caption.slice(0, 2200) };
    if (input.format === "story") {
      body.media_type = "STORIES";
      if (isVideo) body.video_url = input.mediaUrl; else body.image_url = input.mediaUrl;
      delete body.caption;
    } else if (isVideo) {
      body.media_type = "REELS"; body.video_url = input.mediaUrl; body.share_to_feed = true;
    } else body.image_url = input.mediaUrl;
    const container = await graph(`/${igId}/media`, token, { method: "POST", body });
    if (isVideo || input.format === "story") await waitContainer(token, container.id);
    const published = await graph(`/${igId}/media_publish`, token, { method: "POST", body: { creation_id: container.id } });
    return { ok: true, externalId: String(published.id ?? container.id) };
  } catch (e: any) {
    return { ok: false, error: e.message ?? "انتشار اینستاگرام ناموفق بود" };
  }
}

export async function igLoginCarousel(token: string, igId: string, items: { mediaUrl: string; kind: string }[], caption: string): Promise<SendResult> {
  try {
    const children: string[] = [];
    for (const item of items.slice(0, 10)) {
      const body: Record<string, unknown> = { is_carousel_item: true };
      if (item.kind === "video") { body.media_type = "VIDEO"; body.video_url = item.mediaUrl; }
      else body.image_url = item.mediaUrl;
      const c = await graph(`/${igId}/media`, token, { method: "POST", body });
      if (item.kind === "video") await waitContainer(token, c.id);
      children.push(c.id);
    }
    const container = await graph(`/${igId}/media`, token, {
      method: "POST", body: { media_type: "CAROUSEL", children: children.join(","), caption: caption.slice(0, 2200) },
    });
    await waitContainer(token, container.id);
    const published = await graph(`/${igId}/media_publish`, token, { method: "POST", body: { creation_id: container.id } });
    return { ok: true, externalId: String(published.id ?? container.id) };
  } catch (e: any) {
    return { ok: false, error: e.message ?? "انتشار کاروسل ناموفق بود" };
  }
}

export async function igLoginRecentMedia(token: string, igId: string): Promise<any[]> {
  const r = await graph(`/${igId}/media?fields=id,caption,media_type,permalink,timestamp,like_count,comments_count&limit=12`, token);
  return r.data ?? [];
}
export async function igLoginComments(token: string, mediaId: string): Promise<any[]> {
  const r = await graph(`/${mediaId}/comments?fields=id,text,username,timestamp,from&limit=50`, token);
  return r.data ?? [];
}
export async function igLoginReplyComment(token: string, commentId: string, message: string): Promise<any> {
  return graph(`/${commentId}/replies`, token, { method: "POST", body: { message } });
}
export async function igLoginConversations(token: string): Promise<any[]> {
  const r = await graph(`/me/conversations?platform=instagram&fields=id,updated_time,participants,messages.limit(1){id,message,from,created_time}&limit=30`, token);
  return r.data ?? [];
}
export async function igLoginSendDM(token: string, igUserId: string, text: string): Promise<any> {
  return graph(`/me/messages`, token, {
    method: "POST", body: { recipient: { id: igUserId }, message: { text } },
  });
}
