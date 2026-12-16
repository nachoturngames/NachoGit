//! Lane layout for the commit graph.
//!
//! Input is the list of commits in topological order (children before
//! parents), each with the row indices of its parents. Output is, for every
//! row, the column of the commit's node and the line segments to draw in the
//! gap between that row and the next one.
//!
//! The per-row form ([`Layout`]) repeats every lane that passes through a row,
//! which gets huge on wide graphs. [`compress`] turns it into [`GraphData`]:
//! straight vertical runs stored once each, plus the bends between rows.

use serde::Serialize;

/// A line segment from column `.0` on this row to column `.1` on the next
/// row, drawn in color `.2`. Serialized as a compact `[from, to, color]` array.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct Edge(pub u16, pub u16, pub u16);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RowLayout {
    /// Column of this commit's node.
    pub col: u16,
    /// Color index of this commit's node.
    pub color: u16,
    /// Segments between this row and the next, sorted.
    pub edges: Vec<Edge>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Layout {
    pub rows: Vec<RowLayout>,
    /// Number of columns the widest row needs.
    pub width: u16,
}

/// Lays out the graph. `parents[i]` lists the row indices of row `i`'s
/// parents; every parent index must be greater than `i`. Parents that were not
/// loaded (shallow clones) should simply be left out.
pub fn layout(parents: &[Vec<usize>]) -> Layout {
    let n = parents.len();
    // Each lane holds the row it is waiting to reach, or None if it is free.
    let mut lanes: Vec<Option<usize>> = Vec::new();
    let mut rows = Vec::with_capacity(n);
    let mut width = 0usize;

    for (i, row_parents) in parents.iter().enumerate() {
        debug_assert!(
            row_parents.iter().all(|&p| p > i),
            "parents must come after children"
        );

        // Every lane waiting for this commit converges on it. The leftmost
        // one becomes the node's column; the rest are freed.
        let mut col = None;
        for (j, lane) in lanes.iter_mut().enumerate() {
            if *lane == Some(i) {
                col.get_or_insert(j);
                *lane = None;
            }
        }
        // No lane was waiting: this is a branch tip, so it opens a new lane.
        let col = col.unwrap_or_else(|| free_lane(&mut lanes));

        // Lanes that start at this node (no segment comes down into them from above).
        let mut started = vec![col];
        // Lanes the node draws a segment into, paired with that segment's color.
        let mut targets: Vec<usize> = Vec::with_capacity(row_parents.len());

        if let Some(&first) = row_parents.first() {
            lanes[col] = Some(first);
            targets.push(col);
        }
        for &p in row_parents.iter().skip(1) {
            let k = match lanes.iter().position(|l| *l == Some(p)) {
                Some(k) => k,
                None => {
                    let k = free_lane(&mut lanes);
                    lanes[k] = Some(p);
                    started.push(k);
                    k
                }
            };
            targets.push(k);
        }

        // Where each lane lands on the next row: lanes waiting for the next
        // commit bend into its column, all others continue straight down.
        let next = i + 1;
        let next_col = lanes.iter().position(|l| *l == Some(next));
        let dest = |j: usize| -> u16 {
            match next_col {
                Some(c) if lanes[j] == Some(next) => c as u16,
                _ => j as u16,
            }
        };

        let mut edges = Vec::new();
        for (j, lane) in lanes.iter().enumerate() {
            if lane.is_some() && !started.contains(&j) {
                edges.push(Edge(j as u16, dest(j), j as u16));
            }
        }
        for &t in &targets {
            edges.push(Edge(col as u16, dest(t), t as u16));
        }
        edges.sort_unstable();
        edges.dedup();

        width = width.max(lanes.len()).max(col + 1);
        while lanes.last() == Some(&None) {
            lanes.pop();
        }

        rows.push(RowLayout {
            col: col as u16,
            color: col as u16,
            edges,
        });
    }

    Layout {
        rows,
        width: width as u16,
    }
}

