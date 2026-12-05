import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { answerValue, DEFAULT_GRANT_DURATIONS, expandProfiles, isMoreRow, profileRowFor, DIALOG_GUARD_MS, type DialogRequest, DialogPanel, dialogAnswer, dialogLines, dialogPrompt, editablePattern, grantGuarded, grantRowFor, isPermissionPrompt, isTypingKey, optionTakesReason, withCursor, withOrigin, withOwnLayout } from "../src/dialogs.ts";

const confirm = { id: "1", method: "confirm", title: "Run rm?", message: "rm -rf x" };
const select = { id: "2", method: "select", title: "Pick", options: ["a", "b", "c"] };

describe("dialogAnswer", () => {
  it("answers confirm dialogs with y and n only", () => {
    assert.deepEqual(dialogAnswer(confirm, "y"), { confirmed: true });
    assert.deepEqual(dialogAnswer(confirm, "n"), { confirmed: false });
    assert.equal(dialogAnswer(confirm, "x"), null);
  });

  it("picks select options by 1-based digit", () => {
    assert.deepEqual(dialogAnswer(select, "2"), { value: "b" });
    assert.equal(dialogAnswer(select, "4"), null);
    assert.equal(dialogAnswer(select, "0"), null);
  });

  it("answers the highlighted option on enter", () => {
    assert.deepEqual(dialogAnswer(select, "\r", 2), { value: "c" });
  });

  it("treats escape on a permission select as the explicit deny option", () => {
    const perm = { id: "4", method: "select", options: ["Yes", "Yes, for this session", "No", "No, provide reason"] };
    assert.deepEqual(dialogAnswer(perm, "\x1b"), { value: "No" });
  });

  it("denies via the last option when none starts with No", () => {
    assert.deepEqual(dialogAnswer(select, "\x1b"), { value: "c" });
  });

  it("treats escape on a confirm dialog as no", () => {
    assert.deepEqual(dialogAnswer(confirm, "\x1b"), { confirmed: false });
  });

  it("leaves free-text dialogs to the input box", () => {
    assert.equal(dialogAnswer({ id: "3", method: "input" }, "y"), null);
  });
});

