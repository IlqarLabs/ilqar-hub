// Meta Graph API — Instagram (Business/Creator) + Facebook Page.
// Official route only: the account must be Business/Creator linked to a
// Facebook Page, with a long-lived access token carrying
// instagram_basic, instagram_content_publish, instagram_manage_comments,
// instagram_manage_messages, pages_show_list, pages_manage_posts.
// In app Development mode these work for accounts with an app role
// (admin/developer/tester) without App Review; serving other people's
// accounts needs App Review — the panel says so honestly in the UI.
import type { SendResult } from "./platforms";

const GRAPH = "https://graph.facebook.com/v21.0";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface GraphError { message: string; code?: number }

async function graph(path: string, token: string, opts?: { method?: string; body?: Record<string, unknown>; timeoutMs?: number }): Promise<any> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? 30_000);
  try {
    const url = path.startsWith("http") ? path : `${GRAPH}${path}`;
    const res = await fetch(url, {
      method: opts?.method ?? "GET",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: opts?.body ? JSON.stringify(opts.body) : undefined,
      signal: ctrl.signal,
    });
    const json: any = await res.json().catch(() => null);
    if (!res.ok || json?.error) {
      const e = json?.error ?? {};
      const hint = e.code === 190 ? " (توکن منقضی یا نامعتبر است — توکن تازه بگیرید)"
        : e.code === 10 || e.code === 200 ? " (این دسترسی در توکن/اپ متا فعال نیست — مجوزها و App Review را چک کنید)"
        : e.code === 4 || e.code === 17 || e.code === 32 ? " (محدودیت نرخ متا — کمی بعد دوباره تلاش کنید)" : "";
      throw Object.assign(new Error(`متا: ${e.message ?? "HTTP " + res.status}${hint}`), { code: e.code });
    }
    return json;
  } finally { clearTimeout(t); }
}
export { graph as metaGraph };

/** Discover Facebook Pages + linked Instagram business accounts from a user token. */
export async function discoverMetaAccounts(token: string): Promise<any[]> {
  const pages = await graph("/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name,profile_picture_url,followers_count}&limit=50", token);
  return (pages.data ?? []).map((p: any) => ({
    pageId: p.id, pageName: p.name, pageToken: p.access_token ?? "",
    instagram: p.instagram_business_account ? {
      id: p.instagram_business_account.id,
      username: p.instagram_business_account.username,
      name: p.instagram_business_account.name,
      followers: p.instagram_business_account.followers_count,
    } : null,
  }));
}

export async function instagramProfile(token: string, igId: string): Promise<any> {
  return graph(`/${igId}?fields=id,username,name,biography,website,followers_count,follows_count,media_count,profile_picture_url`, token);
}

async function waitContainer(token: string, containerId: string): Promise<void> {
  for (let i = 0; i < 30; i++) {
    const s = await graph(`/${containerId}?fields=status_code,status`, token);
    if (s.status_code === "FINISHED") return;
    if (s.status_code === "ERROR" || s.status_code === "EXPIRED") {
      throw new Error(`متا پردازش رسانه را رد کرد: ${s.status ?? s.status_code}`);
    }
    await sleep(4000);
  }
  throw new Error("پردازش رسانه در متا طول کشید — چند دقیقه دیگر از تاریخچه تلاش مجدد بزنید");
}

/** Publish one photo / reel / story to Instagram from a public media URL. */
export async function instagramPublish(token: string, igId: string, input: {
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
      body.media_type = "REELS";
      body.video_url = input.mediaUrl;
      body.share_to_feed = true;
    } else {
      body.image_url = input.mediaUrl;
    }
    const container = await graph(`/${igId}/media`, token, { method: "POST", body });
    if (isVideo || input.format === "story") await waitContainer(token, container.id);
    const published = await graph(`/${igId}/media_publish`, token, { method: "POST", body: { creation_id: container.id } });
    return { ok: true, externalId: String(published.id ?? container.id) };
  } catch (e: any) {
    return { ok: false, error: e.message ?? "انتشار اینستاگرام ناموفق بود", retryable: e.code === 4 || e.code === 17 };
  }
}

/** Publish a carousel (2–10 photos/videos) to Instagram. */
export async function instagramCarousel(token: string, igId: string, items: { mediaUrl: string; kind: string }[], caption: string): Promise<SendResult> {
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
      method: "POST",
      body: { media_type: "CAROUSEL", children: children.join(","), caption: caption.slice(0, 2200) },
    });
    await waitContainer(token, container.id);
    const published = await graph(`/${igId}/media_publish`, token, { method: "POST", body: { creation_id: container.id } });
    return { ok: true, externalId: String(published.id ?? container.id) };
  } catch (e: any) {
    return { ok: false, error: e.message ?? "انتشار کاروسل ناموفق بود" };
  }
}

