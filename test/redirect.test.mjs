import assert from "node:assert/strict";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { createServer } from "vite";

const root = join(import.meta.dirname, "..");
let vite;
let directory;
let db;
let statements;
let getShortLink;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "link-test-"));
  vite = await createServer({
    root,
    configFile: false,
    resolve: { alias: { $lib: join(root, "src/lib") } },
    server: { middlewareMode: true, watch: null, ws: false }
  });
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  globalThis.__db = db;
  process.chdir(directory);
  try {
    ({ statements } = await vite.ssrLoadModule("/src/lib/db/index.ts"));
    ({ GET: getShortLink } = await vite.ssrLoadModule("/src/routes/(public)/[code]/+server.ts"));
  } finally {
    process.chdir(root);
  }
});

beforeEach(() => db.exec("DELETE FROM links"));

after(async () => {
  await vite?.close();
  db?.close();
  delete globalThis.__db;
  if (directory) {
    await rmdir(join(directory, "data"));
    await rmdir(directory);
  }
});

test("direct redirects serialize Unicode destinations for the Location header", async () => {
  const code = "Unicode1";
  statements.createLink.run(code, "https://example.com/東京?q=雪", "direct", 307, null, 0);

  await assert.rejects(
    getShortLink({
      params: { code },
      request: new Request(`https://short.example/${code}`),
      getClientAddress: () => "127.0.0.1"
    }),
    (redirect) => {
      assert.equal(redirect.status, 307, String(redirect));
      assert.equal(redirect.location, "https://example.com/%E6%9D%B1%E4%BA%AC?q=%E9%9B%AA");
      return true;
    }
  );
});

test("page redirects resolve the stored destination independently of the short URL", async () => {
  const code = "PageLink";
  statements.createLink.run(code, "https:example.com/docs", "page", 302, null, 0);
  const request = new Request(`https://short.example/${code}`);

  const response = await getShortLink({
    params: { code },
    request,
    getClientAddress: () => "127.0.0.1"
  });

  assert.equal(response.status, 200);
  const refresh = (await response.text()).match(/http-equiv="refresh" content="0;url=([^"]+)"/);
  assert.ok(refresh);
  assert.equal(new URL(refresh[1], request.url).href, "https://example.com/docs");
});

test("short links still redirect and record a hit when the proxy address is unavailable", async () => {
  const code = "NoProxy1";
  const destination = "https://example.com/docs";
  const { lastInsertRowid } = statements.createLink.run(code, destination, "direct", 302, null, 0);

  await assert.rejects(
    getShortLink({
      params: { code },
      request: new Request(`https://short.example/${code}`),
      getClientAddress: () => {
        throw new Error("Configured address header is absent");
      }
    }),
    (redirect) => {
      assert.equal(redirect.status, 302, String(redirect));
      assert.equal(redirect.location, destination);
      return true;
    }
  );

  const hits = statements.getHitsForLink.all(lastInsertRowid, 10, 0);
  assert.deepEqual(hits.map((hit) => hit.ip_address), [null]);
  assert.equal(statements.getLinkById.get(lastInsertRowid).hit_count, 1);
});

test("recent hits include the newest visits when timestamps tie", () => {
  const { lastInsertRowid } = statements.createLink.run(
    "HitOrder", "https://example.com/", "direct", 302, null, 0
  );
  const insertHit = db.prepare("INSERT INTO hits (link_id, user_agent, created_at) VALUES (?, ?, ?)");
  insertHit.run(lastInsertRowid, "first visit", 100);
  insertHit.run(lastInsertRowid, "second visit", 100);
  insertHit.run(lastInsertRowid, "third visit", 100);

  const hits = statements.getHitsForLink.all(lastInsertRowid, 2, 0);
  assert.deepEqual(hits.map((hit) => hit.user_agent), ["third visit", "second visit"]);
});

test("the dashboard lists the newest links first when timestamps tie", () => {
  for (const code of ["FirstLink", "SecondLink"]) {
    statements.createLink.run(code, "https://example.com/", "direct", 302, null, 0);
  }
  db.exec("UPDATE links SET created_at = 100");

  assert.deepEqual(statements.getAllLinks.all().map((link) => link.code), ["SecondLink", "FirstLink"]);
});