describe("dialog rendering", () => {
  const perm = {
    id: "5",
    method: "select",
    title: "Permission Required\ntool    : bash\nrule    : sudo *\ncommand : sudo -V",
    options: ["Yes", 'Yes, allow bash "sudo -V" for this session', "No"],
  };

  it("shows every title line and the full option strings", () => {
    const text = dialogLines(perm, 0, 100).join("\n");
    assert.match(text, /rule {4}: sudo \*/);
    assert.match(text, /command : sudo -V/);
    assert.match(text, /2\. Yes, allow bash "sudo -V" for this session/);
  });

  it("cuts long text to the room it has and keeps every answer row (ticket 254)", () => {
    const plan = { id: "9", method: "select", title: `Plan mode: approve this plan?\n\n${Array.from({ length: 80 }, (_, i) => `step ${i + 1}`).join("\n")}`, options: ["Approve", "Keep planning", "Reject"] };
    const lines = dialogLines(plan as DialogRequest, 0, 100, null, 0, 20);
    const text = lines.join("\n");
    assert.ok(lines.length <= 20, String(lines.length));
    assert.match(text, /more lines not shown here/);
    assert.match(text, /1\. Approve/);
    assert.match(text, /3\. Reject/);
    assert.match(text, /step 1\b/);
    assert.doesNotMatch(text, /step 80\b/);
    assert.equal(dialogLines(plan as DialogRequest, 0, 100).length > 80, true, "no limit, no cut");
    assert.doesNotMatch(dialogLines(perm, 0, 100, null, 0, 20).join("\n"), /not shown here/, "short text is whole");
  });

  it("the cut lands exactly on the room it has, whatever the footer ate (ticket 254, review)", () => {
    // lead (1) + footer (4 options) = 5, so maxRows 6 leaves room 1: the note takes the last body row, the total is exactly 6
    const longBody = `T\n${Array.from({ length: 20 }, (_, i) => `body ${i + 1}`).join("\n")}`;
    const four = { id: "a", method: "select", title: longBody, options: ["w", "x", "y", "z"] } as DialogRequest;
    const lines = dialogLines(four, 0, 100, null, 0, 6);
    assert.equal(lines.length, 6, lines.join("\n"));
    assert.match(lines.join("\n"), /\.\.\. 20 more lines not shown here/);
    assert.doesNotMatch(lines.join("\n"), /body /);
    // lead (1) + footer (5 options) = 6 = maxRows: no room at all, the body is dropped whole rather than overflowing
    const five = { id: "b", method: "select", title: longBody, options: ["w", "x", "y", "z", "v"] } as DialogRequest;
    const none = dialogLines(five, 0, 100, null, 0, 6);
    assert.equal(none.length, 6, none.join("\n"));
    assert.doesNotMatch(none.join("\n"), /not shown here|body /);
  });


  it("the panel limits itself to the terminal's height", () => {
    const panel = new DialogPanel();
    panel.heightProvider = () => 24;
    panel.sync({ id: "9", method: "select", title: `T\n${"line\n".repeat(100)}`, options: ["Approve", "Reject"] } as DialogRequest);
    const rows = panel.render(100);
    assert.ok(rows.length <= 24 - 6, String(rows.length));
    assert.match(rows.join("\n"), /2\. Reject/);
  });

  it("numbers its rows once when the options already carry their own numbering (ask_user_question pre-numbers them, ticket 245)", () => {
    // the package's rpc fallback sends every line as "N. <label> - <description>" and "N. Type something."
    const qa = { id: "8", method: "select", title: "Pick one", options: ["1. Solarized - dark", "2. Nord - cool", "3. 1.5 release - pending", "4. Type something."] };
    const text = dialogLines(qa as DialogRequest, 1, 100).join("\n");
    assert.match(text, /1\. Solarized - dark/);
    assert.doesNotMatch(text, /1\. 1\./);
    assert.doesNotMatch(text, /2\. 2\./);
    assert.match(text, /4\. Type something\./);
  });

  it("keeps numbering rows whose option text is not consistently numbered", () => {
    const mixed = { id: "10", method: "select", title: "Pick", options: ["1. Solarized", "Nord"] };
    const text = dialogLines(mixed as DialogRequest, 0, 100).join("\n");
    assert.match(text, /1\. 1\. Solarized/, "only some rows numbered: the panel numbers as before");
    assert.match(text, /2\. Nord/);
  });

  it("keeps the status hint to one short line", () => {
    assert.doesNotMatch(dialogPrompt(perm), /\n/);
  });

  it("moves the highlight within the options and resets for a new dialog", () => {
    const panel = new DialogPanel();
    panel.sync(perm);
    panel.move(1);
    panel.move(1);
    panel.move(1);
    assert.equal(panel.highlighted, 2);
    panel.sync({ ...perm, id: "6" });
    assert.equal(panel.highlighted, 0);
  });

  it("shows the placeholder and how to skip for free-text dialogs", () => {
    const text = dialogLines({ id: "7", method: "input", title: "Why?", placeholder: "Reason shown back" }, 0, 100).join("\n");
    assert.match(text, /Reason shown back/);
    assert.match(text, /esc skips/);
  });

  it("offers an inline reason on the reason option and shows what is typed", () => {
    const withReason = { ...perm, options: ["Yes", "No", "No, provide reason"] };
    assert.match(dialogLines(withReason, 2, 100).join("\n"), /tab: type a reason/);
    assert.doesNotMatch(dialogLines(withReason, 1, 100).join("\n"), /tab: type a reason/);
    assert.match(dialogLines(withReason, 2, 100, "too risky").join("\n"), /No, provide reason: too risky/);
  });

  it("renders nothing without a dialog", () => {
    const panel = new DialogPanel();
    panel.sync(undefined);
    assert.deepEqual(panel.render(80), []);
  });

  it("names the session that raised the dialog, with its numeric id", () => {
    const labeled = withOrigin(perm, 3, "Worker");
    assert.equal(labeled.origin, "Session 3 'Worker'");
    assert.match(dialogLines(labeled, 0, 100).join("\n"), /Session 3 'Worker': Permission Required/);
    assert.match(dialogPrompt(labeled), /PERMISSION pending \(Session 3 'Worker'\)/);
  });

  it("falls back to the id alone for unnamed sessions", () => {
    const labeled = withOrigin(perm, 7);
    assert.equal(labeled.origin, "Session 7");
    assert.match(dialogLines(labeled, 0, 100).join("\n"), /Session 7: Permission Required/);
  });

  it("leaves unlabelled dialogs unchanged", () => {
    assert.doesNotMatch(dialogLines(perm, 0, 100).join("\n"), /Session/);
    assert.equal(dialogPrompt(perm), "PERMISSION pending - up/down choose, enter or 1-9 answer, tab reason or edit pattern, esc deny");
  });
});

