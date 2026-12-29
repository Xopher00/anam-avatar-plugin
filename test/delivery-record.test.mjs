import assert from "node:assert/strict";
import { test } from "node:test";
import {
  belongsTo, markStream, newDeliveryRecord, recordConfirmed, recordRemainder,
  recordSent, recordSpoken, recordStream, recordText, remainder,
  unconfirmedTail, unsentTail,
} from "../src/call/delivery-record.ts";

test("nothing spoken: the whole answer is the remainder", () => {
  assert.equal(remainder("One. Two.", ""), "One. Two.");
});

test("all spoken: no remainder", () => {
  assert.equal(remainder("One. Two.", "One. Two."), "");
});

test("partial sentence: that sentence repeats whole", () => {
  assert.equal(
    remainder("First sentence here. Second sentence follows. Third one ends it.", "First sentence here. Second sent"),
    "Second sentence follows. Third one ends it.",
  );
});

test("markdown table: spoken rows are not repeated, the rest resumes at its row", () => {
  const text = "Here is the table.\n| Name | Age |\n|---|---|\n| Ada | 36 |\n| Bo | 41 |\nThat is everyone.";
  assert.equal(remainder(text, "Here is the table. Name Age Ada 36"), "| Bo | 41 |\nThat is everyone.");
});

test("code block: resumes at the first unspoken line", () => {
  const text = "Run this.\n```\nconst a = 1;\nconst b = 2;\n```\nThen check the output.";
  assert.equal(remainder(text, "Run this. const a 1"), "const b = 2;\n```\nThen check the output.");
});

test("numbers read out: the sentence repeats rather than skipping", () => {
  assert.equal(
    remainder("It costs 100 dollars. Pay today.", "It costs one hundred dollars."),
    "It costs 100 dollars. Pay today.",
  );
});

test("record keeps text, sent, confirmed and spoken apart", () => {
  const record = newDeliveryRecord();
  recordText(record, "Hello there. ");
  recordText(record, "How are you?");
  recordStream(record, "stream-1");
  recordSent(record, "stream-1", "Hello there. ");
  assert.equal(unsentTail(record), "How are you?");
  assert.equal(unconfirmedTail(record), "Hello there. ");
  recordConfirmed(record, "stream-1", "Hello there. ");
  assert.equal(unconfirmedTail(record), "");
  recordSpoken(record, "Hello there.");
  assert.equal(recordRemainder(record), "How are you?");
});

test("correlation ids belong to the answer that created them", () => {
  const record = newDeliveryRecord();
  recordStream(record, "stream-1");
  assert.equal(belongsTo(record, "stream-1"), true);
  assert.equal(belongsTo(record, "stream-old"), false);
  markStream(record, "stream-1", "delivery-failed");
  assert.equal(record.streams[0].state, "delivery-failed");
});

test("a dropped answer has no remainder", () => {
  const record = newDeliveryRecord();
  recordText(record, "Never finished. More here.");
  record.dropped = true;
  assert.equal(recordRemainder(record), "");
});
