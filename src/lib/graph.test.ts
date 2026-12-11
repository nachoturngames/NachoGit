import { describe, expect, it } from "vitest";
import type { GraphData } from "../types";
import { GRAPH_PAD, GraphIndex, LANE_W, laneX } from "./graph";

function collectRuns(index: GraphIndex, a: number, b: number) {
  const found: [number, number, number, number][] = [];
  index.runsIn(a, b, (...run) => found.push(run));
  return found;
}

function collectBends(index: GraphIndex, a: number, b: number) {
  const found: [number, number, number, number][] = [];
  index.bendsIn(a, b, (...bend) => found.push(bend));
  return found;
}

describe("GraphIndex.runsIn", () => {
  // [col, startRow, endRow, color]
  const data: GraphData = {
    width: 3,
    runs: [0, 0, 1000, 0, 1, 5, 10, 1, 2, 300, 600, 2, 1, 700, 700, 3],
    bends: [],
  };
  const index = new GraphIndex(data, 1001);

  it("finds runs that overlap the rows, including ones that start above and end below", () => {
    expect(collectRuns(index, 8, 20)).toEqual([
      [0, 0, 1000, 0],
      [1, 5, 10, 1],
    ]);
  });

  it("reports a run spanning several buckets once", () => {
    const runs = collectRuns(index, 0, 1000);
    expect(runs).toHaveLength(4);
    expect(new Set(runs.map((r) => r.join()))).toHaveProperty("size", 4);
  });

  it("includes runs that only touch the edges of the range", () => {
    expect(collectRuns(index, 600, 600).map((r) => r[0])).toEqual([0, 2]);
    expect(collectRuns(index, 700, 700).map((r) => r[3])).toEqual([0, 3]);
  });

  it("skips runs outside the range", () => {
    expect(collectRuns(index, 11, 299)).toEqual([[0, 0, 1000, 0]]);
  });

  it("can be asked again with the same answer", () => {
    expect(collectRuns(index, 8, 20)).toEqual(collectRuns(index, 8, 20));
  });

  it("copes with a range past the last row", () => {
    expect(collectRuns(index, 5000, 6000)).toEqual([]);
  });
});

describe("GraphIndex.bendsIn", () => {
  // [row, fromCol, toCol, color], sorted by row
  const data: GraphData = { width: 2, runs: [], bends: [1, 0, 1, 0, 4, 1, 0, 1, 4, 0, 1, 2, 9, 1, 0, 3] };
  const index = new GraphIndex(data, 10);

  it("finds bends starting on rows in the range", () => {
    expect(collectBends(index, 2, 4)).toEqual([
      [4, 1, 0, 1],
      [4, 0, 1, 2],
    ]);
  });

  it("includes both ends of the range", () => {
    expect(collectBends(index, 1, 9).map((b) => b[0])).toEqual([1, 4, 4, 9]);
  });

  it("finds nothing in an empty stretch", () => {
    expect(collectBends(index, 5, 8)).toEqual([]);
  });
});

describe("laneX", () => {
  it("centres each lane after the padding", () => {
    expect(laneX(0)).toBe(GRAPH_PAD + LANE_W / 2);
    expect(laneX(3) - laneX(2)).toBe(LANE_W);
  });
});