describe("modal permission prompt", () => {
  const perm = { id: "9", method: "select", options: ["Yes", "No"], shownAt: 1000 };

  it("ignores a grant in the first moments after the prompt appears, so typing cannot allow it", () => {
    assert.equal(grantGuarded(perm, { value: "Yes" }, 1000 + DIALOG_GUARD_MS - 1), true);
    assert.equal(grantGuarded(perm, { value: "Yes" }, 1000 + DIALOG_GUARD_MS), false);
    assert.equal(grantGuarded({ ...confirm, shownAt: 1000 }, { confirmed: true }, 1100), true);
  });

  it("always lets a deny through", () => {
    assert.equal(grantGuarded(perm, { value: "No" }, 1001), false);
    assert.equal(grantGuarded({ ...confirm, shownAt: 1000 }, { confirmed: false }, 1001), false);
  });

  it("does not guard a dialog with no arrival time", () => {
    assert.equal(grantGuarded({ ...perm, shownAt: undefined }, { value: "Yes" }, 1001), false);
  });

  it("stamps the arrival time when labelling a request", () => {
    assert.ok((withOrigin(select, 1).shownAt ?? 0) > 0);
  });

  it("treats text and enter as typing, but not escape sequences or control chords", () => {
    assert.equal(isTypingKey("a"), true);
    assert.equal(isTypingKey("\r"), true);
    assert.equal(isTypingKey("\x7f"), true);
    assert.equal(isTypingKey("\x1b[A"), false);
    assert.equal(isTypingKey("\x03"), false);
  });
});

