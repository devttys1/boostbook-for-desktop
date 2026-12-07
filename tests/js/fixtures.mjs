// The drive fixtures are private: tests/fixtures (real drives) and the iOS app's (ios-app/tools/tests/fixtures)
// aren't in the public repository (tools/publish-web.sh). A test that needs one skips without it.
import { existsSync, readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

/** The skip reason when `url` isn't here (false when it is): pass it as the test's `{ skip }`. */
export const missing = (...urls) => {
  const gone = urls.find((u) => !existsSync(u));
  return gone ? `needs ${String(gone).split("/").pop()} (a private fixture, not in the public repository)` : false;
};
/** The file's bytes, or none when it's missing. */
export const fixtureBytes = (url) => (missing(url) ? new Uint8Array() : new Uint8Array(readFileSync(url)));
/** The file's text (gunzipped when it ends .gz), or "" when it's missing. */
export const fixtureText = (url) => {
  if (missing(url)) return "";
  const data = readFileSync(url);
  return (String(url).endsWith(".gz") ? gunzipSync(data) : data).toString("utf8");
};