/// Adds a row for each of `before`, which must be sorted: just above the row
/// with that index, or at the end. They're in a lane of their own beside what
/// passes there, which stays as it was, and no line is drawn to them.
pub fn insert_beside(layout: &mut Layout, before: &[usize]) {
    let rows = std::mem::take(&mut layout.rows);
    let mut out: Vec<RowLayout> = Vec::with_capacity(rows.len() + before.len());
    let mut before = before.iter().peekable();
    let mut rows = rows.into_iter().peekable();
    let mut i = 0;
    loop {
        let added = std::iter::from_fn(|| before.next_if(|&&at| at == i)).count();
        if added > 0 {
            // The lanes as they arrive at the next row, carried past these.
            let mut passing: Vec<u16> = out
                .last()
                .map(|row| row.edges.iter().map(|e| e.1).collect())
                .unwrap_or_default();
            passing.sort_unstable();
            passing.dedup();
            let first = rows.peek().map_or(0, |next| next.col + 1);
            let col = (first..)
                .find(|col| passing.binary_search(col).is_err())
                .unwrap_or(first);
            let row = RowLayout {
                col,
                color: col,
                edges: passing.iter().map(|&c| Edge(c, c, c)).collect(),
            };
            layout.width = layout.width.max(col + 1);
            out.extend(std::iter::repeat_n(row, added));
        }
        match rows.next() {
            Some(row) => out.push(row),
            None => break,
        }
        i += 1;
    }
    layout.rows = out;
}

/// Graph lines in compact form, ready to send to the UI.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphData {
    /// Number of columns the widest row needs.
    pub width: u16,
    /// Straight vertical lines, flattened as `[col, start_row, end_row, color, ...]`
    /// and sorted by `start_row`. Each runs from the center of `start_row` to
    /// the center of `end_row`.
    pub runs: Vec<u32>,
    /// Lines that change column between adjacent rows, flattened as
    /// `[row, from_col, to_col, color, ...]` and sorted by `row`. Each runs from
    /// `from_col` on `row` to `to_col` on `row + 1`.
    pub bends: Vec<u32>,
}

/// Merges each lane's consecutive straight segments into single runs.
pub fn compress(layout: &Layout) -> GraphData {
    let mut runs: Vec<[u32; 4]> = Vec::new();
    let mut bends = Vec::new();
    // For each column, the index in `runs` of the run that could still be extended.
    let mut open: Vec<Option<usize>> = vec![None; layout.width as usize];

    for (i, row) in layout.rows.iter().enumerate() {
        let i = i as u32;
        for &Edge(from, to, color) in &row.edges {
            let (from, to, color) = (from as u32, to as u32, color as u32);
            if from != to {
                bends.extend([i, from, to, color]);
                continue;
            }
            let slot = &mut open[from as usize];
            match slot {
                Some(r) if runs[*r][2] == i && runs[*r][3] == color => runs[*r][2] = i + 1,
                _ => {
                    *slot = Some(runs.len());
                    runs.push([from, i, i + 1, color]);
                }
            }
        }
    }

    GraphData {
        width: layout.width,
        runs: runs.into_iter().flatten().collect(),
        bends,
    }
}