describe("toriel's own layout on a permission prompt", () => {
  const ask = {
    id: "g1",
    method: "select",
    title: "Permission Required\ntool    : bash\ncommand : sudo -V",
    options: ["Yes", 'Yes, allow bash "sudo -V" for this session', "No", "No, provide reason"],
    toriel: { grants: [{ surface: "bash", pattern: "sudo -V" }] },
  };
  const rows = (d: DialogRequest) => d.options ?? [];

  it("always shows once / allow 1h / allow session / No / No with a reason, never pi's own session row", () => {
    const d = withOwnLayout(ask, ["1h", "session"]);
    assert.deepEqual(rows(d), ["Yes, this once", 'Yes, and allow "sudo -V" for 1 hour', 'Yes, and allow "sudo -V" for this session, kept across restarts', "No", "No, with a reason"]);
    assert.deepEqual(d.extraRows?.map((r) => r.for), ["1h", "session"]);
  });

  it("offers \"save it to preset P\" only when the daemon named the session's preset, as a lasting grant row that answers Yes", () => {
    const d = withOwnLayout({ ...ask, toriel: { ...ask.toriel, preset: "review" } }, ["1h", "session"]);
    assert.deepEqual(rows(d), ["Yes, this once", 'Yes, and allow "sudo -V" for 1 hour', 'Yes, and allow "sudo -V" for this session, kept across restarts', 'Yes, allow "sudo -V" and save it to preset review', "No", "No, with a reason"]);
    assert.deepEqual(grantRowFor(d, rows(d)[3]), { label: 'Yes, allow "sudo -V" and save it to preset review', for: "session", preset: "review" });
    assert.equal(answerValue(d, rows(d)[3]), "Yes");
    assert.equal(grantRowFor(d, rows(d)[2])?.preset, undefined, "the session row never touches a preset");
    const many = withOwnLayout({ ...ask, toriel: { ...ask.toriel, preset: "review" } }, ["1m", "5m", "10m", "1h", "8h", "session"]);
    assert.ok(rows(many).length <= 9, "every row keeps a digit");
    assert.equal(rows(many).filter((r) => r.includes("save it to preset")).length, 1);
  });

  it("offers the save row on a file-path prompt too, and a directory grant that is obviously wide says so on the row (ticket 400)", () => {
    const path = (pattern: string) => withOwnLayout({ ...ask, toriel: { grants: [{ surface: "path_write", pattern }], preset: "work" } }, ["1h", "session"]);
    assert.ok(rows(path("/home/u/code/*")).includes('Yes, allow "/home/u/code/*" and save it to preset work'), "a project directory: no warning");
    const wide = rows(path("~/*")).find((r) => r.includes("save it to preset"));
    assert.match(wide ?? "", /\(WIDE: covers your whole home directory, including its keys and configuration, for every session on it\)$/);
    const mcp = withOwnLayout({ ...ask, toriel: { grants: [{ surface: "mcp", pattern: "*" }], preset: "work" } }, ["1h", "session"]);
    assert.doesNotMatch(rows(mcp).join("\n"), /WIDE/, "only a file-path surface is judged");
  });

  describe("restart as a covering profile (ticket 396)", () => {
    const prof = (name: string) => ({ name, description: `${name} profile`, source: "user", modified: 1 });
    const withProfiles = (names: string[], extra: Record<string, unknown> = {}) => withOwnLayout({ ...ask, toriel: { ...ask.toriel, profiles: names.map(prof), ...extra } }, ["1h", "session"]);

    it("adds a row for each covering profile, answers nobody, and keeps the others where they were", () => {
      const d = withProfiles(["ghidra-worker", "re-explain"]);
      assert.deepEqual(rows(d), ["Yes, this once", 'Yes, and allow "sudo -V" for 1 hour', 'Yes, and allow "sudo -V" for this session, kept across restarts', "Restart this session as profile ghidra-worker", "Restart this session as profile re-explain", "No", "No, with a reason"]);
      assert.deepEqual(profileRowFor(d, rows(d)[3]), { label: "Restart this session as profile ghidra-worker", profile: "ghidra-worker" });
      assert.equal(profileRowFor(d, rows(d)[1]), undefined);
      assert.equal(answerValue(d, rows(d)[3]), "No", "if it ever reached pi it would deny, never allow");
    });

    it("shows two and a 'More profiles...' row for more, which opens the rest in its place", () => {
      const d = withProfiles(["a", "b", "c", "d"]);
      assert.deepEqual(rows(d).slice(3, 6), ["Restart this session as profile a", "Restart this session as profile b", "More profiles (2)..."]);
      assert.equal(isMoreRow(d, "More profiles (2)..."), true);
      const open = expandProfiles(d);
      assert.deepEqual(rows(open).slice(3, 7), ["Restart this session as profile a", "Restart this session as profile b", "Restart this session as profile c", "Restart this session as profile d"]);
      assert.equal(isMoreRow(open, "More profiles (2)..."), false);
      assert.equal(profileRowFor(open, "Restart this session as profile d")?.profile, "d");
      assert.deepEqual(rows(open).slice(-2), ["No", "No, with a reason"], "No stays last");
    });

    it("says where a project's profile comes from, and counts every profile the More row stands for while opening at most eight", () => {
      const d = withOwnLayout({ ...ask, toriel: { ...ask.toriel, profiles: [prof("a"), { ...prof("b"), source: "project" }, ...Array.from({ length: 12 }, (_, i) => prof(`p${i}`))] } }, ["1h", "session"]);
      assert.ok(rows(d).includes("Restart this session as profile b (from this project)"));
      assert.ok(rows(d).includes("More profiles (12)..."));
      assert.equal(rows(expandProfiles(d)).filter((r) => r.startsWith("Restart this session as profile")).length, 2 + 8);
    });

    it("keeps every row within nine, with the save row and five lifetimes", () => {
      const crowded = withOwnLayout({ ...ask, toriel: { ...ask.toriel, preset: "work", profiles: ["a", "b", "c", "d"].map(prof) } }, ["1m", "5m", "10m", "1h", "8h"]);
      assert.ok(rows(crowded).length <= 9, String(rows(crowded).length));
      assert.deepEqual(rows(crowded).slice(-2), ["No", "No, with a reason"]);
    });

    it("keeps a second profile reachable through the More row when only one row fits (ticket 396)", () => {
      // one row of room: neither a direct row for the second profile nor a plain opener would leave both reachable
      const d = withOwnLayout({ ...ask, toriel: { ...ask.toriel, preset: "work", profiles: [prof("a"), prof("b")] } }, ["1m", "5m", "10m", "1h"]);
      const more = rows(d).find((r) => r.startsWith("More profiles"));
      assert.ok(rows(d).length <= 9, String(rows(d).length));
      assert.equal(more, "More profiles (2)...", "the opener row takes the place a shown row would have had");
      assert.deepEqual(rows(expandProfiles(d)).filter((r) => r.startsWith("Restart this session as profile")), ["Restart this session as profile a", "Restart this session as profile b"]);
    });

    it("offers none for a protected ask, or when no profile covers it, and leaves a plain prompt as it was", () => {
      assert.equal(profileRowFor(withProfiles(["a"], { protectedAsk: true }), "Restart this session as profile a"), undefined);
      assert.deepEqual(rows(withProfiles([])), rows(withOwnLayout(ask, ["1h", "session"])));
      assert.equal(expandProfiles(withOwnLayout(ask, ["1h", "session"])).options?.length, rows(withOwnLayout(ask, ["1h", "session"])).length);
    });
  });

  it("maps each row to what pi understands: once and the allow rows are Yes, the reason row is pi's own reason option", () => {
    const d = withOwnLayout(ask, ["1h", "session"]);
    assert.deepEqual(rows(d).map((o) => answerValue(d, o)), ["Yes", "Yes", "Yes", "No", "No, provide reason"]);
    assert.equal(answerValue(d, "something else"), "something else");
    assert.equal(answerValue(ask, "Yes"), "Yes");
  });

  it("looks the same without a suggestion, the session slot answering with pi's own option and saying so", () => {
    const d = withOwnLayout({ ...ask, toriel: undefined }, ["1h", "session"]);
    assert.deepEqual(rows(d), ["Yes, this once", "Yes, and allow for this session (pi's own: lost on restart)", "No", "No, with a reason"]);
    assert.equal(answerValue(d, rows(d)[1]), 'Yes, allow bash "sudo -V" for this session');
    assert.deepEqual(d.extraRows, []);
  });

  it("leaves out a row pi did not offer: no reason option, no native session option", () => {
    const d = withOwnLayout({ ...ask, toriel: undefined, options: ["Yes", "No"] }, ["1h"]);
    assert.deepEqual(rows(d), ["Yes, this once", "No"]);
  });

  it("recognises only pi's permission prompt, and leaves every other select raw", () => {
    const other = { id: "x", method: "select", title: "Pick a branch", options: ["Yes", "No"] };
    assert.equal(withOwnLayout(other, ["1h"]), other);
    const confirmed = { ...ask, method: "confirm" };
    assert.equal(withOwnLayout(confirmed, ["1h"]), confirmed);
    const reworded = { ...ask, options: ["Allow", "Deny"] };
    assert.equal(withOwnLayout(reworded, ["1h"]), reworded);
    assert.equal(isPermissionPrompt(ask), true);
    assert.equal(isPermissionPrompt(other), false);
  });

  it("keeps every row reachable by a digit however many durations are configured", () => {
    const d = withOwnLayout(ask, ["1m", "2m", "3m", "4m", "5m", "6m", "7m", "8m"]);
    assert.equal(d.options?.length, 9);
    assert.equal(d.options?.at(-1), "No, with a reason");
    assert.equal(d.extraRows?.length, 6);
  });

  it("never lays out twice", () => {
    const once = withOwnLayout(ask, ["1h"]);
    assert.equal(withOwnLayout(once, ["8h"]), once);
  });

  it("an ask about a protected file offers no allow row of any kind, and says why", () => {
    const d = withOwnLayout({ ...ask, toriel: { protectedAsk: true } }, ["1h", "session"]);
    assert.deepEqual(rows(d), ["Yes, this once", "No", "No, with a reason"]);
    assert.deepEqual(d.extraRows, []);
    const text = stripTerminalSequences(dialogLines(d, 0, 120).join("\n"));
    assert.match(text, /grants never cover the permission grants file/);
    assert.match(text.replace(/\s+/g, " "), /or a dot-entry of your home/);
    assert.doesNotMatch(stripTerminalSequences(dialogLines(withOwnLayout(ask, ["1h"]), 0, 120).join("\n")), /grants never cover/);
  });

  it("a dialog that will be denied automatically says when (ticket 220), and one without deny-after says nothing", () => {
    const at = Date.now() + 90_000;
    const withDeny = withOwnLayout({ ...ask, toriel: { denyAt: at } }, ["1h"]);
    const text = stripTerminalSequences(dialogLines(withDeny, 0, 120).join("\n"));
    assert.match(text, /denied automatically at \d\d:\d\d.* if nobody answers \(deny-after\)/);
    assert.doesNotMatch(stripTerminalSequences(dialogLines(withOwnLayout(ask, ["1h"]), 0, 120).join("\n")), /denied automatically/);
    // beside the protected-file line, not instead of it
    const both = stripTerminalSequences(dialogLines(withOwnLayout({ ...ask, toriel: { protectedAsk: true, denyAt: at } }, ["1h"]), 0, 120).join("\n"));
    assert.match(both, /denied automatically at/);
    assert.match(both, /grants never cover/);
  });

  it("answers a digit or enter on a toriel row with its label, which names the row", () => {
    const d = withOwnLayout(ask, ["1h", "session"]);
    const fields = dialogAnswer(d, "2");
    assert.deepEqual(fields, { value: d.options?.[1] });
    assert.equal(grantRowFor(d, fields?.value)?.for, "1h");
    assert.equal(grantRowFor(d, d.options?.[2])?.for, "session");
    assert.equal(grantRowFor(d, "Yes, this once"), undefined);
    assert.equal(grantRowFor(ask, "anything"), undefined);
    assert.deepEqual(dialogAnswer(d, "\r", 2), { value: d.options?.[2] });
  });

  it("still treats escape as No, and an allow row as a grant that the arrival guard holds back", () => {
    const d = { ...withOwnLayout(ask, ["1h"]), shownAt: 1000 };
    assert.deepEqual(dialogAnswer(d, "\x1b"), { value: "No" });
    assert.equal(grantGuarded(d, { value: d.options?.[1] }, 1100), true);
    assert.equal(grantGuarded(d, { value: "Yes, this once" }, 1100), true);
    assert.equal(grantGuarded(d, { value: "No" }, 1100), false);
  });

  it("offers a reason on the reason row only, never on an allow row even if its pattern says reason", () => {
    const d = withOwnLayout({ ...ask, toriel: { grants: [{ surface: "bash", pattern: "explain the reason" }] } }, ["1h"]);
    const highlightedRow = dialogLines(d, 1, 120).find((l) => l.includes("explain the reason"));
    assert.ok(highlightedRow);
    assert.doesNotMatch(highlightedRow, /tab: type a reason/);
    assert.match(dialogLines(d, 3, 120).find((l) => l.includes("with a reason")) ?? "", /tab: type a reason/);
    assert.equal(optionTakesReason(d, d.options?.[1]), false);
    assert.equal(optionTakesReason(d, "No, with a reason"), true);
    const panel = new DialogPanel();
    panel.sync(d);
    panel.move(1);
    assert.equal(panel.highlightedOption, d.options?.[1]);
  });

  it("offers editing the pattern only on an allow row of an ask with exactly one suggested grant", () => {
    const d = withOwnLayout(ask, ["1h"]);
    assert.equal(editablePattern(d, d.options?.[1]), "sudo -V");
    assert.equal(editablePattern(d, "Yes, this once"), undefined);
    assert.equal(editablePattern(d, undefined), undefined);
    const two = withOwnLayout({ ...ask, toriel: { grants: [{ surface: "bash", pattern: "a" }, { surface: "bash", pattern: "b" }] } }, ["1h"]);
    assert.equal(editablePattern(two, two.options?.[1]), undefined);
    assert.match(dialogLines(d, 1, 120).find((l) => l.includes("Yes, and allow")) ?? "", /tab: edit the pattern/);
    assert.doesNotMatch(dialogLines(two, 1, 120).join("\n"), /edit the pattern/);
    assert.match(stripTerminalSequences(dialogLines(d, 1, 120, "sudo*").join("\n")), /Yes, and allow pattern \(1 hour\): sudo\*/);
  });

  it("offers an hour and a kept-across-restarts row unless the setting says otherwise", () => {
    assert.deepEqual([...DEFAULT_GRANT_DURATIONS], ["1h", "session"]);
  });
});

