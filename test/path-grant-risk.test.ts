import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { riskyPathPattern } from "../src/path-grant-risk.ts";

const HOME = "/home/ron";

describe("riskyPathPattern (ticket 400)", () => {
  it("flags every path, /home, and a whole home directory, however spelled", () => {
    for (const p of ["*", "/*", "/**", "/home/*", "~/*", "$HOME/*", "/home/ron/*", "/home/ron/**", "~", "/home/ron"]) {
      assert.ok(riskyPathPattern(p, HOME), p);
    }
  });

  it("flags a dot-directory or dot-file of the home: keys, tokens and configuration", () => {
    for (const p of ["~/.*", "~/.ssh/*", "~/.aws", "~/.config/gcloud/*", "/home/ron/.gnupg/*"]) {
      assert.match(riskyPathPattern(p, HOME) ?? "", /dot-directory/, p);
    }
  });

  it("leaves a project directory alone, including ones under the home and a dot-less look-alike", () => {
    for (const p of ["~/code/toriel/*", "/home/ron/notes/*", "/home/ron/code/.git/*", "/srv/data/*", "/tmp/*", "/home/ronda/*"]) {
      assert.equal(riskyPathPattern(p, HOME), undefined, p);
    }
  });

  it("does not misread a home that has regex characters", () => {
    assert.ok(riskyPathPattern("/home/a.b/*", "/home/a.b"));
    assert.equal(riskyPathPattern("/home/axb/*", "/home/a.b"), undefined);
  });
});
