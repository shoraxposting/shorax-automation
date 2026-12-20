// Publishes due Facebook posts from the Supabase "posts" table.
// Runs inside GitHub Actions (Node 20+, uses built-in fetch, no npm packages).

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const GRAPH = "https://graph.facebook.com/v21.0";

// Maps the account label used in scheduler.html to its Page ID and token (GitHub Secrets)
const FB_PAGES = {
  "FB: ShoraX": {
    id: process.env.FB_PAGE_ID_SHORAX,
    token: process.env.FB_TOKEN_SHORAX,
  },
  "FB: ShoraX Tap Cleaner": {
    id: process.env.FB_PAGE_ID_SHORAX_TAP,
    token: process.env.FB_TOKEN_SHORAX_TAP,
  },
};

async function sb(path, options = {}) {
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...options,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${res.status}: ${text}`);
  return text ? JSON.parse(text) : null;
}

function updatePost(id, fields) {
  return sb(`posts?id=eq.${id}`, {
    method: "PATCH",
    body: JSON.stringify(fields),
    headers: { Prefer: "return=minimal" },
  });
}

async function postVideoToFacebook(page, videoUrl, title, caption) {
  const params = new URLSearchParams({
    file_url: videoUrl,
    description: caption || "",
    access_token: page.token,
  });
  if (title) params.set("title", title);

  const res = await fetch(`${GRAPH}/${page.id}/videos`, {
    method: "POST",
    body: params,
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error?.message || `HTTP ${res.status}`);
  }
  return data.id;
}

async function main() {
  if (!SB_URL || !SB_KEY) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY");
  }

  const now = encodeURIComponent(new Date().toISOString());
  const due = await sb(
    `posts?status=eq.scheduled&platform=eq.fb&scheduled_at=lte.${now}` +
      `&order=scheduled_at.asc&limit=20`
  );
  console.log(`Due Facebook posts: ${due.length}`);

  for (const post of due) {
    const page = FB_PAGES[post.account];
    if (!page || !page.id || !page.token) {
      await updatePost(post.id, {
        status: "failed",
        error: "No Page ID or token saved in GitHub secrets for this account",
      });
      continue;
    }

    // Claim the row first, so an overlapping run can't post it twice
    const claimed = await sb(`posts?id=eq.${post.id}&status=eq.scheduled`, {
      method: "PATCH",
      body: JSON.stringify({ status: "posting" }),
      headers: { Prefer: "return=representation" },
    });
    if (!claimed.length) continue;

    try {
      const fbId = await postVideoToFacebook(
        page,
        post.video_url,
        post.title,
        post.caption
      );
      await updatePost(post.id, { status: "posted", post_id: fbId, error: null });
      console.log(`Posted row ${post.id} to ${post.account} (${fbId})`);
    } catch (err) {
      await updatePost(post.id, {
        status: "failed",
        error: String(err.message).slice(0, 500),
      });
      console.error(`Failed row ${post.id}: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