describe("the inline editor's cursor", () => {
  const typed = (text: string, cursor: number) => stripTerminalSequences(dialogLines({ id: "c", method: "select", options: ["a", "b"] }, 0, 80, text, cursor).join("\n"));

  it("draws a block after the end, and highlights the character it is on elsewhere", () => {
    assert.equal(withCursor("abc", 3), "abc█");
    assert.equal(withCursor("abc", 1), "a\x1b[7mb\x1b[27mc");
    assert.match(typed("abc", 3), /a: abc█/);
    assert.match(typed("abc", 1), /a: abc/);
  });

  it("inserts and erases at the cursor, which moves by character, to the start and to the end, and stays inside the text", () => {
    const panel = new DialogPanel();
    panel.sync({ id: "e", method: "select", options: ["a"] });
    panel.edit("project/deep/dir/*");
    panel.moveCursor(Number.NEGATIVE_INFINITY);
    panel.insert("/x");
    assert.equal(panel.editing, "/xproject/deep/dir/*");
    panel.moveCursor(Number.POSITIVE_INFINITY);
    panel.erase();
    assert.equal(panel.editing, "/xproject/deep/dir/");
    panel.moveCursor(-4);
    panel.erase(true);
    assert.equal(panel.editing, "/xproject/deep/ir/");
    panel.moveCursor(-100);
    panel.erase();
    assert.equal(panel.editing, "/xproject/deep/ir/", "nothing before the start");
    panel.moveCursor(100);
    panel.erase(true);
    assert.equal(panel.editing, "/xproject/deep/ir/", "nothing after the end");
  });

  it("starts at the end of what it is given, and forgets the cursor when the dialog changes", () => {
    const panel = new DialogPanel();
    panel.sync({ id: "e1", method: "select", options: ["a"] });
    panel.edit("abc");
    panel.insert("d");
    assert.equal(panel.editing, "abcd");
    panel.moveCursor(-2);
    panel.sync({ id: "e2", method: "select", options: ["a"] });
    assert.equal(panel.editing, null);
    panel.edit("x");
    panel.insert("y");
    assert.equal(panel.editing, "xy");
  });
});

