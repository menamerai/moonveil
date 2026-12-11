import snapshot from "../data/goodreads-snapshot.json";

export interface Book {
  id: string;
  title: string;
  series?: string;
  author: string;
  rating: number;
  coverThumb: string;
  coverUrl: string;
  bookUrl: string;
}

export interface LibraryData {
  syncedAt: string;
  reading: Book[];
  read: Book[];
}

const FETCH_TIMEOUT_MS = 8000;

function resolveGoodreadsUserId(): string | null {
  const raw =
    process.env.GOODREADS_USER_ID ||
    import.meta.env.GOODREADS_USER_ID ||
    process.env.GOODREADS_HANDLE ||
    import.meta.env.GOODREADS_HANDLE ||
    "";
  const match = raw.trim().match(/^(\d+)/);
  return match ? match[1] : null;
}

function decodeEntities(input: string): string {
  return input
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function parseWidgetResponse(raw: string): Book[] {
  const match = raw.match(/var widget_code = '([\s\S]*?)';\s*document\.write/);
  const html = (match ? match[1] : raw)
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\//g, "/")
    .replace(/\\'/g, "'");

  const blocks = html.split(/<div class="gr_custom_each_container_[^"]*">/).slice(1);
  const books: Book[] = [];
  const seen = new Set<string>();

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
    const id = bookIdMatch ? bookIdMatch[1] : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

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
      id,
      title,
      ...(series ? { series } : {}),
      author,
      rating,
      coverThumb,
      coverUrl,
      bookUrl: `https://www.goodreads.com/book/show/${id}`,
    });
  }

  return books;
}

async function fetchShelf(
  userId: string,
  shelf: string,
  sort: string,
  numBooks: number,
  widgetId: number
): Promise<Book[]> {
  const url =
    `https://www.goodreads.com/review/custom_widget/${userId}.${shelf.replace(/-/g, "_")}` +
    `?cover_position=left&cover_size=medium&num_books=${numBooks}&order=d` +
    `&shelf=${encodeURIComponent(shelf)}&show_author=1&show_cover=1&show_rating=1` +
    `&show_review=0&show_tags=0&show_title=1&sort=${sort}&widget_id=${widgetId}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; MoonveilLibrary/1.0)",
      },
    });
    if (!res.ok) {
      throw new Error(`Goodreads HTTP ${res.status}`);
    }
    const text = await res.text();
    return parseWidgetResponse(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchGoodreadsLibrary(): Promise<LibraryData> {
  const fallback = snapshot as LibraryData;
  const userId = resolveGoodreadsUserId();

  if (!userId) {
    return fallback;
  }

  try {
    const [reading, read] = await Promise.all([
      fetchShelf(userId, "currently-reading", "date_added", 50, 201),
      fetchShelf(userId, "read", "date_read", 200, 202),
    ]);

    if (reading.length > 0 || read.length > 0) {
      return {
        syncedAt: new Date().toISOString(),
        reading: reading.length > 0 ? reading : fallback.reading,
        read: read.length > 0 ? read : fallback.read,
      };
    }
  } catch (err) {
    console.warn("[library] Falling back to Goodreads snapshot:", err);
  }

  return fallback;
}
