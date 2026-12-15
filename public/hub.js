/* Ilqar Hub v3 — dashboard, Jalali calendar, queue, library, automation,
   analytics, content assistant. Publishing engine lives in index.html. */
(function () {
  const $ = (id) => document.getElementById(id);
  const faNum = (n) => Number(n || 0).toLocaleString("fa-IR");
  const faDate = (t) => new Date(t).toLocaleString("fa-IR", { dateStyle: "medium", timeStyle: "short" });
  const PL = { telegram: "تلگرام", bale: "بله", rubika: "روبیکا", eitaa: "ایتا", instagram: "اینستاگرام", facebook: "فیسبوک" };
  const PLI = { telegram: "ت", bale: "ب", rubika: "ر", eitaa: "ا", instagram: "◎", facebook: "f" };
  let dash = null, calCursor = new Date(), libraryItems = [], rules = [];

  window.toast = function (t) {
    const el = $("toast"); el.textContent = t; el.classList.add("show");
    setTimeout(() => el.classList.remove("show"), 3200);
  };

  /* ---------- navigation ---------- */
  const VIEW_OF = {
    "view-dashboard": "dashboard", composeCard: "compose", assistantCard: "compose",
    "view-calendar": "calendar", "view-queue": "queue", "view-library": "library", "view-instagram": "instagram",
    topSmartCard: "automation", smartCard: "automation", "view-automation": "automation",
    channelsCard: "channels", roadmapCard: "channels", "view-analytics": "analytics",
    historyCard: "history", adminsCard: "team", settingsCard: "settings", "view-settings": "settings",
  };
  const TITLES = { dashboard: "داشبورد", compose: "ساخت محتوا", calendar: "تقویم محتوایی", queue: "صف انتشار",
    library: "کتابخانه محتوا", automation: "اتوماسیون", instagram: "اینستاگرام هوشمند", channels: "کانال‌ها", analytics: "آمار و گزارش",
    history: "تاریخچه انتشار", team: "تیم و ادمین‌ها", settings: "تنظیمات" };
  window.showView = function (v) {
    document.querySelectorAll(".navitem").forEach((b) => b.classList.toggle("active", b.dataset.view === v));
    $("viewTitle").textContent = TITLES[v] || v;
    const isAdmin = window.meRole === "admin";
    for (const [id, view] of Object.entries(VIEW_OF)) {
      const el = $(id); if (!el) continue;
      let show = view === v;
      if (isAdmin && ["channels", "settings", "team"].includes(view)) show = false;
      if (id === "adminsCard" && window.meRole !== "owner") show = false;
      if (id === "topSmartCard" && isAdmin) show = false;
      el.style.display = show ? "" : "none";
    }
    if (v === "dashboard" || v === "analytics") loadDashboard();
    if (v === "calendar") loadCalendar();
    if (v === "queue") loadQueue();
    if (v === "library") loadLibrary();
    if (v === "automation") loadRules();
    if (v === "instagram") { loadIg(); loadFlows(); loadMedia(); }
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  window.hubOnAuth = function () {
    document.body.classList.remove("pre-auth");
    $("heroCard").style.display = "none";
    document.querySelectorAll(".navitem[data-owner]").forEach((b) => {
      b.style.display = window.meRole === "admin" ? "none" : "";
    });
    loadDashboard(); loadQueue();
    showView("dashboard");
  };

  /* ---------- composer extras ---------- */
  window.appendHubFields = function (fd) {
    const g = (id) => ($(id) ? $(id).value.trim() : "");
    if (g("postTags")) fd.append("tags", g("postTags"));
    if (g("postCampaign")) fd.append("campaign", g("postCampaign"));
    if (g("postRepeat")) fd.append("repeat_rule", g("postRepeat"));
    if (g("igFormat")) fd.append("ig_format", g("igFormat"));
    if (g("mediaPick")) fd.append("media_key", g("mediaPick"));
    const ad = g("postAutoDelete");
    if (ad) { const t = new Date(ad).getTime(); if (t > Date.now()) fd.append("auto_delete_at", String(t)); }
  };
  function charCount() {
    const t = $("text").value;
    $("charCount").textContent = faNum(t.length) + " نویسه" +
      (t.length > 1024 ? " — کپشن فایل در روبیکا/ایتا دو بخش می‌شود" : "") +
      (t.length > 4096 ? " — از سقف تلگرام (۴۰۹۶) بیشتر است!" : "");
  }

  /* ---------- dashboard + analytics ---------- */
  async function loadDashboard() {
    let r; try { r = await api("/api/dashboard"); } catch (e) { return; }
    if (!r.ok) return;
    dash = r;
    $("kpiTotal").textContent = faNum(r.total);
    $("kpiPublished").textContent = faNum(r.published);
    $("kpiScheduled").textContent = faNum(r.scheduled);
    $("kpiRate").textContent = faNum(r.successRate) + "٪";
    $("kpiLast7").textContent = "۷ روز اخیر: " + faNum(r.last7) + " پست";
    $("kpiUpcoming").textContent = "۷ روز آینده: " + faNum(r.upcomingCount) + " پست در صف";
    const qBadge = $("queueCount");
    if (r.scheduled > 0) { qBadge.style.display = ""; qBadge.textContent = faNum(r.scheduled); }
    else qBadge.style.display = "none";
    // chart
    const max = Math.max(1, ...r.series.map((s) => s.posts));
    $("chart").innerHTML = r.series.map((s) => {
      const d = new Date(s.day).toLocaleDateString("fa-IR", { day: "numeric", month: "numeric" });
      return `<div class="bar" title="${d} — ${faNum(s.posts)} پست، ${faNum(s.sent)} رسید، ${faNum(s.failed)} ناموفق">
        <div class="b" style="height:${Math.max(3, (s.posts / max) * 118)}px"></div><span>${d}</span></div>`;
    }).join("");
    // channel health
    const chMap = {}; (r.channels || []).forEach((c) => (chMap[c.platform] = c));
    $("channelHealth").innerHTML = Object.keys(PL).map((p) => {
      const c = chMap[p], st = r.platforms[p] || { sent: 0, failed: 0 };
      const tot = st.sent + st.failed, rate = tot ? Math.round((st.sent / tot) * 100) : 100;
      const connected = c && (c.token_hint || window.meRole === "admin");
      return `<div class="platrow"><div class="pdot p-${p}">${PLI[p]}</div>
        <div style="min-width:120px"><b>${PL[p]}</b><div class="muted">${esc(c?.name || "—")} ${esc(c?.address || "")}</div></div>
        <div class="meter"><i style="width:${rate}%"></i></div>
        <span class="muted">${faNum(st.sent)}✅ ${faNum(st.failed)}❌</span>
        <span class="health ${connected ? "ok" : "no"}">${connected ? "متصل" : "توکن ندارد"}</span></div>`;
    }).join("");
    $("upcomingList").innerHTML = (r.upcoming || []).length ? r.upcoming.map((p) =>
      `<div class="post"><b>${faDate(p.scheduled_at)}</b> ${p.repeat_rule ? `<span class="tagchip">تکرار: ${{ daily: "روزانه", weekly: "هفتگی", monthly: "ماهانه" }[p.repeat_rule]}</span>` : ""}
       ${p.campaign ? `<span class="tagchip">${esc(p.campaign)}</span>` : ""}
       <div>${esc((p.text || "").slice(0, 140))}</div></div>`).join("")
      : '<p class="muted">پستی در صف نیست. از «ساخت محتوا» زمان‌بندی کنید.</p>';
    $("failureList").innerHTML = (r.recentFailures || []).length ? r.recentFailures.map((f) =>
      `<div class="post"><span class="badge failed">${PL[f.platform] || f.platform}</span> <span class="muted">${faDate(f.updated_at)}</span>
       <div>${esc(f.text || "")}</div><div class="muted">${esc(f.error || "")}</div></div>`).join("")
      : '<p class="muted">خطای تازه‌ای نیست ✅</p>';
    // analytics view
    const a = $("analyticsBody");
    if (a) {
      const tags = {}, camps = {};
      (window.allPosts || []).forEach((p) => {
        (p.tags || "").split(/[,،]/).map((x) => x.trim()).filter(Boolean).forEach((t) => (tags[t] = (tags[t] || 0) + 1));
        if (p.campaign) camps[p.campaign] = (camps[p.campaign] || 0) + 1;
      });
      const top = (o) => Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, 8)
        .map(([k, v]) => `<span class="tagchip">${esc(k)} × ${faNum(v)}</span>`).join(" ") || '<span class="muted">هنوز داده‌ای نیست</span>';
      a.innerHTML = `
        <div class="kpis">
          <div class="kpi"><div class="n">${faNum(r.sent)}</div><div class="t">تحویل موفق</div></div>
          <div class="kpi"><div class="n">${faNum(r.failed)}</div><div class="t">تحویل ناموفق</div></div>
          <div class="kpi"><div class="n">${faNum(r.drafts)}</div><div class="t">پیش‌نویس</div></div>
          <div class="kpi"><div class="n">${faNum(r.successRate)}٪</div><div class="t">نرخ موفقیت کلی</div></div>
        </div>
        <div class="card"><h2>عملکرد هر کانال</h2>${$("channelHealth").innerHTML}</div>
        <div class="grid">
          <div class="card"><h2>برچسب‌های پرکاربرد</h2>${top(tags)}</div>
          <div class="card"><h2>کمپین‌ها</h2>${top(camps)}</div>
        </div>`;
    }
  }
  window.loadDashboard = loadDashboard;

  /* ---------- Jalali calendar ---------- */
  window.calMove = function (m) { calCursor.setMonth(calCursor.getMonth() + m); loadCalendar(); };
  async function loadCalendar() {
    const y = calCursor.getFullYear(), m = calCursor.getMonth();
    const from = new Date(y, m, 1).getTime(), to = new Date(y, m + 1, 1).getTime() - 1;
    $("calTitle").textContent = calCursor.toLocaleDateString("fa-IR", { month: "long", year: "numeric" });
    let posts = [];
    try { const r = await api(`/api/calendar?from=${from}&to=${to}`); posts = r.posts || []; } catch (e) {}
    const byDay = {};
    posts.forEach((p) => {
      const t = p.scheduled_at || p.created_at, d = new Date(t).getDate();
      (byDay[d] = byDay[d] || []).push({ ...p, t });
    });
    const firstDow = (new Date(y, m, 1).getDay() + 1) % 7; // Saturday-first
    const days = new Date(y, m + 1, 0).getDate(), today = new Date();
    let html = ["شنبه", "یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه"]
      .map((d) => `<div class="dow">${d}</div>`).join("");
    for (let i = 0; i < firstDow; i++) html += '<div class="day out"></div>';
    for (let d = 1; d <= days; d++) {
      const date = new Date(y, m, d);
      const jal = date.toLocaleDateString("fa-IR", { day: "numeric" });
      const evs = (byDay[d] || []).map((p) =>
        `<span class="ev ${p.status === "scheduled" ? "sched" : ""}" title="${esc(p.text || "")}">
         <span class="tm">${new Date(p.t).toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}</span>
         ${esc((p.text || p.kind || "").slice(0, 26))}</span>`).join("");
      const isToday = today.getDate() === d && today.getMonth() === m && today.getFullYear() === y;
      html += `<div class="day ${isToday ? "today" : ""} ${byDay[d] ? "has" : ""}"><div class="dn">${jal}</div>${evs}</div>`;
    }
    $("calGrid").innerHTML = html;
    $("calList").innerHTML = posts.length ? posts.map((p) =>
      `<div class="post"><b>${faDate(p.scheduled_at || p.created_at)}</b>
       <span class="badge ${p.status === "published" ? "sent" : ""}">${p.status === "scheduled" ? "⏰ در صف" : "منتشر شده"}</span>
       ${p.campaign ? `<span class="tagchip">${esc(p.campaign)}</span>` : ""}
       <div>${esc((p.text || "").slice(0, 160))}</div></div>`).join("")
      : '<p class="muted">این ماه پستی نیست.</p>';
  }

  /* ---------- queue ---------- */
  async function loadQueue() {
    let r; try { r = await api("/api/queue"); } catch (e) { return; }
    if (!r.ok) return;
    $("queueScheduled").innerHTML = (r.scheduled || []).length ? r.scheduled.map((p) =>
      `<div class="item"><b>⏰ ${faDate(p.scheduled_at)}</b>
       ${p.repeat_rule ? `<span class="tagchip">تکرار ${{ daily: "روزانه", weekly: "هفتگی", monthly: "ماهانه" }[p.repeat_rule]}</span>` : ""}
       ${p.campaign ? `<span class="tagchip">${esc(p.campaign)}</span>` : ""}
       <div>${esc((p.text || "").slice(0, 220))}</div>
       <div class="row" style="margin-top:8px">
         <button class="ghost small" onclick="reschedulePost('${p.id}')">جابه‌جایی زمان</button>
         <button class="ghost small" onclick="duplicatePost('${p.id}')">کپی به پیش‌نویس</button>
         <button class="danger small" onclick="deletePost('${p.id}');setTimeout(loadQueue,600)">حذف از صف</button>
       </div></div>`).join("")
      : '<p class="muted">صف خالی است.</p>';
    $("queueDrafts").innerHTML = (r.drafts || []).length ? r.drafts.map((p) =>
      `<div class="item"><span class="muted">${faDate(p.created_at)}</span>
       ${p.campaign ? `<span class="tagchip">${esc(p.campaign)}</span>` : ""}
       <div>${esc((p.text || "").slice(0, 220))}</div>
       <div class="row" style="margin-top:8px">
         <button class="ghost small" onclick="useQueueDraft('${p.id}')">ویرایش و انتشار</button>
         <button class="ghost small" onclick="reschedulePost('${p.id}')">زمان‌بندی</button>
         <button class="danger small" onclick="deleteDraft('${p.id}');setTimeout(loadQueue,600)">حذف</button>
       </div></div>`).join("")
      : '<p class="muted">پیش‌نویسی نیست.</p>';
    window._queueDrafts = Object.fromEntries((r.drafts || []).map((d) => [d.id, d.text]));
  }
  window.loadQueue = loadQueue;
  window.useQueueDraft = function (id) {
    $("text").value = (window._queueDrafts || {})[id] || ""; charCount(); showView("compose");
  };
  window.reschedulePost = async function (id) {
    const v = prompt("زمان جدید را وارد کنید (مثل 2026-12-20T19:00):");
    if (!v) return;
    const at = new Date(v).getTime();
    if (!at || at <= Date.now()) { toast("زمان باید در آینده باشد"); return; }
    const r = await api("/api/posts/reschedule", { method: "POST", body: JSON.stringify({ post_id: id, scheduled_at: at }) });
    toast(r.ok ? "زمان‌بندی به‌روز شد ✅" : "❌ " + (r.error || "ناموفق"));
    loadQueue(); loadDashboard();
  };
  window.duplicatePost = async function (id) {
    const r = await api("/api/posts/duplicate", { method: "POST", body: JSON.stringify({ post_id: id }) });
    toast(r.ok ? "کپی در پیش‌نویس‌ها ذخیره شد ✅" : "❌ " + (r.error || "ناموفق"));
    loadQueue(); if (window.loadDrafts) loadDrafts();
  };

  /* ---------- library ---------- */
  async function loadLibrary() {
    let r; try { r = await api("/api/library"); } catch (e) { return; }
    libraryItems = r.items || [];
    renderLibrary();
  }
  window.renderLibrary = function () {
    const q = ($("libSearch")?.value || "").trim();
    const items = libraryItems.filter((i) => !q || (i.title + i.body + i.tags).includes(q));
    const kindFa = { caption: "کپشن آماده", media: "رسانه", link: "لینک", idea: "ایده محتوا" };
    $("libraryList").innerHTML = items.length ? items.map((i) =>
      `<div class="item"><b>${esc(i.title)}</b> <span class="tagchip">${kindFa[i.kind] || i.kind}</span>
       ${(i.tags || "").split(/[,،]/).map((t) => t.trim()).filter(Boolean).map((t) => `<span class="tagchip">${esc(t)}</span>`).join("")}
       <div style="white-space:pre-wrap">${esc((i.body || "").slice(0, 300))}</div>
       ${i.url ? `<div dir="ltr" style="text-align:left"><a href="${esc(i.url)}" target="_blank" rel="noopener">${esc(i.url)}</a></div>` : ""}
       <div class="row" style="margin-top:8px">
         <button class="ghost small" onclick="useLibrary('${i.id}')">استفاده در پست</button>
         <button class="danger small" onclick="deleteLibrary('${i.id}')">حذف</button>
       </div></div>`).join("")
      : '<p class="muted">کتابخانه خالی است — کپشن‌های آماده، ایده‌ها و لینک‌های پرکاربرد را اینجا نگه دارید.</p>';
  };
  window.addLibrary = async function () {
    const r = await api("/api/library", { method: "POST", body: JSON.stringify({
      title: $("libTitle").value, kind: $("libKind").value, body: $("libBody").value,
      url: $("libUrl").value, tags: $("libTags").value }) });
    if (r.ok) { toast("به کتابخانه اضافه شد ✅"); ["libTitle", "libBody", "libUrl", "libTags"].forEach((id) => ($(id).value = "")); loadLibrary(); }
    else toast("❌ " + (r.error || "ناموفق"));
  };
  window.useLibrary = function (id) {
    const i = libraryItems.find((x) => x.id === id); if (!i) return;
    $("text").value = i.body || i.title; charCount(); showView("compose"); toast("در ویرایشگر گذاشته شد");
  };
  window.deleteLibrary = async function (id) {
    if (!confirm("حذف شود؟")) return;
    await api("/api/library?id=" + encodeURIComponent(id), { method: "DELETE" }); loadLibrary();
  };

  /* ---------- automation rules ---------- */
  async function loadRules() {
    let r; try { r = await api("/api/rules"); } catch (e) { return; }
    rules = r.rules || [];
    $("rulesList").innerHTML = rules.length ? rules.map((x) =>
      `<div class="item"><div class="row" style="justify-content:space-between">
         <b>${esc(x.name)}</b>
         <label class="switch"><input type="checkbox" ${x.enabled ? "checked" : ""} onchange="toggleRule('${x.id}',this.checked)"><i></i></label>
       </div>
       <div class="muted">اگر متن پست شامل «${esc(x.keyword)}» باشد، این متن خودکار به انتهای پست اضافه می‌شود:</div>
       <div style="white-space:pre-wrap">${esc(x.response_text)}</div>
       <div class="row" style="margin-top:8px"><button class="danger small" onclick="deleteRule('${x.id}')">حذف قانون</button></div>
       </div>`).join("")
      : '<p class="muted">هنوز قانونی نیست. مثال: کلمه «مناجات» ← هشتگ‌ها و لینک کانال خودکار اضافه شوند.</p>';
  }
  window.addRule = async function () {
    const r = await api("/api/rules", { method: "POST", body: JSON.stringify({
      name: $("ruleName").value, keyword: $("ruleKeyword").value, response_text: $("ruleText").value }) });
    if (r.ok) { toast("قانون اتوماسیون ساخته شد ✅"); ["ruleName", "ruleKeyword", "ruleText"].forEach((id) => ($(id).value = "")); loadRules(); }
    else toast("❌ " + (r.error || "ناموفق"));
  };
  window.toggleRule = async function (id, on) {
    await api("/api/rules", { method: "POST", body: JSON.stringify({ id, enabled: on }) });
    toast(on ? "قانون روشن شد" : "قانون خاموش شد");
  };
  window.deleteRule = async function (id) {
    if (!confirm("قانون حذف شود؟")) return;
    await api("/api/rules?id=" + encodeURIComponent(id), { method: "DELETE" }); loadRules();
  };

  /* ---------- content assistant (offline, honest) ---------- */
  const TAGMAP = { مناجات: "#مناجات #دعا #ذکر", ذکر: "#ذکر #استغفار #آرامش", قرآن: "#قرآن #تلاوت #تدبر",
    حدیث: "#حدیث #اهل_بیت", امام: "#امام_علی #نهج_البلاغه", مثنوی: "#مثنوی #مولانا #عرفان",
    مدیتیشن: "#مدیتیشن #آگاهی #خودشناسی", ریکی: "#ریکی #شفا #انرژی", کتاب: "#کتابخوانی #معرفی_کتاب",
    موسیقی: "#موسیقی #آهنگ", ویدیو: "#ویدیو #تماشا", فروش: "#خرید #فروشگاه", دوره: "#آموزش #دوره" };
  window.suggestHashtags = function () {
    const t = $("text").value;
    const found = new Set(["#اینلایت"]);
    for (const [k, v] of Object.entries(TAGMAP)) if (t.includes(k)) v.split(" ").forEach((x) => found.add(x));
    const words = t.replace(/[#@]/g, " ").split(/\s+/).filter((w) => w.length > 4).slice(0, 4);
    words.forEach((w) => found.add("#" + w.replace(/[^\p{L}\p{N}_]/gu, "")));
    const tags = [...found].filter((x) => x.length > 1).join(" ");
    $("assistantOut").innerHTML = `<div class="item"><b>هشتگ‌های پیشنهادی</b><div>${esc(tags)}</div>
      <button class="ghost small" onclick="appendToPost(${JSON.stringify(tags)})">افزودن به انتهای پست</button></div>`;
  };
  window.appendToPost = function (t) {
    $("text").value = $("text").value.replace(/\s+$/, "") + "\n\n" + t; charCount(); toast("اضافه شد ✅");
  };
  window.captionIdeas = function () {
    const topic = ($("text").value.trim().split("\n")[0] || "این محتوا").slice(0, 60);
    const ideas = [
      `✨ ${topic}\n\nگاهی یک جمله، مسیر یک عمر را عوض می‌کند…\nنظر شما چیست؟ در کامنت‌ها بنویسید 👇`,
      `🌿 ${topic}\n\nبرای کسی بفرستید که امروز به شنیدنش نیاز دارد 🤲`,
      `📖 ${topic}\n\nذخیره کنید تا بعداً دوباره بخوانید و برای دوستانتان بفرستید.`,
    ];
    $("assistantOut").innerHTML = ideas.map((x, i) =>
      `<div class="item"><b>پیشنهاد ${faNum(i + 1)}</b><div style="white-space:pre-wrap">${esc(x)}</div>
       <button class="ghost small" onclick="setPostText(${JSON.stringify(x)})">استفاده از این کپشن</button></div>`).join("");
  };
  window.setPostText = function (t) { $("text").value = t; charCount(); toast("کپشن گذاشته شد ✅"); };
  window.bestTime = function () {
    $("assistantOut").innerHTML = `<div class="item"><b>بهترین زمان‌های انتشار (پیشنهاد عمومی مخاطب فارسی‌زبان)</b>
      <div>🌅 ۷ تا ۹ صبح — شروع روز و ذکر صبحگاهی<br>🕐 ۱۳ تا ۱۴ — استراحت ظهر<br>
      🌙 ۲۰ تا ۲۳ — اوج حضور شبانه (بهترین برای مناجات و محتوای معنوی)</div>
      <div class="muted">از «تقویم محتوایی» ببینید کدام روزها خالی‌اند و صف را متعادل کنید.</div></div>`;
  };

  /* ---------- theme / logout / install ---------- */
  window.toggleTheme = function () {
    document.body.classList.toggle("light");
    localStorage.setItem("hub-theme", document.body.classList.contains("light") ? "light" : "dark");
  };
  if (localStorage.getItem("hub-theme") === "light") document.body.classList.add("light");
  window.logout = async function () {
    await api("/api/logout", { method: "POST", body: "{}" });
    location.reload();
  };
  let installPrompt = null;
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installPrompt = e; $("installBtn").style.display = ""; });
  window.installApp = async function () { if (installPrompt) { installPrompt.prompt(); await installPrompt.userChoice; installPrompt = null; } };
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});

  document.addEventListener("DOMContentLoaded", () => {
    const t = $("text"); if (t) t.addEventListener("input", charCount);
  });

  /* ---------- Instagram smart ---------- */
  const escH = (x) => String(x ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  window.igAcct = function () { const el = $("igAccount"); return el && el.value ? "?account=" + encodeURIComponent(el.value) : ""; };
  window.loadIg = async function () {
    $("webhookUrl").textContent = location.origin + "/webhook/meta";
    try {
      const ch = await api("/api/channels");
      const igs = (ch.channels || []).filter((c) => c.platform === "instagram");
      const sel = $("igAccount");
      if (sel) {
        const cur = sel.value;
        sel.innerHTML = igs.map((c) => `<option value="${escH(c.id)}">${escH(c.name)} (${escH(c.address)})</option>`).join("");
        if (cur) sel.value = cur;
      }
    } catch (e) {}
    const r = await api("/api/instagram/insights" + igAcct());
    if (!r.ok) { $("igProfile").innerHTML = `<p class="muted">⚠️ ${escH(r.error)}</p>`; return; }
    const p = r.profile || {}, m = r.metrics || {};
    $("igProfile").innerHTML = `<div class="row" style="align-items:center;gap:14px">
      ${p.profile_picture_url ? `<img src="${escH(p.profile_picture_url)}" style="width:56px;height:56px;border-radius:50%">` : ""}
      <div><b dir="ltr">@${escH(p.username || "")}</b><div class="muted">${escH(p.name || "")}</div></div></div>
      <div class="grid" style="margin-top:12px">
        <div class="stat"><b>${faNum(p.followers_count)}</b><span>فالوئر</span></div>
        <div class="stat"><b>${faNum(p.media_count)}</b><span>پست</span></div>
        <div class="stat"><b>${m.reach != null ? faNum(m.reach) : "—"}</b><span>دسترسی امروز</span></div>
        <div class="stat"><b>${m.profile_views != null ? faNum(m.profile_views) : "—"}</b><span>بازدید پروفایل</span></div>
      </div>`;
  };
  window.loadIgComments = async function () {
    $("igBody").innerHTML = "<p class='muted'>در حال گرفتن کامنت‌ها…</p>";
    const r = await api("/api/instagram/comments" + igAcct());
    if (!r.ok) { $("igBody").innerHTML = `<p class="muted">⚠️ ${escH(r.error)}</p>`; return; }
    $("igBody").innerHTML = (r.items || []).map(({ post, comments }) => `
      <div class="card" style="margin-bottom:10px">
        <p class="muted">${escH((post.caption || "").slice(0, 90))} — ❤️ ${faNum(post.like_count)} — 💬 ${faNum(post.comments_count)}
        ${post.permalink ? `<a href="${escH(post.permalink)}" target="_blank">مشاهده</a>` : ""}</p>
        ${(comments || []).map((c) => `<div style="border-top:1px solid var(--border);padding:8px 0">
          <b dir="ltr">@${escH(c.username || "")}</b> ${escH(c.text)}
          <div class="row" style="margin-top:6px">
            <input id="cr-${c.id}" placeholder="پاسخ…" style="flex:1">
            <button class="small" onclick="replyComment('${c.id}', '${post.id}')">پاسخ</button>
            <button class="ghost small" onclick="hideComment('${c.id}', ${c.hidden ? "false" : "true"})">${c.hidden ? "نمایش" : "مخفی"}</button>
          </div></div>`).join("") || "<p class='muted'>کامنتی نیست</p>"}
      </div>`).join("") || "<p class='muted'>پستی پیدا نشد</p>";
  };
  window.replyComment = async function (id, mediaId) {
    const message = $("cr-" + id).value.trim(); if (!message) return;
    const r = await api("/api/instagram/comment-reply" + igAcct(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ comment_id: id, message, media_id: mediaId }) });
    toast(r.ok ? "پاسخ ثبت شد ✅" : "❌ " + r.error); if (r.ok) loadIgComments();
  };
  window.hideComment = async function (id, hide) {
    const r = await api("/api/instagram/comment-reply" + igAcct(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ comment_id: id, hide }) });
    toast(r.ok ? "انجام شد ✅" : "❌ " + r.error); if (r.ok) loadIgComments();
  };
  window.loadIgDms = async function () {
    $("igBody").innerHTML = "<p class='muted'>در حال گرفتن دایرکت‌ها…</p>";
    const r = await api("/api/instagram/conversations" + igAcct());
    if (!r.ok) { $("igBody").innerHTML = `<p class="muted">⚠️ ${escH(r.error)}</p>`; return; }
    $("igBody").innerHTML = (r.conversations || []).map((c) => {
      const who = (c.participants?.data || []).map((x) => x.username || x.name).filter(Boolean).join("، ");
      const last = c.messages?.data?.[0];
      return `<div style="border-top:1px solid var(--border);padding:10px 0">
        <b>${escH(who)}</b> <span class="muted">${escH(last?.message || "")}</span>
        <div class="row" style="margin-top:6px">
          <input id="dm-${c.id}" placeholder="پاسخ دایرکت…" style="flex:1">
          <button class="small" onclick="sendDm('${c.id}')">ارسال</button>
        </div></div>`;
    }).join("") || "<p class='muted'>گفتگویی نیست</p>";
    window._dmConvs = r.conversations || [];
  };
  window.sendDm = async function (convId) {
    const text = $("dm-" + convId).value.trim(); if (!text) return;
    const conv = (window._dmConvs || []).find((c) => c.id === convId);
    const other = (conv?.participants?.data || []).find((x) => x.id && x.username);
    const target = other?.id || (conv?.participants?.data || [])[0]?.id;
    const r = await api("/api/instagram/dm" + igAcct(), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ig_user_id: target, text }) });
    toast(r.ok ? "فرستاده شد ✅" : "❌ " + r.error);
  };
  const TRIGGER_FA = { dm_keyword: "کلمه در دایرکت", comment_keyword: "کلمه در کامنت", welcome: "خوشامد", story_reply: "پاسخ استوری" };
  window.loadFlows = async function () {
    const r = await api("/api/flows");
    const flows = r.flows || [];
    $("flowsList").innerHTML = flows.length ? flows.map((f) => `
      <div class="row" style="justify-content:space-between;border-top:1px solid var(--border);padding:10px 0">
        <div><b>${escH(f.name)}</b> <span class="badge">${TRIGGER_FA[f.trigger_type] || f.trigger_type}</span>
        ${f.keyword ? `<span class="badge">«${escH(f.keyword)}»</span>` : ""}
        ${f.follow_gate ? `<span class="badge">شرط فالو</span>` : ""}
        <div class="muted">${escH((f.response_text || "").slice(0, 100))} — اجرا: ${faNum(f.hits)} بار</div></div>
        <div class="row">
          <button class="ghost small" onclick="toggleFlow('${f.id}', ${f.enabled ? "false" : "true"})">${f.enabled ? "خاموش" : "روشن"}</button>
          <button class="ghost small" onclick="deleteFlow('${f.id}')">حذف</button>
        </div></div>`).join("") : "<p class='muted'>هنوز سناریویی نساخته‌اید.</p>";
  };
  window.addFlow = async function () {
    const body = {
      name: $("flowName").value.trim(), trigger_type: $("flowTrigger").value,
      keyword: $("flowKeyword").value.trim(), action: $("flowAction").value,
      response_text: $("flowText").value.trim(), button_title: $("flowBtn").value.trim(),
      response_url: $("flowUrl").value.trim(), image_url: $("flowImg").value.trim(),
      reminder_hours: Number($("flowReminder").value) || 0, follow_gate: $("flowGate").checked,
    };
    if (!body.response_text && body.action !== "form") { toast("متن پاسخ را بنویسید"); return; }
    const r = await api("/api/flows", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    toast(r.ok ? "سناریو ساخته شد ✅" : "❌ " + r.error); if (r.ok) loadFlows();
  };
  window.toggleFlow = async function (id, enabled) {
    await api("/api/flows", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, enabled }) });
    loadFlows();
  };
  window.deleteFlow = async function (id) {
    if (!confirm("این سناریو حذف شود؟")) return;
    await api("/api/flows?id=" + encodeURIComponent(id), { method: "DELETE" }); loadFlows();
  };
  window.loadLeads = async function () {
    const r = await api("/api/leads");
    const leads = r.leads || [];
    $("igBody").innerHTML = `<div class="row"><b>لیدهای گرفته‌شده: ${faNum(leads.length)}</b>
      <button class="ghost small" onclick="window.open('/api/leads?format=csv','_blank')">خروجی CSV</button></div>` +
      (leads.map((l) => `<div style="border-top:1px solid var(--border);padding:8px 0">
        <b dir="ltr">@${escH(l.username || "")}</b> — <span dir="ltr">${escH(l.data)}</span>
        <span class="muted">${faDate(l.created_at)}</span></div>`).join("") || "<p class='muted'>هنوز لیدی ثبت نشده — سناریوی فرم بسازید.</p>");
  };
  window.discoverMeta = async function () {
    const token = $("metaToken").value.trim();
    if (!token) { $("metaMsg").textContent = "توکن را وارد کنید"; return; }
    $("metaMsg").textContent = "در حال پیدا کردن پیج و اینستاگرام…";
    const r = await api("/api/meta/discover", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
    if (!r.ok) { $("metaMsg").textContent = "❌ " + r.error; return; }
    const accounts = r.accounts || [];
    if (!accounts.length) { $("metaMsg").textContent = "❌ پیجی با این توکن پیدا نشد"; return; }
    const connected = [];
    for (const acc of accounts) {
      const c = await api("/api/meta/connect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        token, page_id: acc.pageId, page_name: acc.pageName, page_token: acc.pageToken,
        instagram_id: acc.instagram?.id, instagram_name: acc.instagram?.username,
      }) });
      if (c.ok) connected.push(acc.pageName + (acc.instagram ? " ← @" + acc.instagram.username : ""));
    }
    $("metaMsg").textContent = connected.length
      ? `✅ ${connected.length} حساب وصل شد: ` + connected.join(" | ")
      : "❌ اتصال ناموفق بود";
    if (connected.length) { loadIg(); if (window.loadChannels) loadChannels(); }
  };
  window.saveMetaSettings = async function () {
    const r = await api("/api/meta/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      verify_token: $("metaVerify").value.trim(), app_secret: $("metaSecret").value.trim(), ig_poll: $("igPoll").checked,
    }) });
    toast(r.ok ? "تنظیمات متا ذخیره شد ✅" : "❌ " + r.error);
  };
  window.loadMedia = async function () {
    const r = await api("/api/media");
    const items = r.items || [];
    $("mediaList").innerHTML = items.length ? items.map((m) => `
      <div class="row" style="justify-content:space-between;border-top:1px solid var(--border);padding:8px 0">
        <span>${m.kind === "photo" ? "🖼️" : m.kind === "video" ? "🎬" : "🎵"} ${escH(m.name)} <span class="muted">${(m.size / 1048576).toFixed(1)} مگ</span></span>
        <span class="row"><a href="${escH(m.url)}" target="_blank">مشاهده</a>
        <button class="ghost small" onclick="deleteMedia('${m.id}')">حذف</button></span></div>`).join("")
      : "<p class='muted'>کتابخانه خالی است.</p>";
    const pick = $("mediaPick");
    if (pick) pick.innerHTML = '<option value="">— بدون انتخاب —</option>' +
      items.map((m) => `<option value="${escH(m.kv_key)}">${escH(m.name)}</option>`).join("");
  };
  window.uploadMedia = async function () {
    const f = $("mediaFile").files[0]; if (!f) { toast("فایل انتخاب کنید"); return; }
    const fd = new FormData(); fd.append("file", f);
    const r = await api("/api/media", { method: "POST", body: fd });
    toast(r.ok ? "آپلود شد ✅" : "❌ " + r.error); if (r.ok) loadMedia();
  };
  window.deleteMedia = async function (id) {
    if (!confirm("این فایل حذف شود؟")) return;
    await api("/api/media?id=" + encodeURIComponent(id), { method: "DELETE" }); loadMedia();
  };

  window.connectIgWeb = async function () {
    const sessionid = $("igSession").value.trim();
    if (!sessionid) { $("igWebMsg").textContent = "sessionid را وارد کنید"; return; }
    $("igWebMsg").textContent = "در حال بررسی نشست و اتصال…";
    const r = await api("/api/instagram/web-connect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionid }) });
    $("igWebMsg").textContent = r.ok ? `✅ وصل شد: @${r.username}` : "❌ " + r.error;
    if (r.ok) { $("igSession").value = ""; loadIg(); if (window.loadChannels) loadChannels(); }
  };
  window.saveIgPoll = async function () {
    const r = await api("/api/meta/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ig_poll: $("igPollWeb").checked }) });
    toast(r.ok ? "ذخیره شد ✅" : "❌ " + r.error);
  };

  window.loginIgWeb = async function () {
    const username = $("igWebUser").value.trim();
    const password = $("igWebPass").value;
    const code = $("igWebCode").value.trim();
    if (!username || (!password && !code)) { $("igWebMsg").textContent = "نام کاربری و رمز را وارد کنید"; return; }
    $("igWebMsg").textContent = "در حال ورود به اینستاگرام…";
    const r = await api("/api/instagram/web-login", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password, code: code || undefined, identifier: window._ig2fa || undefined }) });
    if (r.need_code) {
      window._ig2fa = r.identifier;
      $("igWebMsg").textContent = "📩 کد تأیید دومرحله‌ای را در کادر کد وارد و دوباره دکمه را بزنید.";
      return;
    }
    $("igWebMsg").textContent = r.ok ? `✅ وصل شد: @${r.username}` : "❌ " + r.error;
    if (r.ok) { $("igWebPass").value = ""; $("igWebCode").value = ""; window._ig2fa = null; loadIg(); if (window.loadChannels) loadChannels(); }
  };

  window.igOAuth = async function () {
    const r = await api("/api/instagram/oauth-url");
    if (!r.ok) { $("igOAuthMsg").textContent = "⚠️ " + r.error + " — بخش «تنظیم یک‌باره اپ» را باز کنید."; return; }
    location.href = r.url;
  };
  window.saveIgApp = async function () {
    const r = await api("/api/instagram/app", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: $("igAppId").value.trim(), app_secret: $("igAppSecret").value.trim() }) });
    toast(r.ok ? "اپ ذخیره شد ✅ حالا دکمه ورود با اینستاگرام را بزنید" : "❌ " + r.error);
  };
  (function () {
    const el = document.getElementById("igRedirectUri");
    if (el) el.textContent = location.origin + "/oauth/instagram/callback";
    const q = new URLSearchParams(location.search);
    if (q.get("ig_connected")) {
      setTimeout(() => toast("✅ اینستاگرام وصل شد: @" + q.get("ig_connected")), 600);
      history.replaceState({}, "", location.pathname);
    }
  })();
})();