/// Returns the first free lane, adding one at the end if all are taken.
fn free_lane(lanes: &mut Vec<Option<usize>>) -> usize {
    match lanes.iter().position(Option::is_none) {
        Some(j) => j,
        None => {
            lanes.push(None);
            lanes.len() - 1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cols(l: &Layout) -> Vec<u16> {
        l.rows.iter().map(|r| r.col).collect()
    }

    #[test]
    fn empty() {
        assert_eq!(layout(&[]), Layout::default());
    }

    #[test]
    fn linear_history_stays_in_one_lane() {
        let l = layout(&[vec![1], vec![2], vec![]]);
        assert_eq!(cols(&l), [0, 0, 0]);
        assert_eq!(l.width, 1);
        assert_eq!(l.rows[0].edges, [Edge(0, 0, 0)]);
        assert_eq!(l.rows[1].edges, [Edge(0, 0, 0)]);
        assert!(l.rows[2].edges.is_empty());
    }

    #[test]
    fn merge_opens_and_closes_a_side_lane() {
        // 0: merge of 1 and 2
        // 1: main-line commit
        // 2: feature commit
        // 3: common base
        let l = layout(&[vec![1, 2], vec![3], vec![3], vec![]]);
        assert_eq!(cols(&l), [0, 0, 1, 0]);
        assert_eq!(l.width, 2);
        assert_eq!(l.rows[0].edges, [Edge(0, 0, 0), Edge(0, 1, 1)]);
        assert_eq!(l.rows[1].edges, [Edge(0, 0, 0), Edge(1, 1, 1)]);
        // The feature lane bends back into the base's column.
        assert_eq!(l.rows[2].edges, [Edge(0, 0, 0), Edge(1, 0, 1)]);
        assert!(l.rows[3].edges.is_empty());
    }

    #[test]
    fn two_tips_on_one_base() {
        // 0 and 1 are separate branch tips that share parent 2.
        let l = layout(&[vec![2], vec![2], vec![]]);
        assert_eq!(cols(&l), [0, 1, 0]);
        assert_eq!(l.rows[0].edges, [Edge(0, 0, 0)]);
        assert_eq!(l.rows[1].edges, [Edge(0, 0, 0), Edge(1, 0, 1)]);
    }

    #[test]
    fn freed_lanes_are_reused() {
        // Two unrelated histories one after the other: 0 -> 1, then 2 -> 3.
        let l = layout(&[vec![1], vec![], vec![3], vec![]]);
        assert_eq!(cols(&l), [0, 0, 0, 0]);
        assert_eq!(l.width, 1);
        assert!(l.rows[1].edges.is_empty());
    }

    #[test]
    fn merge_into_a_lane_that_already_waits_for_the_parent() {
        // 0: tip of side branch, parent 3
        // 1: merge of 2 and 3 (3 is already awaited by lane 0)
        // 2: main-line commit
        // 3: base
        let l = layout(&[vec![3], vec![2, 3], vec![3], vec![]]);
        assert_eq!(cols(&l), [0, 1, 1, 0]);
        // Row 1's merge segment heads into lane 0, which keeps waiting for 3.
        assert_eq!(
            l.rows[1].edges,
            [Edge(0, 0, 0), Edge(1, 0, 0), Edge(1, 1, 1)]
        );
        assert_eq!(l.rows[2].edges, [Edge(0, 0, 0), Edge(1, 0, 1)]);
    }

    #[test]
    fn rows_go_in_beside_the_lanes_that_pass() {
        // 0: merge of 1 and 2, whose lanes join again at 3.
        let parents = [vec![1, 2], vec![3], vec![3], vec![]];
        let plain = layout(&parents);
        let mut l = plain.clone();
        insert_beside(&mut l, &[0, 2, 2, 3, 4]);
        assert_eq!(cols(&l), [1, 0, 0, 2, 2, 1, 1, 0, 0]);
        assert_eq!(l.width, 3);
        assert!(l.rows[0].edges.is_empty());
        for i in [3, 4] {
            assert_eq!(l.rows[i].edges, [Edge(0, 0, 0), Edge(1, 1, 1)]);
        }
        // The lanes have joined above this one, and go on as one.
        assert_eq!(l.rows[5].edges, [Edge(0, 0, 0), Edge(1, 0, 1)]);
        assert_eq!(l.rows[6].edges, [Edge(0, 0, 0)]);
        assert!(l.rows[8].edges.is_empty());
        // The others are as they were.
        let kept: Vec<_> = [1, 2, 5, 7].iter().map(|&i| l.rows[i].clone()).collect();
        assert_eq!(kept, plain.rows);
    }

    /// Expands compressed data back into per-row edges.
    fn expand(data: &GraphData, rows: usize) -> Vec<Vec<Edge>> {
        let mut out = vec![Vec::new(); rows];
        for r in data.runs.chunks(4) {
            for row in r[1]..r[2] {
                out[row as usize].push(Edge(r[0] as u16, r[0] as u16, r[3] as u16));
            }
        }
        for b in data.bends.chunks(4) {
            out[b[0] as usize].push(Edge(b[1] as u16, b[2] as u16, b[3] as u16));
        }
        for edges in &mut out {
            edges.sort_unstable();
        }
        out
    }

    #[test]
    fn compress_round_trips() {
        let graphs: Vec<Vec<Vec<usize>>> = vec![
            vec![vec![1], vec![2], vec![]],
            vec![vec![1, 2], vec![3], vec![3], vec![]],
            vec![vec![3], vec![2, 3], vec![3], vec![]],
            vec![vec![1, 2, 3], vec![4], vec![4], vec![4], vec![]],
            vec![vec![2], vec![2], vec![], vec![4, 5], vec![5], vec![]],
        ];
        for parents in graphs {
            let l = layout(&parents);
            let data = compress(&l);
            let rows: Vec<Vec<Edge>> = l.rows.iter().map(|r| r.edges.clone()).collect();
            assert_eq!(expand(&data, parents.len()), rows, "graph {parents:?}");
        }
    }

    #[test]
    fn linear_history_is_one_run() {
        let parents: Vec<Vec<usize>> = (0..100)
            .map(|i| if i < 99 { vec![i + 1] } else { vec![] })
            .collect();
        let data = compress(&layout(&parents));
        assert_eq!(data.runs, [0, 0, 99, 0]);
        assert!(data.bends.is_empty());
    }

    #[test]
    fn octopus_merge_opens_one_lane_per_extra_parent() {
        let l = layout(&[vec![1, 2, 3], vec![4], vec![4], vec![4], vec![]]);
        assert_eq!(cols(&l), [0, 0, 1, 2, 0]);
        assert_eq!(l.width, 3);
        assert_eq!(
            l.rows[0].edges,
            [Edge(0, 0, 0), Edge(0, 1, 1), Edge(0, 2, 2)]
        );
    }
}