describe("long text in the prompt panel", () => {
  const plain = (lines: string[]): string[] => lines.map((l) => stripTerminalSequences(l));
  const longPath = `/home/user/projects/${"deeply/nested/".repeat(8)}file.txt`;
  const wide: DialogRequest = {
    id: "w1",
    method: "select",
    title: `Permission Required\ntool    : bash\ncommand : cat ${longPath}`,
    options: ["Yes", "No", "No, provide reason"],
  };
  const granting = (durations: string[]) => withOwnLayout({ ...wide, options: ["Yes", "No"], toriel: { grants: [{ surface: "bash", pattern: `cat ${longPath}` }] } }, durations);

  it("wraps a typed reason so its end and the cursor stay in view", () => {
    const typed = "because this touches the production database and nobody asked for it, so please do not";
    const rows = plain(dialogLines(wide, 2, 40, typed));
    assert.ok(rows.every((r) => visibleWidth(r) <= 40), rows.join("|"));
    assert.ok(rows.at(-1)?.endsWith("█"), "the cursor is on the last row");
    assert.match(rows.join(" "), /please do not█$/);
  });

  it("breaks one unbroken word (a path) that is wider than the panel", () => {
    const rows = plain(dialogLines(wide, 2, 30, longPath));
    assert.ok(rows.every((r) => visibleWidth(r) <= 30), rows.join("|"));
    assert.ok(rows.join("").replaceAll(" ", "").includes("file.txt█"));
  });

  it("wraps a long command in the title instead of cutting it", () => {
    const rows = plain(dialogLines(wide, 0, 40));
    assert.ok(rows.every((r) => visibleWidth(r) <= 40), rows.join("|"));
    assert.ok(rows.join("").replaceAll(" ", "").includes("file.txt"), "the end of the command is shown");
  });

  it("keeps the tab hint visible on a toriel row whose pattern is long", () => {
    const rows = plain(dialogLines(granting(["1h"]), 1, 40));
    assert.ok(rows.every((r) => visibleWidth(r) <= 40), rows.join("|"));
    assert.match(rows.join(" ").replace(/\s+/g, " "), /\(tab: edit the pattern\)/);
    assert.ok(rows.join("").replaceAll(" ", "").includes("file.txt"), "the whole pattern is readable before you tab into it");
  });

  it("still cuts the rows you are not on, one line each", () => {
    const rows = plain(dialogLines(granting(["1h", "session"]), 0, 40));
    assert.ok(rows.every((r) => visibleWidth(r) <= 40), rows.join("|"));
    assert.equal(rows.filter((r) => /^\s+[23]\. /.test(r)).length, 2, "each unselected toriel row is a single line");
  });
});
