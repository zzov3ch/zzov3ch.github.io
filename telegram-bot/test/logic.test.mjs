import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCommand,
  findItem,
  fingerprint,
  shouldNotify,
  searchItems,
  dealMessage,
} from "../src/logic.js";

const items = [
  { id: "y7po", name: "Реагенты", min_unit: 1000, lots: 62, fp: "a" },
  { id: "4lrn", name: "Висмут", min_unit: 40000, lots: 12, fp: "b" },
];

test("parseCommand supports bot mentions and arguments", () => {
  assert.deepEqual(parseCommand("/subscribe@parszone_bot Реагенты"), { command: "subscribe", args: "Реагенты" });
  assert.deepEqual(parseCommand("/deals 3"), { command: "deals", args: "3" });
  assert.deepEqual(parseCommand("обычное сообщение"), { command: "", args: "" });
});

test("findItem prefers exact ID and name", () => {
  assert.equal(findItem(items, "Y7PO").id, "y7po");
  assert.equal(findItem(items, "висмут").id, "4lrn");
  assert.equal(findItem(items, "нет такого"), null);
});

test("searchItems finds by partial name", () => {
  assert.deepEqual(searchItems(items, "реаг").map(item => item.id), ["y7po"]);
});

test("fingerprint ignores history timestamps", () => {
  const a = { ...items[0], last_time: "2026-01-01T00:00:00Z" };
  const b = { ...items[0], last_time: "2026-01-02T00:00:00Z" };
  assert.equal(fingerprint(a), fingerprint(b));
});

test("shouldNotify respects changes and cooldown", () => {
  const now = Date.now();
  const subscription = { lastFingerprint: fingerprint(items[0]), lastNotifiedAt: now - 1000 };
  assert.equal(shouldNotify(subscription, items[0], now), false);
  const changed = { ...items[0], min_unit: 900 };
  assert.equal(shouldNotify(subscription, changed, now), false);
  subscription.lastNotifiedAt = now - 16 * 60 * 1000;
  assert.equal(shouldNotify(subscription, changed, now), true);
});

test("dealMessage limits stale deals", () => {
  const old = { id: "old", name: "Старый", price: 1, baseline: 100, discount: 99, last_seen: "2020-01-01T00:00:00Z" };
  assert.match(dealMessage([old]), /не найдено/);
});
