// Publishes due posts from the Supabase "posts" table.
// Facebook: videos go to the Page's videos, photos go to the Page's photos.
// Instagram: videos are published as Reels, photos as image posts.
// Runs inside GitHub Actions (Node 20+, built-in fetch, no npm packages).

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const GRAPH = "https://graph.facebook.com/v21.0";

// Each account label used in scheduler.html maps to its target and GitHub secrets.
// Instagram accounts post with the token of the Facebook Page they are linked to.
const ACCOUNTS = {
  "FB: ShoraX": {
    platform: "fb",
    id: process.env.FB_PAGE_ID_SHORAX,
    token: process.env.FB_TOKEN_SHORAX,
  },
  "FB: ShoraX Tap Cleaner": {
    platform: "fb",
    id: process.env.FB_PAGE_ID_SHORAX_TAP_CLEANER,
    token: process.env.FB_TOKEN_SHORAX_TAP_CLEANER,
  },
  "IG: i_am_aashu1301": {
    platform: "ig",
    id: process.env.IG_USER_ID_AASHU,
    token: process.env.FB_TOKEN_SHORAX,
  },
  "IG: shorax_cleaner_": {
    platform: "ig",
    id: process.env.IG_USER_ID_SHORAX_CLEANER,
    token: process.env.FB_TOKEN_SHORAX_TAP_CLEANER,
  },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

// Graph API helpers: POST sends a form body, GET reads a query string
async function graphPost(path, params) {
  const res = await fetch(`${GRAPH}/${path}`, {
    method: "POST",
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data;
}

async function graphGet(path, params) {
  const res = await fetch(`${GRAPH}/${path}?${new URLSearchParams(params)}`);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data;
}

// ---------- Facebook ----------

async function postVideoToFacebook(acct, mediaUrl, title, caption) {
  const params = {
    file_url: mediaUrl,
    description: caption || "",
    access_token: acct.token,
  };
  if (title) params.title = title;
  const data = await graphPost(`${acct.id}/videos`, params);
  return data.id;
}

async function postPhotoToFacebook(acct, mediaUrl, caption) {
  const data = await graphPost(`${acct.id}/photos`, {
    url: mediaUrl,
    caption: caption || "",
    published: "true",
    access_token: acct.token,
  });
  return data.post_id || data.id;
}

// ---------- Instagram ----------

async function postReelToInstagram(acct, videoUrl, caption) {
  // 1. Create a media container from the public video URL
  const container = await graphPost(`${acct.id}/media`, {
    media_type: "REELS",
    video_url: videoUrl,
    caption: caption || "",
    access_token: acct.token,
  });

  // 2. Wait until Instagram has processed the video (up to about 5 minutes)
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(10000);
    const status = await graphGet(container.id, {
      fields: "status_code,status",
      access_token: acct.token,
    });
    if (status.status_code === "FINISHED") ready = true;
    else if (status.status_code === "ERROR" || status.status_code === "EXPIRED") {
      throw new Error(`Instagram processing ${status.status_code}: ${status.status || ""}`);
    }
  }
  if (!ready) throw new Error("Instagram processing timed out");

  // 3. Publish the processed container
  const published = await graphPost(`${acct.id}/media_publish`, {
    creation_id: container.id,
    access_token: acct.token,
  });
  return published.id;
}

async function postImageToInstagram(acct, imageUrl, caption) {
  // 1. Create a container from the public image URL (JPEG works best)
  const container = await graphPost(`${acct.id}/media`, {
    image_url: imageUrl,
    caption: caption || "",
    access_token: acct.token,
  });

  // 2. Publish it
  const published = await graphPost(`${acct.id}/media_publish`, {
    creation_id: container.id,
    access_token: acct.token,
  });
  return published.id;
}

// ---------- Main ----------

async function main() {
  if (!SB_URL || !SB_KEY) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_KEY");
  }

  const now = encodeURIComponent(new Date().toISOString());
  const due = await sb(
    `posts?status=eq.scheduled&post_id=is.null&platform=in.(fb,ig)&scheduled_at=lte.${now}` +
      `&order=scheduled_at.asc&limit=20`
  );
  console.log(`Due posts: ${due.length}`);

  for (const post of due) {
    const acct = ACCOUNTS[post.account];
    if (!acct || !acct.id || !acct.token) {
      await updatePost(post.id, {
        status: "failed",
        error: "No ID or token saved in GitHub secrets for this account",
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

    const isPhoto = post.media_type === "image";

    try {
      let newId;
      if (acct.platform === "ig") {
        newId = isPhoto
          ? await postImageToInstagram(acct, post.video_url, post.caption)
          : await postReelToInstagram(acct, post.video_url, post.caption);
      } else {
        newId = isPhoto
          ? await postPhotoToFacebook(acct, post.video_url, post.caption)
          : await postVideoToFacebook(acct, post.video_url, post.title, post.caption);
      }
      await updatePost(post.id, { status: "posted", post_id: String(newId), error: null });
      console.log(`Posted row ${post.id} to ${post.account} (${newId})`);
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
