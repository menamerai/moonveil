import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUTPUT_PATH = path.join(ROOT, "src", "data", "goodreads-snapshot.json");

try {
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch {
  // No local .env file
}

function resolveGoodreadsUserId() {
  const raw = process.env.GOODREADS_USER_ID || process.env.GOODREADS_HANDLE || "";
  const match = raw.trim().match(/^(\d+)/);
  return match ? match[1] : null;
}

function decodeEntities(input) {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function parseWidgetResponse(raw) {
  const match = raw.match(/var widget_code = '([\s\S]*?)';\s*document\.write/);
  const html = (match ? match[1] : raw)
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/\\'/g, "'");

  const blocks = html.split(/<div class="gr_custom_each_container_[^"]*">/).slice(1);
  const books = [];
  const seen = new Set();

  for (const block of blocks) {
    const fullTitle = decodeEntities((block.match(/<a title="([^"]+)"/) || [])[1] || "").trim();
    const title = decodeEntities(
      (block.match(/<div class="gr_custom_title_[^"]*">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/) ||
        [])[1] || ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const author = decodeEntities(
      (block.match(/<div class="gr_custom_author_[^"]*">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/) ||
        [])[1] || ""
    )
      .replace(/\s+/g, " ")
      .trim();
    const coverThumb =
      (block.match(/<img[^>]*src="(https:\/\/i\.gr-assets\.com\/images\/[^"]+)"/) || [])[1] || "";

    if (!title || !coverThumb) continue;

    const bookIdMatch = coverThumb.match(/\/books\/[^/]+\/(\d+)/);
    const bookId = bookIdMatch ? bookIdMatch[1] : "";
    if (!bookId || seen.has(bookId)) continue;
    seen.add(bookId);

    const coverUrl = coverThumb.replace(/\._S[XY]\d+_/, "");
    const rating = (block.match(/gr_flat_red_star_active/g) || []).length;

    let series = "";
    if (fullTitle && fullTitle.length > title.length && fullTitle.startsWith(title)) {
      series = fullTitle
        .slice(title.length)
        .trim()
        .replace(/^\((.*)\)$/, "$1")
        .trim();
    }

    books.push({
      id: bookId,
      title,
      ...(series ? { series } : {}),
      author,
      rating,
      coverThumb,
      coverUrl,
      bookUrl: `https://www.goodreads.com/book/show/${bookId}`,
    });
  }

  return books;
}

async function fetchShelf(userId, shelf, sort, numBooks, widgetId) {
  const url =
    `https://www.goodreads.com/review/custom_widget/${userId}.${shelf.replace(/-/g, "_")}` +
    `?cover_position=left&cover_size=medium&num_books=${numBooks}&order=d` +
    `&shelf=${encodeURIComponent(shelf)}&show_author=1&show_cover=1&show_rating=1` +
    `&show_review=0&show_tags=0&show_title=1&sort=${sort}&widget_id=${widgetId}`;

  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (compatible; MoonveilLibrarySync/1.0)",
    },
  });

  if (!res.ok) {
    throw new Error(`Goodreads returned HTTP ${res.status} for shelf "${shelf}"`);
  }

  const text = await res.text();
  return parseWidgetResponse(text);
}

async function main() {
  const userId = resolveGoodreadsUserId();
  if (!userId) {
    console.error("Missing GOODREADS_USER_ID (or GOODREADS_HANDLE) environment variable.");
    process.exit(1);
  }

  const [reading, read] = await Promise.all([
    fetchShelf(userId, "currently-reading", "date_added", 50, 201),
    fetchShelf(userId, "read", "date_read", 200, 202),
  ]);

  if (reading.length === 0 && read.length === 0) {
    throw new Error("No books returned from Goodreads.");
  }

  const snapshot = {
    syncedAt: new Date().toISOString(),
    reading,
    read,
  };

  fs.writeFileSync(OUTPUT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  console.log(
    `Synced Goodreads: ${reading.length} currently reading, ${read.length} read -> ${path.relative(ROOT, OUTPUT_PATH)}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