/** Publish to a Facebook Page: text/link, photo, or video. */
export async function facebookPublish(token: string, pageId: string, input: {
  mediaUrl?: string; kind: string; caption: string;
}): Promise<SendResult> {
  try {
    let res: any;
    if (input.kind === "photo" && input.mediaUrl) {
      res = await graph(`/${pageId}/photos`, token, { method: "POST", body: { url: input.mediaUrl, caption: input.caption } });
      return { ok: true, externalId: String(res.post_id ?? res.id ?? "") };
    }
    if (input.kind === "video" && input.mediaUrl) {
      res = await graph(`/${pageId}/videos`, token, { method: "POST", body: { file_url: input.mediaUrl, description: input.caption } });
      return { ok: true, externalId: String(res.id ?? "") };
    }
    res = await graph(`/${pageId}/feed`, token, { method: "POST", body: { message: input.caption } });
    return { ok: true, externalId: String(res.id ?? "") };
  } catch (e: any) {
    return { ok: false, error: e.message ?? "انتشار فیسبوک ناموفق بود" };
  }
}

/* ---------- comments ---------- */
export async function instagramRecentMedia(token: string, igId: string, limit = 12): Promise<any[]> {
  const r = await graph(`/${igId}/media?fields=id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count&limit=${limit}`, token);
  return r.data ?? [];
}
export async function instagramComments(token: string, mediaId: string): Promise<any[]> {
  const r = await graph(`/${mediaId}/comments?fields=id,text,username,timestamp,like_count,hidden,replies{id,text,username,timestamp}&limit=50`, token);
  return r.data ?? [];
}
export async function instagramReplyComment(token: string, commentId: string, message: string): Promise<any> {
  return graph(`/${commentId}/replies`, token, { method: "POST", body: { message } });
}
export async function instagramHideComment(token: string, commentId: string, hide: boolean): Promise<any> {
  return graph(`/${commentId}`, token, { method: "POST", body: { hide } });
}

/* ---------- direct messages ---------- */
export async function instagramConversations(token: string, igId: string): Promise<any[]> {
  const r = await graph(`/${igId}/conversations?platform=instagram&fields=id,updated_time,participants,messages.limit(1){id,message,from,created_time}&limit=30`, token);
  return r.data ?? [];
}
export async function instagramMessages(token: string, conversationId: string): Promise<any[]> {
  const r = await graph(`/${conversationId}?fields=messages.limit(50){id,message,from,to,created_time,attachments}`, token);
  return (r.messages?.data ?? []).reverse();
}
/** Send a DM. recipient: {id} for a user, {comment_id} for comment-to-DM private reply. */
export async function instagramSendDM(token: string, igId: string, recipient: Record<string, string>, message: Record<string, unknown>): Promise<any> {
  return graph(`/${igId}/messages`, token, { method: "POST", body: { recipient, message } });
}
export function dmText(text: string): Record<string, unknown> { return { text }; }
export function dmButtons(text: string, buttons: { title: string; url: string }[]): Record<string, unknown> {
  return {
    attachment: {
      type: "template",
      payload: {
        template_type: "generic",
        elements: [{
          title: text.slice(0, 80),
          buttons: buttons.slice(0, 3).map((b) => ({ type: "web_url", url: b.url, title: b.title.slice(0, 20) })),
        }],
      },
    },
  };
}
export function dmImage(url: string): Record<string, unknown> {
  return { attachment: { type: "image", payload: { url, is_reusable: true } } };
}
/** Follow gate: does this IG user follow the business account? */
export async function instagramFollowsUs(token: string, igScopedId: string): Promise<boolean | null> {
  try {
    const r = await graph(`/${igScopedId}?fields=is_user_follow_business`, token);
    return typeof r.is_user_follow_business === "boolean" ? r.is_user_follow_business : null;
  } catch { return null; }
}

/* ---------- insights ---------- */
export async function instagramInsights(token: string, igId: string): Promise<any> {
  const profile = await instagramProfile(token, igId);
  let metrics: any = {};
  try {
    const r = await graph(`/${igId}/insights?metric=reach,profile_views,website_clicks&period=day`, token);
    for (const m of r.data ?? []) metrics[m.name] = m.values?.[m.values.length - 1]?.value ?? null;
  } catch { /* insights permission may be absent; profile still returns */ }
  return { profile, metrics };
}
