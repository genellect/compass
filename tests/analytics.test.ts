import { afterEach, describe, expect, it, vi } from "vitest";
import { ANALYTICS_HOSTNAMES, analyticsScript, trackEvent } from "../src/analytics";

/** Runs the inline script as a page would, without loading anything from Google. */
function visit({
  hostname = ANALYTICS_HOSTNAMES[0],
  webdriver = false,
  search = "",
  storage = new Map<string, string>(),
  full = false,
} = {}) {
  const tags: string[] = [];
  const notices: string[] = [];
  const page: Record<string, unknown> = {};
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error("storage is full");
      storage.set(key, value);
    },
    removeItem: (key: string) => storage.delete(key),
  };
  const document = {
    createElement: () => ({ src: "" }),
    head: { appendChild: (tag: { src: string }) => tags.push(tag.src) },
  };
  // In a browser, `gtag` resolves to window.gtag; `with` gives the function the same lookup.
  new Function(
    "page",
    "window",
    "navigator",
    "location",
    "localStorage",
    "document",
    "alert",
    `with (page) { ${analyticsScript} }`,
  )(
    new Proxy(page, { has: (target, key) => key === "gtag" || key in target }),
    page,
    { webdriver },
    { hostname, search },
    localStorage,
    document,
    (text: string) => notices.push(text),
  );
  return { page, tags, notices, storage };
}

const commands = (page: Record<string, unknown>) => (page.dataLayer as unknown[] | undefined) ?? [];

describe("GA4", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["compass-official.pages.dev", "yuto-matsui.com"])(
    "starts once for a visitor of %s",
    (hostname) => {
      const { page, tags } = visit({ hostname });
      expect(tags).toEqual(["https://www.googletagmanager.com/gtag/js?id=G-EHKJ8B8N0Y"]);
      expect(commands(page).map((command) => Array.from(command as ArrayLike<unknown>)[0])).toEqual(
        ["js", "config"],
      );
    },
  );

  it.each([
    ["an automated browser", { webdriver: true }],
    ["a Preview host", { hostname: `branch.${ANALYTICS_HOSTNAMES[0]}` }],
    ["a local host", { hostname: "127.0.0.1" }],
  ])("never starts for %s", (_name, options) => {
    const { page, tags } = visit(options);
    expect(tags).toEqual([]);
    expect(commands(page)).toEqual([]);
  });

  it("leaves a browser out of the count from ?measure=off until ?measure=on", () => {
    const { storage, tags, notices } = visit({ search: "?measure=off" });
    expect(tags).toEqual([]);
    expect(notices).toEqual(["このブラウザーを計測から外しました。"]);
    expect(visit({ storage }).tags).toEqual([]);
    expect(visit({ storage, search: "?measure=on" }).tags).toHaveLength(1);
    expect(visit({ storage }).tags).toHaveLength(1);
  });

  it("does not confirm ?measure=off when the browser cannot keep it", () => {
    expect(visit({ search: "?measure=off", full: true }).notices).toEqual([
      "設定を保存できませんでした。このブラウザーは計測されます。",
    ]);
  });

  it("sends events in the form gtag.js reads: an arguments object, not a plain object", () => {
    const { page } = visit();
    vi.stubGlobal("window", page);
    trackEvent("fsl_cta_click", { placement: "hero" });
    trackEvent("contact_submit");
    const sent = commands(page).slice(2);
    expect(sent.map((command) => Object.prototype.toString.call(command))).toEqual([
      "[object Arguments]",
      "[object Arguments]",
    ]);
    expect(sent.map((command) => Array.from(command as ArrayLike<unknown>))).toEqual([
      ["event", "fsl_cta_click", { placement: "hero" }],
      ["event", "contact_submit"],
    ]);
  });

  it("does nothing where GA4 was not started", () => {
    vi.stubGlobal("window", {});
    expect(() => trackEvent("community_join_submit")).not.toThrow();
  });
});
