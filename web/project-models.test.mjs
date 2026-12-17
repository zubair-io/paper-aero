// Regression tests for project-models.ts
// Run with: node project-models.test.mjs   (from the web/ directory)
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

// --- Build the module to an ESM string, then load via a base64 data URL ---
const result = await build({
  bundle: true,
  write: false,
  format: "esm",
  entryPoints: ["project-models.ts"],
});
const code = result.outputFiles[0].text;
const dataUrl =
  "data:text/javascript;base64," + Buffer.from(code).toString("base64");
const mod = await import(dataUrl);
const { remember, recall, forget } = mod;

// --- Minimal mock localStorage installed on the global object ---
function installMockLocalStorage() {
  const map = new Map();
  const store = {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(String(k)) ? map.get(String(k)) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: store,
    configurable: true,
    writable: true,
  });
  return store;
}

// Storage blocked: the localStorage getter throws (privacy mode / sandboxed iframe).
function installBlockedLocalStorage() {
  Object.defineProperty(globalThis, "localStorage", {
    get() {
      throw new Error("localStorage blocked");
    },
    configurable: true,
  });
}

test("remember then recall round-trips a model choice", () => {
  installMockLocalStorage();
  remember("proj-a", "https://api.example.com/v1", "model-7b");
  assert.deepEqual(recall("proj-a"), {
    endpoint: "https://api.example.com/v1",
    slug: "model-7b",
  });
});

test("recall returns null when nothing was remembered", () => {
  installMockLocalStorage();
  assert.equal(recall("never-seen"), null);
});

test("forget removes the stored choice", () => {
  installMockLocalStorage();
  remember("proj-a", "https://api.example.com/v1", "model-7b");
  forget("proj-a");
  assert.equal(recall("proj-a"), null);
});

test("forget is a safe no-op when nothing is stored", () => {
  installMockLocalStorage();
  assert.doesNotThrow(() => forget("ghost-project"));
});

test("two projects keep independent choices", () => {
  installMockLocalStorage();
  remember("proj-one", "https://one.example.com", "alpha");
  remember("proj-two", "https://two.example.com", "beta");
  assert.deepEqual(recall("proj-one"), {
    endpoint: "https://one.example.com",
    slug: "alpha",
  });
  assert.deepEqual(recall("proj-two"), {
    endpoint: "https://two.example.com",
    slug: "beta",
  });
  forget("proj-one");
  assert.equal(recall("proj-one"), null);
  assert.deepEqual(recall("proj-two"), {
    endpoint: "https://two.example.com",
    slug: "beta",
  });
});

test("malformed persisted data degrades to null", () => {
  const store = installMockLocalStorage();
  const badEntries = [
    "not json at all",
    "",
    "42",
    '"a string"',
    "null",
    "{}",
    '{"endpoint":""}',
    '{"endpoint":"https://x.example.com"}', // missing slug
    '{"slug":"m"}', // missing endpoint
    '{"endpoint":123,"slug":"m"}', // non-string endpoint
    '{"endpoint":"https://x.example.com","slug":42}', // non-string slug
  ];
  for (const raw of badEntries) {
    store.setItem("paper-aero.model-selection.v1.tamper", raw);
    assert.equal(
      recall("tamper"),
      null,
      `expected null for stored value: ${raw}`,
    );
  }
});

test("an empty slug is still recalled (default endpoint case)", () => {
  installMockLocalStorage();
  // Empty slug is legal: it selects the endpoint's default model.
  remember("proj-default", "https://default.example.com", "");
  assert.deepEqual(recall("proj-default"), {
    endpoint: "https://default.example.com",
    slug: "",
  });
});

test("remember/recall/forget no-op safely when storage is blocked", () => {
  installBlockedLocalStorage();
  assert.doesNotThrow(() =>
    remember("proj-x", "https://api.example.com", "model-1"),
  );
  assert.equal(recall("proj-x"), null);
  assert.doesNotThrow(() => forget("proj-x"));
});

test("remember ignores invalid arguments", () => {
  installMockLocalStorage();
  remember("", "https://api.example.com", "model-1"); // empty project
  assert.equal(recall(""), null);
  // A valid project must be untouched by the invalid call above.
  assert.equal(recall("proj-x"), null);
});
