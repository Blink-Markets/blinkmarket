import assert from "node:assert/strict";
import { test } from "node:test";
import { isExpectedFailure } from "./browser/helpers.ts";

const API = "https://api.blinkmarket.xyz";
const LIST = `${API}/v1/markets?limit=100`;
const chromium = "Failed to load resource: net::ERR_FAILED";
const firefoxNetwork = (url: string) =>
  `Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ${url}. (Reason: CORS request did not succeed). Status code: (null).`;
const firefoxMissingHeader = (url: string) =>
  `Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at ${url}. (Reason: CORS header ‘Access-Control-Allow-Origin’ missing). Status code: 200.`;
// Playwright's Firefox wraps the message as it is logged: [JavaScript Error: "<message>"].
const wrapped = (message: string) => `[JavaScript Error: "${message}"]`;

test("a Chromium failed load under an expected prefix is exempted", () => {
  assert.equal(isExpectedFailure(chromium, LIST, [API]), true);
});

test("a Chromium failed load for another origin is reported", () => {
  assert.equal(isExpectedFailure(chromium, "https://other.example/x", [API]), false);
});

test("the Firefox network-failure error as Playwright logs it in CI is exempted", () => {
  const ci =
    '[JavaScript Error: "Cross-Origin Request Blocked: The Same Origin Policy disallows reading the remote resource at https://api.blinkmarket.xyz/v1/markets?limit=100. (Reason: CORS request did not succeed). Status code: (null)."]';
  assert.equal(isExpectedFailure(ci, "", [API]), true);
  assert.equal(isExpectedFailure(wrapped(firefoxNetwork(LIST)), "", [API]), true);
});

test("the wrapped Firefox network-failure error for another origin is reported", () => {
  assert.equal(isExpectedFailure(wrapped(firefoxNetwork("https://other.example/v1/markets?limit=100")), "", [API]), false);
});

test("the wrapped Firefox missing Access-Control-Allow-Origin error under an expected prefix is reported", () => {
  assert.equal(isExpectedFailure(wrapped(firefoxMissingHeader(LIST)), "", [API]), false);
});

test("an unwrapped Firefox message is not exempted (the helper requires Playwright's wrapper)", () => {
  assert.equal(isExpectedFailure(firefoxNetwork(LIST), "", [API]), false);
});

test("no expected prefixes reports everything", () => {
  assert.equal(isExpectedFailure(chromium, LIST, []), false);
  assert.equal(isExpectedFailure(wrapped(firefoxNetwork(LIST)), "", []), false);
});
