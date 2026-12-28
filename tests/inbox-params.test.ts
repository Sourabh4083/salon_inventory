import { describe, expect, it } from "vitest";
import { inboxQueryString, pickedRange, rangeQuery, readInboxParams } from "@/lib/inbox-params";

const read = (qs: string) => readInboxParams(Object.fromEntries(new URLSearchParams(qs)));
const tidy = (qs: string) => inboxQueryString(read(qs));

describe("the WhatsApp page address", () => {
  it("one tap is that day; a second tap, in either order, is the range", () => {
    expect(rangeQuery(pickedRange(null, "2026-12-10"))).toBe("from=2026-12-10&to=2026-12-10");
    expect(rangeQuery(pickedRange("2026-12-10", "2026-12-14"))).toBe("from=2026-12-10&to=2026-12-14");
    expect(rangeQuery(pickedRange("2026-12-14", "2026-12-10"))).toBe("from=2026-12-10&to=2026-12-14");
    const range = pickedRange("2026-12-10", "2026-12-14")!;
    expect(range.from).toEqual(new Date("2026-12-10T00:00:00+05:30"));
    expect(range.to).toEqual(new Date("2026-12-14T23:59:59.999+05:30"));
  });

  it("older one-day links still work, and wrong dates are ignored", () => {
    expect(tidy("date=2026-12-10")).toBe("?from=2026-12-10&to=2026-12-10");
    expect(read("from=hello").range).toBeNull();
    expect(read("lead=hello&filter=hello")).toMatchObject({ lead: null, filter: "waiting" });
  });

  it("starts on Waiting, or on All with a date, stage or campaign; survives a round trip", () => {
    expect(read("").filter).toBe("waiting");
    for (const qs of ["from=2026-12-10", "lead=nodate", "campaign=C1"]) expect(read(qs).filter).toBe("all");
    const full = "?from=2026-12-10&to=2026-12-14&filter=waiting&lead=coming&campaign=C1&q=priya&n=2";
    expect(tidy(full)).toBe(full);
    expect(tidy("")).toBe("");
  });
});
